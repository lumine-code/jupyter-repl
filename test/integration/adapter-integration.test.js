const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const { Disposable, Emitter } = require("lumine");
let adapterIntegration;
let result;
let store;

describe("notebook adapter kernel integration", () => {
  const pythonGrammar = { name: "Python", scopeName: "source.python" };
  const rGrammar = { name: "R", scopeName: "source.r" };
  let owners;
  let previousEditor;

  function makeEditor(id, grammar = pythonGrammar) {
    return {
      id,
      element: null,
      getPath: () => null,
      getGrammar: () => grammar,
      getLastBufferRow: () => 0,
      isDestroyed: () => false,
      onDidDestroy: () => new Disposable(),
    };
  }

  function makeAdapter({
    path = "C:\\work\\notebook.ipynb",
    metadata = {
      kernelspec: { name: "python3", display_name: "Python 3", language: "python" },
      language_info: { name: "python" },
    },
    targets = [],
    grammarForSpec = (spec) => (spec?.language === "R" ? rGrammar : pythonGrammar),
  } = {}) {
    const emitter = new Emitter();
    const owner = {
      id: `document-${owners.length}`,
      filePath: path,
      metadata: JSON.parse(JSON.stringify(metadata)),
      isDestroyed: () => owner.destroyed === true,
      getPath: () => owner.filePath,
      onDidChangePath: (callback) => emitter.on("did-change-path", callback),
      onDidDestroy: (callback) => emitter.on("did-destroy", callback),
      setPath(nextPath) {
        owner.filePath = nextPath;
        emitter.emit("did-change-path", nextPath);
      },
      destroy() {
        owner.destroyed = true;
        emitter.emit("did-destroy");
        emitter.dispose();
      },
      updateMetadata(nextMetadata) {
        owner.metadata = JSON.parse(JSON.stringify(nextMetadata));
      },
    };
    owners.push(owner);
    const paneItem = {
      getTitle: () => "notebook.ipynb",
      destroyed: false,
      isDestroyed: () => paneItem.destroyed,
    };
    const adapter = {
      getPaneItem: () => paneItem,
      getKernelOwner: () => owner,
      getPath: () => owner.filePath,
      getTitle: () => "notebook.ipynb",
      getMetadata: () => owner.metadata,
      getKernelLanguage(kernelSpec = null) {
        const language =
          kernelSpec?.language ||
          owner.metadata.kernelspec?.language ||
          owner.metadata.language_info?.name ||
          "python";
        return String(language).toLowerCase() === "c++" ? "cpp" : String(language).toLowerCase();
      },
      getKernelGrammar: grammarForSpec,
      getActiveTargetId: () => targets[0]?.id ?? 0,
      getKernelTarget: () => targets[0] || null,
      getRunTarget: (id) => targets.find((target) => target.id === id) || null,
      getRunTargets: () => targets,
      setKernelSpec(kernelSpec, languageInfo) {
        const language = languageInfo?.name || kernelSpec.language;
        owner.metadata = {
          ...owner.metadata,
          kernelspec: {
            name: kernelSpec.name,
            display_name: kernelSpec.display_name,
            language,
          },
          language_info: { ...(languageInfo || {}), name: language },
        };
      },
    };
    return { adapter, owner, paneItem };
  }

  function serviceFor(adapter) {
    return { getActiveAdapter: () => adapter };
  }

  function fakeKernel(t, kernelSpec, languageInfo = null) {
    const kernel = {
      emitter: new Emitter(),
      kernelSpec,
      language: languageInfo?.name || kernelSpec.language,
      languageInfo,
      grammar: pythonGrammar,
      transport: { grammar: pythonGrammar },
      executionState: "idle",
      shutdownAndDestroy: t.mock.fn(),
    };
    require("../helpers/session").wrapSession(kernel);
    return kernel;
  }

  async function flushPromises() {
    for (let index = 0; index < 10; index++) await Promise.resolve();
  }

  beforeEach(async () => {
    adapterIntegration = require("../../lib/adapter-integration");
    result = require("../../lib/result");
    store = require("../../lib/store");
    const languageText = await lumine.packages.activatePackage("language-text");
    await languageText.resourceLoadPromise;
    adapterIntegration.activateAdapterIntegration();
    previousEditor = store.editor;
    owners = [];
    store.kernelMapping.clear();
    store.runningKernels = [];
    store.setExternalKernel(null);
  });

  afterEach(() => {
    adapterIntegration.disposeAdapterIntegration();
    for (const owner of owners) {
      if (!owner.destroyed) owner.destroy();
    }
    store.kernelMapping.clear();
    store.runningKernels = [];
    store.setExternalKernel(null);
    store.updateEditor(previousEditor?.isDestroyed?.() ? null : previousEditor);
  });

  it("uses the notebook kernelspec instead of a cell syntax grammar", async (t) => {
    const editor = makeEditor(1, pythonGrammar);
    const target = { id: 0, type: "code", executable: true, editor, grammar: pythonGrammar };
    const { adapter } = makeAdapter({
      metadata: {
        kernelspec: { name: "ir", display_name: "R", language: "R" },
        language_info: { name: "python" },
      },
      targets: [target],
    });
    const specs = [
      { name: "python3", display_name: "Python 3", language: "python" },
      { name: "ir", display_name: "R", language: "R" },
    ];
    const manager = {
      getAllKernelSpecs: t.mock.fn(
        (
          (value) => () =>
            Promise.resolve(value)
        )(specs),
      ),
      startKernel: t.mock.fn(),
    };

    adapterIntegration.runAdapterTargets(serviceFor(adapter), manager, { scope: "active" });
    await flushPromises();

    assert.ok(manager.startKernel.mock.callCount() > 0);
    const args = manager.startKernel.mock.calls.at(-1).arguments;
    assert.equal(args[0], specs[1]);
    assert.equal(args[1], rGrammar);
    assert.notEqual(args[1], target.grammar);
    assert.partialDeepStrictEqual(args[5], {
      bindingOwner: adapter.getKernelOwner(),
      deferRegistration: true,
      startKey: adapter.getKernelOwner(),
    });
  });

  it("allows a kernel whose language has no installed Lumine grammar", async (t) => {
    const editor = makeEditor(2);
    const target = { id: 0, type: "code", executable: true, editor, grammar: pythonGrammar };
    const { adapter } = makeAdapter({
      metadata: { kernelspec: { name: "julia", language: "julia" } },
      targets: [target],
      grammarForSpec: () => null,
    });
    const spec = { name: "julia", display_name: "Julia", language: "julia" };
    const manager = {
      getAllKernelSpecs: t.mock.fn(
        (
          (value) => () =>
            Promise.resolve(value)
        )([spec]),
      ),
      startKernel: t.mock.fn(),
    };
    t.mock.method(lumine.notifications, "addError", () => {});

    adapterIntegration.runAdapterTargets(serviceFor(adapter), manager, { scope: "active" });
    await flushPromises();

    assert.ok(manager.startKernel.mock.callCount() > 0);
    assert.equal(manager.startKernel.mock.calls.at(-1).arguments[1].scopeName, "text.plain");
    assert.equal(lumine.notifications.addError.mock.callCount(), 0);
  });

  it("loads the notebook's local picker from the unfiltered kernelspec list", async (t) => {
    const editor = makeEditor(20);
    const { adapter } = makeAdapter({
      targets: [{ id: 0, type: "code", executable: true, editor, grammar: pythonGrammar }],
    });
    const specs = [
      { name: "python3", display_name: "Python 3", language: "python" },
      { name: "ir", display_name: "R", language: "R" },
    ];
    const manager = {
      getAllKernelSpecs: t.mock.fn(
        (
          (value) => () =>
            Promise.resolve(value)
        )(specs),
      ),
      updateKernelSpecs: t.mock.fn(
        (
          (value) => () =>
            Promise.resolve(value)
        )(specs),
      ),
      startKernel: t.mock.fn(),
    };

    assert.equal(adapterIntegration.startAdapterKernel(serviceFor(adapter), manager), true);
    await flushPromises();

    assert.ok(manager.getAllKernelSpecs.mock.callCount() > 0);
    assert.equal(manager.startKernel.mock.callCount(), 0);
  });

  it("leaves metadata and the binding untouched when kernel selection is cancelled", async (t) => {
    const editor = makeEditor(21);
    const { adapter, owner } = makeAdapter({
      metadata: { language_info: { name: "python" } },
      targets: [{ id: 0, type: "code", executable: true, editor, grammar: pythonGrammar }],
    });
    const originalMetadata = JSON.parse(JSON.stringify(owner.metadata));
    const manager = {
      getAllKernelSpecs: t.mock.fn(
        (
          (value) => () =>
            Promise.resolve(value)
        )([
          { name: "python3", display_name: "Python 3", language: "python" },
          { name: "ir", display_name: "R", language: "R" },
        ]),
      ),
      updateKernelSpecs: t.mock.fn(),
      startKernel: t.mock.fn(),
    };

    adapterIntegration.runAdapterTargets(serviceFor(adapter), manager, { scope: "active" });
    await flushPromises();
    adapterIntegration.disposeAdapterIntegration();
    await flushPromises();

    assert.equal(manager.startKernel.mock.callCount(), 0);
    assert.deepEqual(owner.metadata, originalMetadata);
    assert.equal(store.kernelMapping.has(adapter.getPath()), false);
  });

  it("leaves metadata untouched when startup fails", async (t) => {
    const editor = makeEditor(22);
    const { adapter, owner } = makeAdapter({
      targets: [{ id: 0, type: "code", executable: true, editor, grammar: pythonGrammar }],
    });
    const originalMetadata = JSON.parse(JSON.stringify(owner.metadata));
    const manager = {
      getAllKernelSpecs: t.mock.fn(
        (
          (value) => () =>
            Promise.resolve(value)
        )([{ name: "python3", display_name: "Python 3", language: "python" }]),
      ),
      startKernel: t.mock.fn(() => {
        throw new Error("launch failed");
      }),
    };
    t.mock.method(lumine.notifications, "addError", () => {});

    adapterIntegration.runAdapterTargets(serviceFor(adapter), manager, { scope: "active" });
    await flushPromises();

    assert.deepEqual(owner.metadata, originalMetadata);
    assert.equal(store.kernelMapping.has(adapter.getPath()), false);
    assert.ok(lumine.notifications.addError.mock.callCount() > 0);
  });

  it("runs every code target in the one kernel bound to the notebook", async (t) => {
    const editors = [makeEditor(3, pythonGrammar), makeEditor(4, rGrammar)];
    const targets = [
      {
        id: 0,
        type: "code",
        executable: true,
        source: "one",
        editor: editors[0],
        grammar: pythonGrammar,
      },
      { id: 1, type: "markdown", executable: false, source: "# title", editor: editors[0] },
      {
        id: 2,
        type: "code",
        executable: true,
        source: "two",
        editor: editors[1],
        grammar: rGrammar,
      },
    ];
    const { adapter } = makeAdapter({ targets });
    const kernel = fakeKernel(t, { name: "python3", display_name: "Python 3", language: "python" });
    store.kernelMapping.set(adapter.getPath(), kernel);
    const executions = [];
    t.mock.method(result, "createResultAsync", (context) => {
      executions.push(context.kernel);
      return Promise.resolve({ status: "ok", success: true, durationMs: 1 });
    });

    adapterIntegration.runAdapterTargets(serviceFor(adapter), {}, { scope: "all" });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    assert.deepEqual(executions, [kernel, kernel]);
  });

  for (const status of ["ok", "unknown"]) {
    it(`stops the notebook batch at a generation change with a ${status} first outcome`, async (t) => {
      const targets = [0, 1].map((id) => ({
        id,
        type: "code",
        executable: true,
        source: `print(${id})`,
        editor: makeEditor(100 + id),
      }));
      const { adapter } = makeAdapter({ targets });
      const kernel = fakeKernel(t, adapter.getMetadata().kernelspec);
      const resets = new Emitter();
      kernel.transport.onDidResetComms = (callback) => resets.on("reset", callback);
      const session = require("../helpers/session").wrapSession(kernel);
      kernel.restart = t.mock.fn(async () => {
        resets.emit("reset", "Kernel restarted");
        return true;
      });
      store.kernelMapping.set(adapter.getPath(), kernel);
      const service = serviceFor(adapter);
      adapter.finishTargetExecution = t.mock.fn(() => {
        if (status === "ok")
          void adapterIntegration.handleAdapterKernelCommand(service, "restart-kernel");
      });
      const submit = t.mock.method(result, "createResultAsync", async () => {
        if (status === "unknown")
          await adapterIntegration.handleAdapterKernelCommand(service, "restart-kernel");
        return { status, success: status === "ok" };
      });
      const { promise, resolve } = Promise.withResolvers();

      adapterIntegration.runAdapterTargets(
        service,
        {},
        {
          scope: "all",
          onComplete: resolve,
        },
      );

      const outcome = await promise;
      assert.equal(session.generation, 1);
      assert.equal(kernel.restart.mock.callCount(), 1);
      assert.equal(submit.mock.callCount(), 1);
      assert.ok(submit.mock.calls.at(-1).arguments[1].expectedGeneration === 0);
      assert.equal(adapter.finishTargetExecution.mock.calls.at(-1).arguments[1].status, status);
      assert.equal(outcome.status, status === "ok" ? "cancelled" : "unknown");
      resets.dispose();
    });
  }

  it("runs an explicit MCP target through the same notebook output and lifecycle callbacks", async (t) => {
    const editor = makeEditor(103, pythonGrammar);
    const target = {
      id: "stable-cell",
      type: "code",
      executable: true,
      source: "print(1)",
      editor,
      row: 0,
    };
    const { adapter } = makeAdapter({ targets: [target] });
    const kernel = fakeKernel(t, { name: "python3", display_name: "Python 3", language: "python" });
    store.kernelMapping.set(adapter.getPath(), kernel);
    adapter.beginTargetExecution = t.mock.fn(() => new Disposable());
    adapter.finishTargetExecution = t.mock.fn();
    adapter.clearTargetOutputs = t.mock.fn();
    adapter.setTargetExecutionCount = t.mock.fn();
    adapter.appendTargetOutput = t.mock.fn();
    const observe = t.mock.fn();
    const output = { output_type: "stream", name: "stdout", text: "1\n" };
    t.mock.method(result, "createResultAsync", (_context, options) => {
      options.onResult({ stream: "execution_count", data: 19 });
      options.onResult(output);
      return Promise.resolve({ status: "ok", success: true, durationMs: 2 });
    });
    const completed = await adapterIntegration.runExplicitAdapterTarget(
      [serviceFor(adapter)],
      adapter,
      kernel,
      target,
      observe,
    );
    assert.equal(completed.success, true);
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        adapter.beginTargetExecution.mock.calls,
        [
          target,
          {
            kernel: kernel.getPluginWrapper(),
          },
        ],
      ),
    );
    assert.ok(
      adapter.clearTargetOutputs.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [target]),
      ),
    );
    assert.ok(
      adapter.setTargetExecutionCount.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [target, 19]),
      ),
    );
    assert.ok(
      adapter.appendTargetOutput.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [target, output]),
      ),
    );
    assert.ok(observe.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [output])));
    assert.ok(adapter.finishTargetExecution.mock.callCount() > 0);
    assert.equal(result.createResultAsync.mock.calls.at(-1).arguments[1].inline, false);
  });

  it("binds an explicit existing kernel through the normal transactional metadata and store path", async (t) => {
    const target = {
      id: "stable-cell",
      type: "code",
      source: "one",
      editor: makeEditor(106),
      row: 0,
    };
    const { adapter, owner } = makeAdapter({ path: null, targets: [target] });
    const kernel = fakeKernel(t, {
      name: "existing",
      display_name: "Existing Python",
      language: "python",
    });
    store.runningKernels = [kernel];
    const metadata = t.mock.method(adapter, "setKernelSpec");
    const accepted = await adapterIntegration.bindExistingAdapterKernel(
      [serviceFor(adapter)],
      adapter,
      kernel,
    );
    assert.equal(accepted, true);
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        metadata.mock.calls,
        [kernel.kernelSpec, null],
      ),
    );
    assert.equal(owner.metadata.kernelspec.name, "existing");
    assert.equal(adapterIntegration.getKernelForAdapter(adapter), kernel);
    assert.deepEqual(store.runningKernels, [kernel]);
    metadata.mock.resetCalls();
    assert.equal(
      await adapterIntegration.bindExistingAdapterKernel([serviceFor(adapter)], adapter, kernel),
      true,
    );
    assert.equal(metadata.mock.callCount(), 0);
  });

  it("refuses to replace a busy existing binding without modifying metadata or starting a kernel", async (t) => {
    const target = {
      id: "stable-cell",
      type: "code",
      source: "one",
      editor: makeEditor(107),
      row: 0,
    };
    const { adapter, owner } = makeAdapter({ targets: [target] });
    const old = fakeKernel(t, { name: "old", language: "python" });
    old.executionState = "busy";
    const replacement = fakeKernel(t, { name: "replacement", language: "python" });
    store.runningKernels = [old, replacement];
    store.kernelMapping.set(adapter.getPath(), old);
    const before = JSON.stringify(owner.metadata);
    let failed;
    try {
      await adapterIntegration.bindExistingAdapterKernel(
        [serviceFor(adapter)],
        adapter,
        replacement,
      );
    } catch (error) {
      failed = error;
    }
    assert.equal(failed.code, "kernel_binding_busy");
    assert.equal(JSON.stringify(owner.metadata), before);
    assert.equal(adapterIntegration.getKernelForAdapter(adapter), old);
    assert.equal(old.shutdownAndDestroy.mock.callCount(), 0);
  });

  it("restores the original unsaved kernel binding after a failed Save As path rolls back to null", async (t) => {
    const target = {
      id: "stable-cell",
      type: "code",
      executable: true,
      source: "one",
      editor: makeEditor(104, pythonGrammar),
      row: 0,
    };
    const { adapter, owner } = makeAdapter({ path: null, targets: [target] });
    const kernel = fakeKernel(t, { name: "python3", display_name: "Python 3", language: "python" });
    const originalKey = `Jupyter Adapter ${owner.id}`;
    store.kernelMapping.set(originalKey, kernel);
    assert.equal(adapterIntegration.getKernelForAdapter(adapter), kernel);
    const attemptedPath = "C:\\missing\\failed-save-as.ipynb";
    owner.setPath(attemptedPath);
    assert.equal(store.kernelMapping.has(originalKey), false);
    assert.equal(store.kernelMapping.get(attemptedPath), kernel);
    owner.setPath(null);
    assert.equal(store.kernelMapping.has(attemptedPath), false);
    assert.equal(store.kernelMapping.get(originalKey), kernel);
    assert.equal(adapterIntegration.getKernelForAdapter(adapter), kernel);
    const execute = t.mock.method(
      result,
      "createResultAsync",
      (
        (value) => () =>
          value
      )(Promise.resolve({ status: "ok", success: true })),
    );
    const manager = {
      startKernel: t.mock.fn(),
      getAllKernelSpecs: t.mock.fn(),
    };
    adapterIntegration.runAdapterTargets(serviceFor(adapter), manager, { scope: "all" });
    await flushPromises();
    assert.equal(execute.mock.calls.at(-1).arguments[0].kernel, kernel);
    assert.equal(manager.startKernel.mock.callCount(), 0);
    assert.equal(manager.getAllKernelSpecs.mock.callCount(), 0);
  });

  it("ignores a stale null path event after a concurrent notebook rename", (t) => {
    const target = {
      id: "stable-cell",
      type: "code",
      source: "one",
      editor: makeEditor(105),
      row: 0,
    };
    const { adapter, owner } = makeAdapter({ path: null, targets: [target] });
    let notifyPath;
    owner.onDidChangePath = (callback) => {
      notifyPath = callback;
      return new Disposable();
    };
    const kernel = fakeKernel(t, { name: "python3", display_name: "Python 3", language: "python" });
    store.kernelMapping.set(`Jupyter Adapter ${owner.id}`, kernel);
    adapterIntegration.getKernelForAdapter(adapter);
    const currentPath = "C:\\work\\renamed.ipynb";
    owner.filePath = currentPath;
    notifyPath(currentPath);
    notifyPath(null);
    assert.equal(store.kernelMapping.get(currentPath), kernel);
    assert.equal(adapterIntegration.getKernelForAdapter(adapter), kernel);
  });

  it("detaches a binding that source metadata changed to another language", async (t) => {
    const editor = makeEditor(23);
    const target = { id: 0, type: "code", executable: true, editor, grammar: pythonGrammar };
    const { adapter, owner } = makeAdapter({
      metadata: {
        kernelspec: { name: "ir", display_name: "R", language: "R" },
        language_info: { name: "R" },
      },
      targets: [target],
    });
    const oldKernel = fakeKernel(t, owner.metadata.kernelspec);
    store.kernelMapping.set(adapter.getPath(), oldKernel);
    owner.metadata = {
      kernelspec: { name: "python3", display_name: "Python 3", language: "python" },
      language_info: { name: "python" },
    };
    const manager = {
      getAllKernelSpecs: t.mock.fn(
        (
          (value) => () =>
            Promise.resolve(value)
        )([{ name: "python3", display_name: "Python 3", language: "python" }]),
      ),
      startKernel: t.mock.fn(),
    };

    adapterIntegration.runAdapterTargets(serviceFor(adapter), manager, { scope: "active" });
    await flushPromises();

    assert.equal(store.kernelMapping.has(adapter.getPath()), false);
    assert.ok(manager.startKernel.mock.callCount() > 0);
    assert.ok(oldKernel.shutdownAndDestroy.mock.callCount() > 0);
  });

  it("keeps a binding when metadata and the running kernel use C++ aliases", async (t) => {
    const editor = makeEditor(24);
    const target = {
      id: 0,
      type: "code",
      executable: true,
      source: "1 + 1",
      editor,
      grammar: { name: "C++", scopeName: "source.cpp" },
    };
    const { adapter } = makeAdapter({
      metadata: {
        kernelspec: { name: "xcpp", display_name: "C++", language: "cpp" },
        language_info: { name: "cpp" },
      },
      targets: [target],
    });
    const kernel = fakeKernel(t, { name: "xcpp", display_name: "C++", language: "c++" });
    store.kernelMapping.set(adapter.getPath(), kernel);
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

    adapterIntegration.runAdapterTargets(serviceFor(adapter), {}, { scope: "active" });
    await flushPromises();

    assert.equal(store.kernelMapping.get(adapter.getPath()), kernel);
    assert.ok(result.createResultAsync.mock.callCount() > 0);
  });

  it("keeps one binding across splits and remaps it on Save As", (t) => {
    const first = makeAdapter();
    const second = makeAdapter();
    second.adapter.getKernelOwner = () => first.owner;
    second.adapter.getPath = () => first.owner.filePath;
    const firstContext = adapterIntegration.captureAdapterKernelContext(serviceFor(first.adapter));
    const secondContext = adapterIntegration.captureAdapterKernelContext(
      serviceFor(second.adapter),
    );
    const kernel = fakeKernel(t, { name: "python3", display_name: "Python 3", language: "python" });
    store.kernelMapping.set(firstContext.filePath, kernel);

    assert.equal(secondContext.filePath, firstContext.filePath);
    first.owner.setPath("C:\\work\\renamed.ipynb");

    assert.equal(store.kernelMapping.has(firstContext.filePath), false);
    assert.equal(store.kernelMapping.get("C:\\work\\renamed.ipynb"), kernel);
    second.owner.destroy();
  });

  it("rechecks the original notebook before looking for another presentation", async (t) => {
    const { adapter, paneItem } = makeAdapter();
    const service = { getAdapterForItem: (item) => (item === paneItem ? adapter : null) };
    const context = adapterIntegration.captureAdapterKernelContext([service], adapter);
    const scan = t.mock.method(lumine.workspace, "getPaneItems");
    const kernel = fakeKernel(t, { name: "python3", display_name: "Python", language: "python" });
    assert.equal(
      await adapterIntegration.bindAdapterKernel(context, kernel, { owned: true }),
      true,
    );
    assert.equal(store.kernelMapping.get(adapter.getPath()), kernel);
    assert.equal(scan.mock.callCount(), 0);
  });

  it("refreshes a pending bind onto a surviving split of the same document", async (t) => {
    const staleEditor = makeEditor(25);
    const liveEditor = makeEditor(26);
    const first = makeAdapter({
      targets: [{ id: "shared-cell", type: "code", executable: true, editor: staleEditor }],
    });
    const second = makeAdapter({
      targets: [{ id: "shared-cell", type: "code", executable: true, editor: liveEditor }],
    });
    second.adapter.getKernelOwner = () => first.owner;
    second.adapter.getPath = () => first.owner.filePath;
    second.adapter.getMetadata = () => first.owner.metadata;
    second.adapter.setKernelSpec = t.mock.fn((kernelSpec) => {
      first.owner.metadata = {
        ...first.owner.metadata,
        kernelspec: { ...kernelSpec },
        language_info: { name: kernelSpec.language },
      };
      return true;
    });
    const service = {
      getActiveAdapter: () => first.adapter,
      getAdapterForItem: (item) => {
        if (item === first.paneItem) return first.adapter;
        if (item === second.paneItem) return second.adapter;
        return null;
      },
    };
    const context = adapterIntegration.captureAdapterKernelContext(service);
    first.paneItem.destroyed = true;
    t.mock.method(
      lumine.workspace,
      "getPaneItems",
      (
        (value) => () =>
          value
      )([second.paneItem]),
    );
    const kernel = fakeKernel(t, { name: "ir", display_name: "R", language: "R" });

    await assert.deepEqual(
      await adapterIntegration.bindAdapterKernel(context, kernel, { owned: true }),
      true,
    );

    assert.ok(second.adapter.setKernelSpec.mock.callCount() > 0);
    assert.equal(store.kernelMapping.get(first.owner.filePath), kernel);
    second.owner.destroy();
  });

  it("drops the document binding only when its shared owner is destroyed", (t) => {
    const { adapter, owner } = makeAdapter();
    const context = adapterIntegration.captureAdapterKernelContext(serviceFor(adapter));
    const kernel = fakeKernel(t, { name: "python3", language: "python" });
    store.kernelMapping.set(context.filePath, kernel);

    owner.destroy();

    assert.equal(store.kernelMapping.has(context.filePath), false);
    assert.ok(kernel.shutdownAndDestroy.mock.callCount() > 0);
  });

  it("does not touch metadata when kernel registration fails", async (t) => {
    const previousMetadata = {
      kernelspec: { name: "python3", display_name: "Python 3", language: "python" },
      language_info: { name: "python", version: "3.13" },
      custom: { keep: true },
    };
    const { adapter, owner } = makeAdapter({ metadata: previousMetadata });
    const context = adapterIntegration.captureAdapterKernelContext(serviceFor(adapter));
    const previousKernel = fakeKernel(t, previousMetadata.kernelspec);
    const nextKernel = fakeKernel(
      t,
      { name: "ir", display_name: "R", language: "R" },
      { name: "R", version: "4.5" },
    );
    store.kernelMapping.set(context.filePath, previousKernel);
    t.mock.method(store, "prepareNotebookKernel", () => {
      throw new Error("registration failed");
    });
    t.mock.method(adapter, "setKernelSpec");
    t.mock.method(lumine.notifications, "addError", () => {});

    await assert.deepEqual(await adapterIntegration.bindAdapterKernel(context, nextKernel), false);

    assert.deepEqual(owner.metadata, previousMetadata);
    assert.equal(store.kernelMapping.get(context.filePath), previousKernel);
    assert.equal(adapter.setKernelSpec.mock.callCount(), 0);
    assert.ok(lumine.notifications.addError.mock.callCount() > 0);
  });

  it("rolls the binding and running-kernel registration back when metadata fails", async (t) => {
    const { adapter } = makeAdapter();
    const context = adapterIntegration.captureAdapterKernelContext(serviceFor(adapter));
    const previousKernel = fakeKernel(t, adapter.getMetadata().kernelspec);
    const nextKernel = fakeKernel(t, { name: "ir", display_name: "R", language: "R" });
    store.kernelMapping.set(context.filePath, previousKernel);
    t.mock.method(adapter, "setKernelSpec", () => {
      throw new Error("metadata failed");
    });
    t.mock.method(lumine.notifications, "addError", () => {});

    await assert.deepEqual(await adapterIntegration.bindAdapterKernel(context, nextKernel), false);

    assert.equal(store.kernelMapping.get(context.filePath), previousKernel);
    assert.ok(!store.runningKernels.includes(nextKernel));
    assert.ok(lumine.notifications.addError.mock.callCount() > 0);
  });

  it("uses kernel_info language for the final grammar and persisted metadata", async (t) => {
    const { adapter, owner } = makeAdapter();
    const context = adapterIntegration.captureAdapterKernelContext(serviceFor(adapter));
    const kernel = fakeKernel(
      t,
      { name: "surprising", display_name: "Surprising", language: "python" },
      { name: "R", version: "4.5" },
    );

    await assert.deepEqual(
      await adapterIntegration.bindAdapterKernel(context, kernel, { owned: true }),
      true,
    );

    assert.equal(kernel.transport.grammar, rGrammar);
    assert.equal(owner.metadata.kernelspec.language, "R");
    assert.deepEqual(owner.metadata.language_info, { name: "R", version: "4.5" });
  });

  it("does not rewrite the grammar identity of an already-running shared kernel", async (t) => {
    const { adapter } = makeAdapter();
    const context = adapterIntegration.captureAdapterKernelContext(serviceFor(adapter));
    const kernel = fakeKernel(t, { name: "python3", display_name: "Python 3", language: "python" });
    const originalGrammar = { name: "Python", scopeName: "source.python" };
    kernel.transport.grammar = originalGrammar;
    store.runningKernels.push(kernel);

    await assert.deepEqual(await adapterIntegration.bindAdapterKernel(context, kernel), true);

    assert.equal(kernel.transport.grammar, originalGrammar);
  });

  it("refuses to replace a busy notebook kernel", async (t) => {
    const { adapter, owner } = makeAdapter();
    const context = adapterIntegration.captureAdapterKernelContext(serviceFor(adapter));
    const previousMetadata = JSON.parse(JSON.stringify(owner.metadata));
    const running = fakeKernel(t, owner.metadata.kernelspec);
    running.executionState = "busy";
    store.kernelMapping.set(context.filePath, running);
    t.mock.method(lumine.notifications, "addWarning", () => {});

    const replacement = fakeKernel(t, { name: "ir", display_name: "R", language: "R" });
    await assert.deepEqual(await adapterIntegration.bindAdapterKernel(context, replacement), false);

    assert.equal(store.kernelMapping.get(context.filePath), running);
    assert.deepEqual(owner.metadata, previousMetadata);
    assert.ok(lumine.notifications.addWarning.mock.callCount() > 0);
  });

  it("keeps a remote session it only attached to when a binding fails", async (t) => {
    const { adapter } = makeAdapter();
    const context = adapterIntegration.captureAdapterKernelContext(serviceFor(adapter));
    const kernel = fakeKernel(t, { name: "ir", display_name: "R", language: "R" });
    kernel.transport.ownsKernelProcess = false;
    kernel.destroy = t.mock.fn();
    t.mock.method(adapter, "setKernelSpec", () => {
      throw new Error("metadata failed");
    });
    t.mock.method(lumine.notifications, "addError", () => {});

    await assert.deepEqual(
      await adapterIntegration.bindAdapterKernel(context, kernel, { owned: true }),
      false,
    );

    assert.ok(kernel.destroy.mock.callCount() > 0);
    assert.equal(kernel.shutdownAndDestroy.mock.callCount(), 0);
  });

  it("keeps every parallel execution record for the same cell until each run finishes", async (t) => {
    const editor = makeEditor(40);
    const target = {
      id: "stable-cell-id",
      type: "code",
      executable: true,
      source: "1 + 1",
      editor,
      grammar: pythonGrammar,
    };
    const { adapter } = makeAdapter({ targets: [target] });
    const kernel = fakeKernel(t, adapter.getMetadata().kernelspec);
    store.kernelMapping.set(adapter.getPath(), kernel);
    const resolvers = [];
    t.mock.method(
      result,
      "createResultAsync",
      () => new Promise((resolve) => resolvers.push(resolve)),
    );

    adapterIntegration.runAdapterTargets(serviceFor(adapter), {}, { scope: "active" });
    adapterIntegration.runAdapterTargets(serviceFor(adapter), {}, { scope: "active" });
    await flushPromises();
    assert.equal(resolvers.length, 2);

    resolvers[0]({ status: "ok", success: true, durationMs: 1 });
    await flushPromises();
    const replacement = fakeKernel(t, { name: "ir", display_name: "R", language: "R" });
    t.mock.method(lumine.notifications, "addWarning", () => {});
    await assert.deepEqual(
      await adapterIntegration.bindAdapterKernel(
        adapterIntegration.captureAdapterKernelContext(serviceFor(adapter)),
        replacement,
      ),
      false,
    );
    assert.equal(store.kernelMapping.get(adapter.getPath()), kernel);
    assert.ok(lumine.notifications.addWarning.mock.callCount() > 0);

    resolvers[1]({ status: "ok", success: true, durationMs: 1 });
    await flushPromises();
  });

  it("serializes kernel metadata commits for one notebook owner", async (t) => {
    const { adapter, owner } = makeAdapter();
    const context = adapterIntegration.captureAdapterKernelContext(serviceFor(adapter));
    const first = fakeKernel(t, { name: "ir", display_name: "R", language: "R" });
    const second = fakeKernel(t, { name: "julia", display_name: "Julia", language: "julia" });
    let reentrantBinding = null;
    t.mock.method(adapter, "setKernelSpec", (kernelSpec) => {
      reentrantBinding = adapterIntegration.bindAdapterKernel(context, second, { owned: true });
      owner.metadata = {
        ...owner.metadata,
        kernelspec: { ...kernelSpec },
        language_info: { name: kernelSpec.language },
      };
      return true;
    });
    t.mock.method(lumine.notifications, "addWarning", () => {});

    await assert.deepEqual(
      await adapterIntegration.bindAdapterKernel(context, first, { owned: true }),
      true,
    );
    await assert.deepEqual(await reentrantBinding, false);

    assert.equal(store.kernelMapping.get(context.filePath), first);
    assert.equal(owner.metadata.kernelspec.name, "ir");
    assert.ok(second.shutdownAndDestroy.mock.callCount() > 0);
    assert.ok(lumine.notifications.addWarning.mock.callCount() > 0);
  });

  it("commits a pending kernel binding at the notebook's Save As path", async (t) => {
    const { adapter, owner } = makeAdapter();
    const context = adapterIntegration.captureAdapterKernelContext(serviceFor(adapter));
    const savedPath = "C:\\work\\renamed-while-binding.ipynb";
    t.mock.method(adapter, "setKernelSpec", () => {
      owner.setPath(savedPath);
      return true;
    });
    const kernel = fakeKernel(t, { name: "ir", display_name: "R", language: "R" });
    const binding = adapterIntegration.bindAdapterKernel(context, kernel, { owned: true });

    await assert.deepEqual(await binding, true);
    assert.equal(store.kernelMapping.has(context.filePath), false);
    assert.equal(store.kernelMapping.get(savedPath), kernel);
  });

  it("releases a local kernel that finishes starting after integration teardown", async (t) => {
    const editor = makeEditor(41);
    const { adapter } = makeAdapter({
      targets: [{ id: "cell", type: "code", executable: true, source: "1", editor }],
    });
    let onStarted;
    const manager = {
      getAllKernelSpecs: t.mock.fn(
        (
          (value) => () =>
            Promise.resolve(value)
        )([adapter.getMetadata().kernelspec]),
      ),
      startKernel: t.mock.fn((...args) => {
        onStarted = args[4];
      }),
    };

    adapterIntegration.runAdapterTargets(serviceFor(adapter), manager, { scope: "active" });
    await flushPromises();
    assert.equal(typeof onStarted, "function");
    adapterIntegration.disposeAdapterIntegration();
    const lateKernel = fakeKernel(t, adapter.getMetadata().kernelspec);

    await onStarted(lateKernel);

    assert.ok(lateKernel.shutdownAndDestroy.mock.callCount() > 0);
    assert.equal(store.kernelMapping.has(adapter.getPath()), false);
  });

  it("moves focus after the last rehydrated target", async (t) => {
    const editors = [makeEditor(42), makeEditor(43)];
    const targets = editors.map((editor, index) => ({
      id: `cell-${index}`,
      type: "code",
      executable: true,
      source: String(index),
      editor,
    }));
    const { adapter } = makeAdapter({ targets });
    const nextTarget = { id: "cell-after" };
    adapter.getNextRunTarget = t.mock.fn(() => nextTarget);
    adapter.focusTarget = t.mock.fn();
    const kernel = fakeKernel(t, adapter.getMetadata().kernelspec);
    store.kernelMapping.set(adapter.getPath(), kernel);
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

    adapterIntegration.runAdapterTargets(serviceFor(adapter), {}, { scope: "all", moveDown: true });
    await flushPromises();

    assert.equal(adapter.getNextRunTarget.mock.calls.at(-1).arguments[0].id, "cell-1");
    assert.ok(
      adapter.focusTarget.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [nextTarget]),
      ),
    );
  });

  it("does not execute or write back to a cell deleted while its kernel starts", async (t) => {
    const editor = makeEditor(44);
    const targets = [
      { id: "deleted-cell", type: "code", executable: true, source: "danger()", editor },
    ];
    const { adapter } = makeAdapter({ targets });
    let onStarted;
    const manager = {
      getAllKernelSpecs: t.mock.fn(
        (
          (value) => () =>
            Promise.resolve(value)
        )([adapter.getMetadata().kernelspec]),
      ),
      startKernel: t.mock.fn((...args) => {
        onStarted = args[4];
      }),
    };
    adapter.finishTargetExecution = t.mock.fn();
    t.mock.method(result, "createResultAsync", () => {});

    adapterIntegration.runAdapterTargets(serviceFor(adapter), manager, { scope: "active" });
    await flushPromises();
    targets.splice(0, 1);
    await onStarted(fakeKernel(t, adapter.getMetadata().kernelspec));
    await flushPromises();

    assert.equal(result.createResultAsync.mock.callCount(), 0);
    assert.equal(adapter.finishTargetExecution.mock.callCount(), 0);
  });

  it("suppresses late adapter callbacks after package teardown", async (t) => {
    const editor = makeEditor(30);
    const target = {
      id: 0,
      type: "code",
      executable: true,
      source: "while True: pass",
      editor,
      grammar: pythonGrammar,
    };
    const { adapter } = makeAdapter({ targets: [target] });
    adapter.cancelTargetExecution = t.mock.fn();
    adapter.finishTargetExecution = t.mock.fn();
    adapter.appendTargetOutput = t.mock.fn();
    const kernel = fakeKernel(t, adapter.getMetadata().kernelspec);
    store.kernelMapping.set(adapter.getPath(), kernel);
    t.mock.method(
      result,
      "createResultAsync",
      (
        (value) => () =>
          value
      )(new Promise(() => {})),
    );

    adapterIntegration.runAdapterTargets(serviceFor(adapter), {}, { scope: "active" });
    await flushPromises();
    const onResult = result.createResultAsync.mock.calls.at(-1).arguments[1].onResult;
    adapterIntegration.disposeAdapterIntegration();
    onResult({ output_type: "stream", name: "stdout", text: "late output" });
    await flushPromises();

    assert.equal(adapter.cancelTargetExecution.mock.callCount(), 0);
    assert.equal(adapter.finishTargetExecution.mock.callCount(), 0);
    assert.equal(adapter.appendTargetOutput.mock.callCount(), 0);
  });

  it("ignores delayed output and finish callbacks after its notebook closes", async (t) => {
    const editor = makeEditor(45);
    const target = { id: "cell", type: "code", executable: true, source: "slow()", editor };
    const { adapter, owner } = makeAdapter({ targets: [target] });
    adapter.finishTargetExecution = t.mock.fn();
    adapter.appendTargetOutput = t.mock.fn();
    const kernel = fakeKernel(t, adapter.getMetadata().kernelspec);
    store.kernelMapping.set(adapter.getPath(), kernel);
    t.mock.method(
      result,
      "createResultAsync",
      (
        (value) => () =>
          value
      )(new Promise(() => {})),
    );

    adapterIntegration.runAdapterTargets(serviceFor(adapter), {}, { scope: "active" });
    await flushPromises();
    const onResult = result.createResultAsync.mock.calls.at(-1).arguments[1].onResult;
    owner.destroy();
    onResult({ output_type: "stream", name: "stdout", text: "late output" });
    await flushPromises();

    assert.equal(adapter.finishTargetExecution.mock.callCount(), 0);
    assert.equal(adapter.appendTargetOutput.mock.callCount(), 0);
  });

  it("does not mix interrupted execution output into a subsequent run", async (t) => {
    const editor = makeEditor(46);
    const target = { id: "cell", type: "code", executable: true, source: "slow()", editor };
    const { adapter } = makeAdapter({ targets: [target] });
    adapter.appendTargetOutput = t.mock.fn();
    const kernel = fakeKernel(t, adapter.getMetadata().kernelspec);
    kernel.interrupt = t.mock.fn();
    store.kernelMapping.set(adapter.getPath(), kernel);
    t.mock.method(
      result,
      "createResultAsync",
      (
        (value) => () =>
          value
      )(new Promise(() => {})),
    );

    adapterIntegration.runAdapterTargets(serviceFor(adapter), {}, { scope: "active" });
    await flushPromises();
    const onResult = result.createResultAsync.mock.calls.at(-1).arguments[1].onResult;
    adapterIntegration.handleAdapterKernelCommand(serviceFor(adapter), "interrupt-kernel");
    onResult({ output_type: "stream", name: "stdout", text: "old execution output" });
    await flushPromises();

    assert.ok(kernel.interrupt.mock.callCount() > 0);
    assert.equal(adapter.appendTargetOutput.mock.callCount(), 0);
  });

  for (const [signal, method, reason] of [
    ["interrupt", "interrupt", "interrupted"],
    ["shutdown", "shutdownAndDestroy", "shutdown"],
  ]) {
    it(`cancels only the invoking notebook's adapter executions before ${signal}`, async (t) => {
      const firstEditor = makeEditor(47);
      const secondEditor = makeEditor(48);
      const first = makeAdapter({
        path: "first.ipynb",
        targets: [
          { id: "first", type: "code", executable: true, source: "slow()", editor: firstEditor },
          { id: "next", type: "code", executable: true, source: "next()", editor: firstEditor },
        ],
      });
      const second = makeAdapter({
        path: "second.ipynb",
        targets: [
          { id: "second", type: "code", executable: true, source: "slow()", editor: secondEditor },
        ],
      });
      first.adapter.cancelTargetExecution = t.mock.fn();
      second.adapter.cancelTargetExecution = t.mock.fn();
      const kernel = fakeKernel(t, first.adapter.getMetadata().kernelspec);
      store.runningKernels = [kernel];
      store.kernelMapping.set(first.adapter.getPath(), kernel);
      store.kernelMapping.set(second.adapter.getPath(), kernel);
      const service = {
        getAdapterForItem: (item) =>
          [first, second].find((entry) => entry.paneItem === item)?.adapter,
        getActiveAdapter: t.mock.fn(
          (
            (value) => () =>
              value
          )(second.adapter),
        ),
      };
      const JupyterProvider = require("../../lib/plugin-api/jupyter-provider");
      const provider = new JupyterProvider(null, { getAdapterServices: () => [service] });
      const requests = new Map();
      const execute = t.mock.method(
        result,
        "createResultAsync",
        ({ editor }, request) =>
          new Promise((resolve) => requests.set(editor, { request, resolve })),
      );
      adapterIntegration.runAdapterTargets([service], {}, { scope: "all", adapter: first.adapter });
      adapterIntegration.runAdapterTargets(
        [service],
        {},
        { scope: "all", adapter: second.adapter },
      );
      await flushPromises();
      const firstRequest = requests.get(firstEditor);
      const secondRequest = requests.get(secondEditor);
      kernel[method] = t.mock.fn(() => {
        assert.equal(firstRequest.request.signal.aborted, true);
        assert.equal(secondRequest.request.signal.aborted, false);
      });

      const session = provider.getKernelForItem(first.paneItem);
      assert.equal(
        await provider.signalKernelForItem(first.paneItem, {
          session,
          generation: session.generation,
          signal,
        }),
        true,
      );
      firstRequest.resolve({ status: "ok", success: true });
      secondRequest.resolve({ status: "ok", success: true });
      await flushPromises();

      const cancellation = first.adapter.cancelTargetExecution.mock.calls;
      assert.equal(cancellation.length, 1);
      const [target, outcome] = cancellation[0].arguments;
      assert.equal(target?.id, "first");
      assert.equal(outcome?.reason, reason);
      assert.equal(outcome?.status, "cancelled");
      assert.equal(second.adapter.cancelTargetExecution.mock.callCount(), 0);
      assert.equal(service.getActiveAdapter.mock.callCount(), 0);
      assert.equal(kernel[method].mock.callCount(), 1);
      assert.equal(execute.mock.callCount(), 2);
    });
  }

  it("refuses a stale generation, dead connection, replacement session, or closed notebook", async (t) => {
    const { adapter, paneItem } = makeAdapter();
    const kernel = fakeKernel(t, adapter.getMetadata().kernelspec);
    const replacement = fakeKernel(t, adapter.getMetadata().kernelspec);
    kernel.interrupt = t.mock.fn();
    kernel.restart = t.mock.fn(async () => true);
    replacement.interrupt = t.mock.fn();
    store.runningKernels = [kernel, replacement];
    store.kernelMapping.set(adapter.getPath(), kernel);
    const service = { getAdapterForItem: (item) => (item === paneItem ? adapter : null) };
    const JupyterProvider = require("../../lib/plugin-api/jupyter-provider");
    const provider = new JupyterProvider(null, { getAdapterServices: () => [service] });
    const session = provider.getKernelForItem(paneItem);
    const operation = { session, generation: session.generation, signal: "interrupt" };

    assert.equal(
      await provider.signalKernelForItem(paneItem, {
        ...operation,
        generation: operation.generation - 1,
      }),
      false,
    );
    kernel.transport.lifecycle = "dead";
    for (const signal of ["interrupt", "restart", "shutdown"])
      assert.equal(await provider.signalKernelForItem(paneItem, { ...operation, signal }), false);
    assert.equal(kernel.restart.mock.callCount(), 0);
    assert.equal(kernel.shutdownAndDestroy.mock.callCount(), 0);
    kernel.transport.lifecycle = "ready";
    store.kernelMapping.set(adapter.getPath(), replacement);
    assert.equal(await provider.signalKernelForItem(paneItem, operation), false);
    paneItem.destroyed = true;
    assert.equal(
      await provider.signalKernelForItem(paneItem, {
        ...operation,
        session: replacement.getPluginWrapper(),
      }),
      false,
    );
    assert.equal(kernel.interrupt.mock.callCount(), 0);
    assert.equal(replacement.interrupt.mock.callCount(), 0);
  });

  it("preserves restart failure and propagates operation errors", async (t) => {
    const { adapter, paneItem } = makeAdapter();
    const kernel = fakeKernel(t, adapter.getMetadata().kernelspec);
    kernel.restart = t.mock.fn(async () => false);
    store.runningKernels = [kernel];
    store.kernelMapping.set(adapter.getPath(), kernel);
    const service = { getAdapterForItem: (item) => (item === paneItem ? adapter : null) };
    const JupyterProvider = require("../../lib/plugin-api/jupyter-provider");
    const provider = new JupyterProvider(null, { getAdapterServices: () => [service] });
    const session = provider.getKernelForItem(paneItem);
    const operation = { session, generation: session.generation, signal: "restart" };

    kernel.transport.canRestart = false;
    assert.equal(await provider.signalKernelForItem(paneItem, operation), false);
    assert.equal(kernel.restart.mock.callCount(), 0);
    kernel.transport.canRestart = true;
    assert.equal(await provider.signalKernelForItem(paneItem, operation), false);
    assert.equal(kernel.restart.mock.callCount(), 1);
    kernel.restart.mock.mockImplementation(
      (
        (error) => () =>
          Promise.reject(error)
      )(new Error("restart failed")),
    );
    await assert.rejects(
      provider.signalKernelForItem(paneItem, operation),
      (error) => error instanceof Error && error.message === "restart failed",
    );
  });

  it("rechecks the binding and registration after publishing the external kernel context", async (t) => {
    const { adapter, owner, paneItem } = makeAdapter();
    const kernel = fakeKernel(t, adapter.getMetadata().kernelspec);
    const replacement = fakeKernel(t, adapter.getMetadata().kernelspec);
    kernel.interrupt = t.mock.fn();
    replacement.interrupt = t.mock.fn();
    store.runningKernels = [kernel, replacement];
    const path = adapter.getPath();
    store.kernelMapping.set(path, kernel);
    const service = { getAdapterForItem: (item) => (item === paneItem ? adapter : null) };
    const JupyterProvider = require("../../lib/plugin-api/jupyter-provider");
    const provider = new JupyterProvider(null, { getAdapterServices: () => [service] });
    const session = provider.getKernelForItem(paneItem);
    const operation = { session, generation: session.generation, signal: "interrupt" };
    const originalSetExternal = store.setExternalKernel.bind(store);
    let invalidate = () => store.kernelMapping.set(path, replacement);
    const setExternal = t.mock.method(store, "setExternalKernel", (candidate, context) => {
      if (candidate === kernel) invalidate();
      else originalSetExternal(candidate, context);
    });

    assert.equal(await provider.signalKernelForItem(paneItem, operation), false);
    assert.equal(store.kernelMapping.get(path), replacement);
    store.kernelMapping.set(path, kernel);
    invalidate = () => {
      store.runningKernels = [replacement];
    };
    assert.equal(await provider.signalKernelForItem(paneItem, operation), false);
    assert.equal(store.kernelMapping.get(path), kernel);
    assert.equal(store.runningKernels.includes(kernel), false);

    const publications = setExternal.mock.calls.map((call) => call.arguments);
    assert.equal(publications.length, 2);
    for (const [candidate, context] of publications) {
      assert.equal(candidate, kernel);
      assert.equal(context.paneItem, paneItem);
      assert.equal(context.owner, owner);
    }
    assert.equal(kernel.interrupt.mock.callCount(), 0);
    assert.equal(replacement.interrupt.mock.callCount(), 0);
  });
});
