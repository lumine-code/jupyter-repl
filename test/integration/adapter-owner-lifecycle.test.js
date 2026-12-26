const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const { Disposable, Emitter } = require("lumine");

describe("notebook adapter ownership across lifecycle callbacks", () => {
  const grammar = { name: "Python", scopeName: "source.python" };
  let integration, result, store, Kernel;
  let owners, subscriptions, previous;

  function makeEditor(id) {
    const destroyListeners = [];
    return {
      id,
      element: null,
      destroyListeners,
      getPath: () => null,
      getGrammar: () => grammar,
      getLastBufferRow: () => 0,
      isDestroyed: () => false,
      onDidDestroy(callback) {
        const listener = { callback, disposed: false };
        destroyListeners.push(listener);
        return new Disposable(() => {
          listener.disposed = true;
        });
      },
    };
  }

  function makeDocument(t, { targets = [], path = `C:\\work\\owned-${owners.length}.ipynb` } = {}) {
    const emitter = new Emitter();
    const owner = {
      id: `owner-${owners.length}`,
      metadata: { kernelspec: { name: "python3", language: "python" } },
      getPath: () => path,
      isDestroyed: () => owner.destroyed === true,
      onDidChangePath(callback) {
        const subscription = emitter.on("path", callback);
        return new Disposable(() => {
          subscription.dispose();
          owner.onPathDisposed?.();
        });
      },
      onDidDestroy: (callback) => emitter.on("destroy", callback),
      destroy() {
        if (owner.destroyed) return;
        owner.destroyed = true;
        emitter.emit("destroy");
        emitter.dispose();
      },
    };
    owners.push(owner);
    const paneItem = { getTitle: () => "owned.ipynb", isDestroyed: () => false };
    const adapter = {
      getPaneItem: () => paneItem,
      getKernelOwner: () => owner,
      getPath: () => path,
      getMetadata: () => owner.metadata,
      getKernelLanguage: () => "python",
      getKernelGrammar: () => grammar,
      getActiveTargetId: () => targets[0]?.id,
      getKernelTarget: () => targets[0] || null,
      getRunTarget: (id) => targets.find((target) => target.id === id) || null,
      getRunTargets: () => targets,
      setKernelSpec(spec) {
        owner.metadata = { kernelspec: spec };
      },
      clearTargetOutputs: t.mock.fn(),
      beginTargetExecution: t.mock.fn(() => new Disposable()),
      finishTargetExecution: t.mock.fn(),
      appendTargetOutput: t.mock.fn(),
    };
    const service = {
      getActiveAdapter: () => adapter,
      getAdapterForItem: (item) => (item === paneItem ? adapter : null),
    };
    return { owner, adapter, service };
  }

  function makeTarget(id) {
    return {
      id,
      type: "code",
      executable: true,
      source: `run_${id}()`,
      row: 0,
      editor: makeEditor(id),
    };
  }

  function makeKernel(t, name = "python3") {
    // The real registry distinguishes a Kernel from a grammar mapping by
    // instanceof; only transport work is replaced in this fixture.
    const kernel = Object.create(Kernel.prototype);
    kernel.transport = {
      kernelSpec: { name, display_name: name, language: "python" },
      language: "python",
      languageInfo: null,
      grammar,
      executionState: "idle",
      ownsKernelProcess: true,
    };
    kernel.shutdownAndDestroy = t.mock.fn(async () => {});
    kernel.destroy = t.mock.fn();
    kernel.emitter = new Emitter();
    kernel.onDidChangeExecutionState = () => new Disposable();
    kernel.onDidChangeStatus = () => new Disposable();
    require("../helpers/session").wrapSession(kernel);
    return kernel;
  }

  function bindForExecution(document, kernel) {
    store.kernelMapping.set(document.adapter.getPath(), kernel);
    if (!store.runningKernels.includes(kernel)) store.runningKernels.push(kernel);
  }

  async function flushPromises() {
    for (let index = 0; index < 20; index++) await Promise.resolve();
  }

  beforeEach(async () => {
    integration = require("../../lib/adapter-integration");
    result = require("../../lib/result");
    store = require("../../lib/store");
    Kernel = require("../../lib/kernel");
    const languageText = await lumine.packages.activatePackage("language-text");
    await languageText.resourceLoadPromise;
    owners = [];
    subscriptions = [];
    previous = {
      editor: store.editor,
      mappings: new Map(store.kernelMapping),
      kernels: store.runningKernels,
      externalKernel: store._externalKernel,
      externalContext: store._externalKernelContext,
    };
    store.kernelMapping.clear();
    store.runningKernels = [];
    store.setExternalKernel(null);
    integration.activateAdapterIntegration();
  });

  afterEach(() => {
    integration.disposeAdapterIntegration();
    subscriptions.forEach((subscription) => subscription.dispose());
    owners.forEach((owner) => owner.destroy());
    store.kernelMapping.clear();
    for (const [key, kernel] of previous.mappings) store.kernelMapping.set(key, kernel);
    store.runningKernels = previous.kernels;
    store.updateEditor(previous.editor?.isDestroyed?.() ? null : previous.editor);
    store.setExternalKernel(previous.externalKernel, previous.externalContext);
  });

  it("detaches an old editor lease without letting its delayed callback erase a new marker store", async (t) => {
    const target = makeTarget("markers");
    const document = makeDocument(t, { targets: [target] });
    const kernel = makeKernel(t);
    bindForExecution(document, kernel);
    const markers = [];
    t.mock.method(result, "createResultAsync", (context) => {
      markers.push(context.markers);
      return Promise.resolve({ status: "ok", success: true, durationMs: 1 });
    });
    const run = () =>
      integration.runExplicitAdapterTarget([document.service], document.adapter, kernel, target);

    await run();
    const oldLease = target.editor.destroyListeners[0];
    integration.disposeAdapterIntegration();
    assert.equal(oldLease.disposed, true);
    integration.activateAdapterIntegration();
    await run();
    assert.notEqual(markers[1], markers[0]);
    const clearNewMarkers = t.mock.method(markers[1], "clear");

    oldLease.callback();
    await run();

    assert.equal(clearNewMarkers.mock.callCount(), 0);
    assert.equal(markers[2], markers[1]);
    assert.equal(target.editor.destroyListeners.length, 2);
  });

  it("rolls back a stale prepared binding after metadata reactivation without overwriting a newer binding", async (t) => {
    for (const superseded of [false, true]) {
      const document = makeDocument(t);
      const oldKernel = makeKernel(t, "old");
      const candidate = makeKernel(t, "candidate");
      const survivor = superseded ? makeKernel(t, "new-generation") : oldKernel;
      bindForExecution(document, oldKernel);
      const context = integration.captureAdapterKernelContext([document.service], document.adapter);
      t.mock.method(document.adapter, "setKernelSpec", () => {
        integration.disposeAdapterIntegration();
        integration.activateAdapterIntegration();
        if (superseded) store.kernelMapping.set(document.adapter.getPath(), survivor);
      });

      assert.equal(await integration.bindAdapterKernel(context, candidate, { owned: true }), false);

      assert.equal(document.owner.isDestroyed(), false);
      assert.equal(store.kernelMapping.get(document.adapter.getPath()), survivor);
      assert.ok(!store.runningKernels.includes(candidate));
      assert.equal(candidate.shutdownAndDestroy.mock.callCount(), 1);
      assert.equal(survivor.shutdownAndDestroy.mock.callCount(), 0);
    }
  });

  it("rechecks the document after a commit event closes it before publishing an external kernel", async (t) => {
    const document = makeDocument(t);
    const kernel = makeKernel(t);
    const context = integration.captureAdapterKernelContext([document.service], document.adapter);
    subscriptions.push(
      store.onDidAddKernel((added) => {
        if (added === kernel) document.owner.destroy();
      }),
    );
    const publish = t.mock.method(store, "setExternalKernel");

    const accepted = await integration.bindAdapterKernel(context, kernel, { owned: true });

    assert.equal(accepted, false);
    assert.equal(document.owner.isDestroyed(), true);
    assert.equal(store.kernelMapping.has(document.adapter.getPath()), false);
    assert.equal(
      publish.mock.calls.map((call) => call.arguments).some(([value]) => value === kernel),
      false,
    );
    assert.equal(kernel.shutdownAndDestroy.mock.callCount(), 1);
  });

  it("cancels only the closed document while another document keeps using their shared kernel", async (t) => {
    const targetA = makeTarget("first-document");
    const targetB = makeTarget("second-document");
    const first = makeDocument(t, { targets: [targetA] });
    const second = makeDocument(t, { targets: [targetB] });
    const kernel = makeKernel(t);
    bindForExecution(first, kernel);
    bindForExecution(second, kernel);
    const pending = [];
    t.mock.method(result, "createResultAsync", (_context, options) => {
      let resolve;
      const promise = new Promise((settle) => {
        resolve = settle;
      });
      pending.push({ options, resolve });
      return promise;
    });
    const runA = integration.runExplicitAdapterTarget(
      [first.service],
      first.adapter,
      kernel,
      targetA,
    );
    const runB = integration.runExplicitAdapterTarget(
      [second.service],
      second.adapter,
      kernel,
      targetB,
    );
    first.owner.destroy();
    const output = { output_type: "stream", name: "stdout", text: "still bound\n" };
    pending[0].options.onResult(output);
    pending[1].options.onResult(output);
    pending[1].resolve({ status: "ok", success: true, durationMs: 1 });

    const [outcomeA, outcomeB] = await Promise.all([runA, runB]);

    assert.equal(outcomeA.status, "cancelled");
    assert.equal(outcomeB.status, "ok");
    assert.equal(first.adapter.appendTargetOutput.mock.callCount(), 0);
    assert.equal(first.adapter.finishTargetExecution.mock.callCount(), 0);
    assert.ok(
      second.adapter.appendTargetOutput.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [targetB, output]),
      ),
    );
    assert.equal(second.adapter.finishTargetExecution.mock.callCount(), 1);
    assert.equal(store.kernelMapping.get(second.adapter.getPath()), kernel);
    assert.equal(kernel.shutdownAndDestroy.mock.callCount(), 0);
    pending[0].resolve({ status: "ok", success: true, durationMs: 1 });
    second.owner.destroy();
    assert.equal(kernel.shutdownAndDestroy.mock.callCount(), 1);
  });

  it("does not dispatch after begin or clear hooks close the owner or deactivate the integration", async (t) => {
    const createResult = t.mock.method(
      result,
      "createResultAsync",
      (
        (value) => () =>
          Promise.resolve(value)
      )({
        status: "ok",
        success: true,
      }),
    );
    const warning = t.mock.method(lumine.notifications, "addWarning");
    for (const explicit of [true, false]) {
      for (const hook of ["beginTargetExecution", "clearTargetOutputs"]) {
        integration.activateAdapterIntegration();
        const target = makeTarget(`${explicit}-${hook}`);
        const document = makeDocument(t, { targets: [target] });
        const kernel = makeKernel(t);
        bindForExecution(document, kernel);
        document.adapter[hook].mock.mockImplementation(() => {
          if (explicit) document.owner.destroy();
          else integration.disposeAdapterIntegration();
          if (hook === "beginTargetExecution") return new Disposable();
        });
        createResult.mock.resetCalls();
        if (explicit) {
          const outcome = await integration.runExplicitAdapterTarget(
            [document.service],
            document.adapter,
            kernel,
            target,
          );
          assert.deepEqual(outcome, {
            cancelled: true,
            reason: "notebook closed",
            kernel,
            status: "cancelled",
            lastExecutionTime: "Not available",
          });
        } else {
          assert.equal(
            integration.runAdapterTargets(document.service, {}, { scope: "active" }),
            true,
          );
          await flushPromises();
        }

        assert.equal(createResult.mock.callCount(), 0);
        assert.equal(document.adapter.finishTargetExecution.mock.callCount(), 0);
      }
    }
    assert.equal(warning.mock.callCount(), 0);
  });

  it("does not carry the remaining target sequence into a reactivated integration", async (t) => {
    const targets = [makeTarget("sequence-first"), makeTarget("sequence-second")];
    const document = makeDocument(t, { targets });
    const kernel = makeKernel(t);
    bindForExecution(document, kernel);
    t.mock.method(
      result,
      "createResultAsync",
      (
        (value) => () =>
          Promise.resolve(value)
      )({
        status: "ok",
        success: true,
        durationMs: 1,
      }),
    );
    document.adapter.finishTargetExecution.mock.mockImplementation(() => {
      integration.disposeAdapterIntegration();
      integration.activateAdapterIntegration();
    });

    assert.equal(integration.runAdapterTargets(document.service, {}, { scope: "all" }), true);
    await flushPromises();

    assert.equal(result.createResultAsync.mock.callCount(), 1);
    assert.equal(document.adapter.beginTargetExecution.mock.callCount(), 1);
    assert.equal(document.adapter.clearTargetOutputs.mock.callCount(), 1);
    assert.equal(
      document.adapter.clearTargetOutputs.mock.calls.at(0).arguments[0].id,
      targets[0].id,
    );
    assert.equal(document.adapter.finishTargetExecution.mock.callCount(), 1);
    const currentContext = integration.captureAdapterKernelContext(
      [document.service],
      document.adapter,
    );
    assert.equal(integration.canChangeAdapterKernel(currentContext), true);
  });

  it("preserves a new execution started while an old document observer is being disposed", async (t) => {
    const target = makeTarget("observer-reentry");
    const document = makeDocument(t, { targets: [target] });
    const kernel = makeKernel(t);
    bindForExecution(document, kernel);
    const pending = [];
    t.mock.method(result, "createResultAsync", (context, options) => {
      let resolve;
      const promise = new Promise((settle) => {
        resolve = settle;
      });
      pending.push({ context, options, resolve });
      return promise;
    });
    const run = () =>
      integration.runExplicitAdapterTarget([document.service], document.adapter, kernel, target);
    const oldExecution = run();
    let newExecution;
    document.owner.onPathDisposed = () => {
      document.owner.onPathDisposed = null;
      integration.activateAdapterIntegration();
      newExecution = run();
    };

    integration.disposeAdapterIntegration();
    assert.equal(pending.length, 2);
    assert.notEqual(pending[1].context.markers, pending[0].context.markers);
    const output = { output_type: "stream", name: "stdout", text: "new generation\n" };
    pending[0].options.onResult(output);
    pending[1].options.onResult(output);
    pending[1].resolve({ status: "ok", success: true, durationMs: 1 });
    const [oldOutcome, newOutcome] = await Promise.all([oldExecution, newExecution]);

    assert.equal(oldOutcome.status, "cancelled");
    assert.equal(newOutcome.status, "ok");
    assert.deepEqual(
      document.adapter.appendTargetOutput.mock.calls.map((call) => call.arguments),
      [[target, output]],
    );
    assert.equal(document.adapter.finishTargetExecution.mock.callCount(), 1);
    pending[0].resolve({ status: "ok", success: true, durationMs: 1 });
  });

  it("does not persist toolbar results through a refreshed adapter that now represents another owner", async (t) => {
    const target = makeTarget("rehydrated-owner");
    const document = makeDocument(t, { targets: [target] });
    const other = makeDocument(t);
    const kernel = makeKernel(t);
    bindForExecution(document, kernel);
    let executionOwner = document.owner;
    const refreshed = {
      ...document.adapter,
      getKernelOwner: () => executionOwner,
      appendTargetOutput: t.mock.fn(),
      finishTargetExecution: t.mock.fn(),
    };
    document.service.getAdapterForItem = (item) =>
      item === document.adapter.getPaneItem() ? refreshed : null;
    let options, resolve;
    t.mock.method(result, "createResultAsync", (_context, executionOptions) => {
      options = executionOptions;
      return new Promise((settle) => {
        resolve = settle;
      });
    });

    integration.runAdapterTargets(document.service, {}, { scope: "active" });
    await flushPromises();
    assert.equal(result.createResultAsync.mock.callCount(), 1);
    assert.equal(document.adapter.getKernelOwner(), document.owner);
    executionOwner = other.owner;
    options.onResult({ output_type: "stream", name: "stdout", text: "wrong owner\n" });
    resolve({ status: "ok", success: true, durationMs: 1 });
    await flushPromises();

    assert.equal(refreshed.appendTargetOutput.mock.callCount(), 0);
    assert.equal(refreshed.finishTargetExecution.mock.callCount(), 0);
    assert.equal(other.adapter.appendTargetOutput.mock.callCount(), 0);
    const liveContext = integration.captureAdapterKernelContext(
      [document.service],
      document.adapter,
    );
    assert.equal(integration.canChangeAdapterKernel(liveContext), true);
  });

  it("stops a non-executable sequence when its skip hook reactivates the integration", (t) => {
    const targets = [
      { ...makeTarget("skip-first"), type: "markdown", executable: false },
      { ...makeTarget("skip-second"), type: "raw", executable: false },
    ];
    const document = makeDocument(t, { targets });
    document.adapter.getNextRunTarget = () => targets[1];
    document.adapter.focusTarget = t.mock.fn();
    document.adapter.skipTargetExecution = t.mock.fn(() => {
      integration.disposeAdapterIntegration();
      integration.activateAdapterIntegration();
    });
    t.mock.method(result, "createResultAsync", () => {});

    assert.equal(
      integration.runAdapterTargets(document.service, {}, { scope: "all", moveDown: true }),
      true,
    );

    assert.deepEqual(
      document.adapter.skipTargetExecution.mock.calls.map((call) => call.arguments),
      [
        [
          targets[0],
          {
            reason: "not-executable",
          },
        ],
      ],
    );
    assert.equal(document.adapter.finishTargetExecution.mock.callCount(), 0);
    assert.equal(document.adapter.focusTarget.mock.callCount(), 0);
    assert.equal(result.createResultAsync.mock.callCount(), 0);
  });

  it("does not publish an explicit result to its external observer after persistence reactivates the integration", async (t) => {
    const target = makeTarget("persistence-reentry");
    const document = makeDocument(t, { targets: [target] });
    const kernel = makeKernel(t);
    bindForExecution(document, kernel);
    let options, resolve;
    t.mock.method(result, "createResultAsync", (_context, executionOptions) => {
      options = executionOptions;
      return new Promise((settle) => {
        resolve = settle;
      });
    });
    document.adapter.appendTargetOutput.mock.mockImplementation(() => {
      integration.disposeAdapterIntegration();
      integration.activateAdapterIntegration();
    });
    const observer = t.mock.fn();
    const execution = integration.runExplicitAdapterTarget(
      [document.service],
      document.adapter,
      kernel,
      target,
      observer,
    );
    const output = { output_type: "stream", name: "stdout", text: "old generation\n" };

    options.onResult(output);
    const outcome = await execution;

    assert.deepEqual(
      document.adapter.appendTargetOutput.mock.calls.map((call) => call.arguments),
      [[target, output]],
    );
    assert.equal(observer.mock.callCount(), 0);
    assert.equal(document.adapter.finishTargetExecution.mock.callCount(), 0);
    assert.equal(outcome.status, "cancelled");
    resolve({ status: "ok", success: true, durationMs: 1 });
  });
});
