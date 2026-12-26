const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { Disposable, Emitter } = require("lumine");

async function flush() {
  for (let turn = 0; turn < 12; turn++) await Promise.resolve();
}

describe("notebook adapter provider edge ownership", () => {
  let main, integration, kernel, transport, owner, adapter, service, item, editor, leases, jobs;

  beforeEach(async (t) => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    if (lumine.packages.isPackageLoaded("jupyter-repl"))
      await lumine.packages.unloadPackage("jupyter-repl");
    const pack = await lumine.packages.activatePackage(path.resolve(__dirname, "../.."));
    main = pack.mainModule;
    integration = require("../../lib/adapter-integration");
    const KernelTransport = require("../../lib/kernel-transport");
    const Kernel = require("../../lib/kernel");
    class Transport extends KernelTransport {
      supportsComms = false;
      requests = [];
      constructor(grammar) {
        super({ name: "python3", display_name: "Python 3", language: "python" }, grammar);
        this.setLifecycle("ready");
        this.setExecutionState("idle");
      }
      execute(code, receive) {
        this.requests.push({ code, receive });
        return { cancelQueued: () => false };
      }
      reply(record, type, content, channel = "iopub") {
        record.receive(
          {
            header: { msg_id: "reply", msg_type: type },
            parent_header: { msg_id: "request", msg_type: "execute_request" },
            content,
          },
          channel,
        );
      }
    }
    editor = lumine.workspace.buildTextEditor();
    editor.setText("while True: pass");
    const events = new Emitter();
    owner = {
      id: "provider-owned-notebook",
      getPath: () => "C:/work/provider-owned-notebook.ipynb",
      isDestroyed: () => owner.destroyed === true,
      onDidDestroy: (callback) => events.on("destroy", callback),
      onDidChangePath: () => new Disposable(),
      destroy() {
        if (owner.destroyed) return;
        owner.destroyed = true;
        events.emit("destroy");
        events.dispose();
      },
    };
    item = {
      element: document.createElement("div"),
      getPath: owner.getPath,
      getTitle: () => "Provider lifetime",
      getURI: () => "lumine://jupyter-provider-lifetime-test",
      canCopy: () => false,
      isDestroyed: owner.isDestroyed,
      onDidDestroy: owner.onDidDestroy,
      destroy: owner.destroy,
    };
    lumine.workspace.getCenter().getActivePane().addItem(item);
    const target = {
      id: "endless-cell",
      type: "code",
      executable: true,
      source: editor.getText(),
      row: 0,
      editor,
    };
    jobs = [];
    adapter = {
      getPaneItem: () => item,
      getKernelOwner: () => owner,
      getPath: owner.getPath,
      getTitle: item.getTitle,
      getMetadata: () => ({ kernelspec: { name: "python3", language: "python" } }),
      getKernelLanguage: () => "python",
      getKernelGrammar: () => editor.getGrammar(),
      getActiveTargetId: () => target.id,
      getKernelTarget: () => target,
      getRunTarget: (id) => (id === target.id ? target : null),
      getRunTargets: () => [target],
      setKernelSpec: () => true,
      clearTargetOutputs: t.mock.fn(),
      beginTargetExecution: t.mock.fn((target) => {
        const job = { target, active: true, finished: false, disposed: 0 };
        job.lease = new Disposable(() => {
          job.disposed++;
          if (!job.finished) job.active = false;
        });
        jobs.push(job);
        return job.lease;
      }),
      appendTargetOutput: t.mock.fn(),
      finishTargetExecution: t.mock.fn((target) => {
        const job = jobs.find((candidate) => candidate.target === target);
        if (job) {
          job.finished = true;
          job.active = false;
        }
      }),
    };
    service = { getAdapterForItem: (candidate) => (candidate === item ? adapter : null) };
    leases = [main.consumeJupyterAdapter(service)];
    await flush();
    transport = new Transport(editor.getGrammar());
    kernel = new Kernel(transport);
    const context = integration.captureAdapterKernelContext([service], adapter);
    assert.equal(await integration.bindAdapterKernel(context, kernel, { owned: false }), true);
    t.mock.method(kernel, "interrupt", () => {});
  });

  afterEach(async () => {
    for (const lease of leases.reverse()) lease.dispose();
    kernel?.destroy();
    owner?.destroy();
    editor?.destroy();
    await flush();
    if (lumine.packages.isPackageLoaded("jupyter-repl"))
      await lumine.packages.unloadPackage("jupyter-repl");
    await lumine.fileWatchClient.settlePendingTeardown();
  });

  function lateOutput() {
    transport.reply(transport.requests[0], "stream", { name: "stdout", text: "late output" });
  }

  it("routes global notebook commands through a minimal item resolver", (t) => {
    t.mock.method(
      lumine.workspace.getCenter(),
      "getActivePaneItem",
      (
        (value) => () =>
          value
      )(item),
    );
    const context = integration.captureAdapterKernelContext([service]);
    assert.equal(context.adapter, adapter);
    assert.equal(integration.handleAdapterKernelCommand([service], "interrupt-kernel"), true);
    assert.equal(kernel.interrupt.mock.callCount(), 1);
  });

  it("keeps an endless request alive until the last duplicate provider lease disappears", async () => {
    leases.push(main.consumeJupyterAdapter(service));
    const receipt = await main
      .provideJupyterExecution()
      .execute({ item, owner, targets: adapter.getRunTargets(), scope: "all" });
    await flush();
    assert.equal(transport.requests.length, 1);
    let settled = false;
    receipt.done.then(() => {
      settled = true;
    });
    leases[0].dispose();
    await flush();
    assert.equal(settled, false);
    lateOutput();
    assert.equal(adapter.appendTargetOutput.mock.callCount(), 1);
    leases[1].dispose();
    const outcome = await receipt.done;
    await flush();
    assert.equal(outcome.status, "unavailable");
    assert.equal(owner.isDestroyed(), false);
    assert.equal(jobs[0].disposed, 1);
    assert.equal(jobs[0].active, false);
    assert.equal(kernel.getPluginWrapper().isDestroyed(), false);
    assert.equal([...kernel._inFlight.values()][0].onResults, null);
    lateOutput();
    assert.equal(adapter.appendTargetOutput.mock.callCount(), 1);
    assert.equal(adapter.finishTargetExecution.mock.callCount(), 0);
    assert.equal(kernel.interrupt.mock.callCount(), 0);
  });

  it("revokes an explicit MCP target's observation without destroying its live document or interrupting code", async (t) => {
    const observed = t.mock.fn();
    const execution = integration.runExplicitAdapterTarget(
      [service],
      adapter,
      kernel,
      adapter.getRunTargets()[0],
      observed,
    );
    await flush();
    assert.equal(transport.requests.length, 1);
    leases[0].dispose();
    const outcome = await execution;
    assert.equal(outcome.status, "cancelled");
    assert.equal(outcome.reason, "notebook adapter provider retired");
    assert.equal(jobs[0].disposed, 1);
    assert.equal([...kernel._inFlight.values()][0].onResults, null);
    lateOutput();
    assert.equal(observed.mock.callCount(), 0);
    assert.equal(adapter.appendTargetOutput.mock.callCount(), 0);
    assert.equal(adapter.finishTargetExecution.mock.callCount(), 0);
    assert.equal(kernel.interrupt.mock.callCount(), 0);
  });

  it("combines invocation cancellation with target ownership and removes the observation", async () => {
    const controller = new AbortController();
    const execution = integration.runExplicitAdapterTarget(
      [service],
      adapter,
      kernel,
      adapter.getRunTargets()[0],
      null,
      { signal: controller.signal },
    );
    await flush();
    controller.abort();
    const outcome = await execution;
    assert.equal(outcome.status, "cancelled");
    assert.equal(jobs[0].disposed, 1);
    assert.equal([...kernel._inFlight.values()][0].onResults, null);
    assert.equal(kernel.interrupt.mock.callCount(), 0);
  });

  it("allows the same provider object to return without reviving its revoked requests", async () => {
    const first = await main
      .provideJupyterExecution()
      .execute({ item, owner, targets: adapter.getRunTargets(), scope: "all" });
    await flush();
    leases[0].dispose();
    assert.equal((await first.done).status, "unavailable");
    await flush();
    leases.push(main.consumeJupyterAdapter(service));
    const second = await main
      .provideJupyterExecution()
      .execute({ item, owner, targets: adapter.getRunTargets(), scope: "all" });
    await flush();
    assert.equal(transport.requests.length, 2);
    jobs[0].lease.dispose();
    assert.equal(jobs[1].active, true);
    assert.ok(jobs[1].disposed === 0);
    lateOutput();
    assert.equal(adapter.appendTargetOutput.mock.callCount(), 0);
    transport.reply(transport.requests[1], "stream", { name: "stdout", text: "current provider" });
    transport.reply(transport.requests[1], "execute_reply", { status: "ok" }, "shell");
    transport.reply(transport.requests[1], "status", { execution_state: "idle" });
    assert.equal((await second.done).status, "ok");
    assert.equal(jobs[1].finished, true);
    assert.equal(jobs[1].disposed, 1);
    assert.equal(adapter.appendTargetOutput.mock.callCount(), 1);
    assert.equal(kernel.interrupt.mock.callCount(), 0);
  });

  it("disposes a lease returned after reentrant provider revocation during begin", async (t) => {
    const disposed = t.mock.fn();
    adapter.beginTargetExecution.mock.mockImplementation(() => {
      leases[0].dispose();
      return new Disposable(disposed);
    });
    const receipt = await main
      .provideJupyterExecution()
      .execute({ item, owner, targets: adapter.getRunTargets(), scope: "all" });
    assert.equal((await receipt.done).status, "unavailable");
    await flush();
    assert.equal(disposed.mock.callCount(), 1);
    assert.ok(transport.requests.length === 0);
    assert.equal(owner.isDestroyed(), false);
    assert.equal(adapter.finishTargetExecution.mock.callCount(), 0);
  });

  it("disposes a normal lease only after the provider finishes its captured job", async () => {
    const execution = integration.runExplicitAdapterTarget(
      [service],
      adapter,
      kernel,
      adapter.getRunTargets()[0],
    );
    await flush();
    assert.equal(jobs[0].active, true);
    assert.ok(jobs[0].disposed === 0);
    transport.reply(transport.requests[0], "execute_reply", { status: "ok" }, "shell");
    transport.reply(transport.requests[0], "status", { execution_state: "idle" });
    assert.equal((await execution).status, "ok");
    assert.equal(jobs[0].finished, true);
    assert.equal(jobs[0].active, false);
    assert.equal(jobs[0].disposed, 1);
  });

  it("refuses a begin hook that does not return its required execution lease", async () => {
    adapter.beginTargetExecution.mock.mockImplementation(() => undefined);
    const receipt = await main
      .provideJupyterExecution()
      .execute({ item, owner, targets: adapter.getRunTargets(), scope: "all" });
    const outcome = await receipt.done;
    assert.equal(outcome.status, "error");
    assert.equal(outcome.error.ename, "TypeError");
    assert.ok(outcome.error.evalue.includes("must return a Disposable"));
    assert.ok(transport.requests.length === 0);
    assert.equal(kernel.interrupt.mock.callCount(), 0);
  });
});
