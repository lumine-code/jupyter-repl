const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

describe("public editorless session execution", () => {
  let main, store, editor, kernels;
  beforeEach(async (t) => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    const pkg = await lumine.packages.activatePackage(path.resolve(__dirname, "../.."));
    main = pkg.mainModule;
    store = require("../../lib/store");
    editor = await lumine.workspace.open();
    const Transport = require("../../lib/kernel-transport");
    const Kernel = require("../../lib/kernel");
    kernels = ["center", "requested"].map((name) => {
      const transport = new Transport(
        { display_name: name, language: "python" },
        editor.getGrammar(),
      );
      transport.setLifecycle("ready");
      transport.setExecutionState("idle");
      const kernel = new Kernel(transport);
      kernel.execute = t.mock.fn((code, callback) => {
        kernel.receive = callback;
        kernel.code = code;
        return { disposeObservation: t.mock.fn() };
      });
      store.runningKernels = [...store.runningKernels, kernel];
      return kernel;
    });
    store.updateEditor(editor);
    t.mock.getter(
      store,
      "kernel",
      (
        (value) => () =>
          value
      )(kernels[0]),
    );
    t.mock.method(
      lumine.workspace,
      "open",
      (
        (value) => () =>
          value
      )(Promise.resolve(null)),
    );
  });
  afterEach(async () => {
    for (const kernel of kernels) kernel.destroy();
    editor.destroy();
    await lumine.packages.deactivatePackage("jupyter-repl");
  });

  function submit(options = {}) {
    const session = kernels[1].getPluginWrapper();
    return main
      .provideJupyterExecution()
      .execute({ session, generation: session.generation, code: "print('requested')", ...options });
  }

  it("runs and renders in the explicitly requested session, independent of the active editor", async () => {
    const receipt = await submit();
    await Promise.resolve();
    assert.equal(receipt.accepted, true);
    assert.equal(kernels[0].execute.mock.callCount(), 0);
    assert.equal(kernels[1].code, "print('requested')");
    kernels[1].receive({ output_type: "stream", name: "stdout", text: "requested\n" });
    kernels[1].receive({ stream: "status", data: "ok" });
    kernels[1].receive({ output_type: "status", execution_state: "idle" });
    const outcome = await receipt.done;
    assert.equal(outcome.status, "ok");
    assert.ok(outcome.requestId);
    assert.equal(kernels[1].outputStore.outputs[0].text, "requested\n");
    assert.deepEqual(kernels[0].outputStore.outputs, []);
  });

  it("keeps explicit session execution available while the source editor has None", async () => {
    lumine.grammars.assignGrammar(editor, lumine.grammars.nullGrammar);
    const receipt = await submit();
    assert.equal(receipt.accepted, true);
    await Promise.resolve();
    assert.equal(kernels[1].code, "print('requested')");
    kernels[1].receive({ stream: "status", data: "ok" });
    kernels[1].receive({ output_type: "status", execution_state: "idle" });
    assert.equal((await receipt.done).status, "ok");
  });

  it("refuses a stale captured generation without sending code", async () => {
    const receipt = await submit({ generation: -1 });
    assert.equal(receipt.accepted, false);
    assert.equal((await receipt.done).status, "unavailable");
    assert.equal(kernels[1].execute.mock.callCount(), 0);
  });

  it("refuses a retired session without selecting the active session", async () => {
    const session = kernels[1].getPluginWrapper();
    kernels[1].destroy();
    const receipt = await main
      .provideJupyterExecution()
      .execute({ session, generation: session.generation, code: "never()" });
    assert.equal(receipt.accepted, false);
    assert.equal(kernels[0].execute.mock.callCount(), 0);
  });

  it("cancels only its observation when the caller signal is aborted", async (t) => {
    const controller = new AbortController();
    const interrupt = t.mock.method(kernels[1], "interrupt", () => {});
    const receipt = await submit({ signal: controller.signal });
    controller.abort();
    assert.equal((await receipt.done).status, "cancelled");
    assert.equal(interrupt.mock.callCount(), 0);
  });

  it("preserves an accepted unknown outcome while its execution facade retires", async () => {
    const receipt = await submit();
    await Promise.resolve();
    main.provideJupyterExecution().dispose();
    kernels[1].receive({
      output_type: "error",
      ename: "ExecutionOutcomeUnknown",
      evalue: "The code may have run.",
      traceback: [],
    });
    kernels[1].receive({ stream: "status", data: "error" });
    kernels[1].receive({ output_type: "status", execution_state: "idle" });
    assert.equal((await receipt.done).status, "unknown");
  });
});
