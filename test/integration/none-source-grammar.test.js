const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

describe("Jupyter source execution with None", () => {
  let main, store, editor, grammar, execution;

  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;

    globalThis.attachToDOM(lumine.workspace.getElement());
    await lumine.packages.activatePackage("language-python");
    main = (await lumine.packages.activatePackage(path.resolve(__dirname, "../.."))).mainModule;
    store = require("../../lib/store");
    editor = await lumine.workspace.open("none-source.py");
    editor.setText("first()\nsecond()\n");
    grammar = editor.getGrammar();
    store.updateEditor(editor);
    store.updateActivePaneItem(editor);
  });

  afterEach(async () => {
    execution?.dispose();
    execution = null;
    await lumine.packages.deactivatePackage("jupyter-repl");
    editor.destroy();
  });

  it("disables source commands before flattening text or resolving a source context", async (t) => {
    lumine.grammars.assignGrammar(editor, lumine.grammars.nullGrammar);
    assert.equal(editor.getBuffer().getText(), "first()\nsecond()\n");
    const read = t.mock.method(editor, "getText", () => {
      throw new Error("None source must not be read");
    });
    const resolve = t.mock.method(store, "getEmbeddedGrammar");
    const event = { target: editor.element };
    for (const command of [
      "run",
      "run-and-move-down",
      "move-down-and-run",
      "run-all-inline",
      "recalculate-all-inline",
      "clear-results",
      "clear-and-restart",
    ])
      assert.equal(
        lumine.commands.canDispatch(editor.element, "jupyter-repl:" + command),
        false,
        command,
      );
    await main.run(false, event);
    await main.runAllInline(event);
    const commands = require("../../lib/execution/run-commands").createRunCommands({
      store,
      getExecution: () => {
        throw new Error("None must not resolve execution");
      },
      getCellsService: () => null,
      getIntegration: () => {
        throw new Error("None must not resolve adapters");
      },
      getAdapters: () => [],
      isCurrent: () => true,
    });
    await commands.recalculateAllInline(event);
    await commands.clearResults(event);
    await commands.clearAndRestart(event);
    assert.equal(
      await require("../../lib/execution/execution-context").captureEditorContext(store, editor),
      null,
    );
    assert.equal(read.mock.callCount(), 0);
    assert.equal(resolve.mock.callCount(), 0);

    lumine.grammars.assignGrammar(editor, grammar);
    assert.equal(lumine.commands.canDispatch(editor.element, "jupyter-repl:run"), true);
    assert.equal(
      (await require("../../lib/execution/execution-context").captureEditorContext(store, editor))
        .grammar,
      grammar,
    );
  });

  it("retires inline outputs without clearing a shared kernel log and creates a fresh marker owner on resume", (t) => {
    const markers = store.newMarkerStore(editor.id, editor);
    const bubble = {
      marker: { id: "old", getStartBufferPosition: () => ({ row: 0 }) },
      destroyed: false,
      destroy: t.mock.fn(),
    };
    markers.new(bubble);
    const Transport = require("../../lib/kernel-transport");
    const Kernel = require("../../lib/kernel");
    const transport = new Transport({ display_name: "shared", language: "python" }, grammar);
    transport.setLifecycle("ready");
    transport.setExecutionState("idle");
    const kernel = new Kernel(transport);
    const clear = t.mock.method(kernel.outputStore, "clear");
    const shutdown = t.mock.method(kernel, "destroy");
    store.runningKernels = [...store.runningKernels, kernel];
    store.kernelMapping.set(editor.getPath(), kernel);

    lumine.grammars.assignGrammar(editor, lumine.grammars.nullGrammar);
    assert.equal(markers.destroyed, true);
    assert.equal(bubble.destroy.mock.callCount(), 1);
    assert.equal(store.markersMapping.has(editor.id), false);
    assert.equal(store.newMarkerStore(editor.id, editor), null);
    assert.equal(clear.mock.callCount(), 0);
    assert.equal(shutdown.mock.callCount(), 0);
    assert.equal(store.kernelMapping.get(editor.getPath()), kernel);

    lumine.grammars.assignGrammar(editor, grammar);
    assert.notEqual(store.newMarkerStore(editor.id, editor), markers);
    store.kernelMapping.delete(editor.getPath());
    kernel.destroy();
  });

  it("cancels pending source preparation immediately when None is selected", async (t) => {
    let release;
    const manager = {
      startKernelFor: t.mock.fn(
        globalThis.mockResult.value(
          new Promise((resolve) => {
            release = resolve;
          }),
        ),
      ),
    };
    const result = require("../../lib/output/result");
    const render = t.mock.method(result, "createResultAsync", () => {});
    execution = require("../../lib/services/provided/execution").provideJupyterExecution({
      store,
      kernelManager: manager,
      getAdapterServices: () => [],
    });
    const receipt = await execution.execute({
      editor,
      blocks: [{ code: "first()", row: 0, cellType: "code" }],
    });
    assert.equal(receipt.accepted, true);
    assert.ok(manager.startKernelFor.mock.callCount() > 0);
    lumine.grammars.assignGrammar(editor, lumine.grammars.nullGrammar);
    const read = t.mock.method(editor, "getText", () => {
      throw new Error("Retired source must not be read");
    });
    assert.equal((await receipt.done).status, "cancelled");
    release(null);
    await Promise.resolve();
    assert.equal(read.mock.callCount(), 0);
    assert.equal(render.mock.callCount(), 0);
  });

  it("refuses explicit source service calls and adapter block analysis without a source read", async (t) => {
    lumine.grammars.assignGrammar(editor, lumine.grammars.nullGrammar);
    const read = t.mock.method(editor, "getText", () => {
      throw new Error("None source must not be read");
    });
    const selections = t.mock.method(editor, "getSelections");
    execution = require("../../lib/services/provided/execution").provideJupyterExecution({
      store,
      kernelManager: {},
      getAdapterServices: () => [],
    });
    const receipt = await execution.execute({
      editor,
      grammar,
      blocks: [{ code: "first()", row: 0, cellType: "code" }],
    });
    assert.equal(receipt.accepted, false);
    const AdapterTargetExecution = require("../../lib/adapters/adapter-target-execution");
    const targets = new AdapterTargetExecution({ store, documents: {} });
    const target = { id: "cell", type: "code", editor };
    const adapter = { getActiveTargetId: () => target.id, getRunTarget: () => target };
    selections.mock.resetCalls();
    assert.deepEqual(targets.getEditorRunTargets(adapter, false), []);
    assert.equal(targets.isExecutableTarget(target), false);
    assert.equal(targets.getMarkerStore(editor), null);
    assert.equal(read.mock.callCount(), 0);
    assert.equal(selections.mock.callCount(), 0);
  });

  it("detaches running source output on None without interrupting the shared kernel", async (t) => {
    const Transport = require("../../lib/kernel-transport");
    const Kernel = require("../../lib/kernel");
    const transport = new Transport({ display_name: "shared", language: "python" }, grammar);
    transport.setLifecycle("ready");
    transport.setExecutionState("idle");
    const kernel = new Kernel(transport);
    kernel.execute = t.mock.fn((_code, receive) => {
      kernel.receive = receive;
      return { disposeObservation: t.mock.fn() };
    });
    const interrupt = t.mock.method(kernel, "interrupt", () => {});
    const shutdown = t.mock.method(kernel, "destroy");
    store.runningKernels = [...store.runningKernels, kernel];
    store.kernelMapping.set(editor.getPath(), kernel);
    const receipt = await main.provideJupyterExecution().execute({
      editor,
      blocks: [{ code: "first()", row: 0, cellType: "code" }],
    });
    assert.equal(receipt.accepted, true);
    await globalThis.conditionPromise(() => Boolean(kernel.receive));
    const markers = store.markersMapping.get(editor.id);

    lumine.grammars.assignGrammar(editor, lumine.grammars.nullGrammar);
    assert.equal((await receipt.done).status, "cancelled");
    kernel.receive({ output_type: "stream", name: "stdout", text: "late output\n" });
    kernel.receive({ stream: "status", data: "ok" });
    kernel.receive({ output_type: "status", execution_state: "idle" });
    assert.equal(markers.destroyed, true);
    assert.equal(store.markersMapping.has(editor.id), false);
    assert.equal(interrupt.mock.callCount(), 0);
    assert.equal(shutdown.mock.callCount(), 0);
    assert.equal(store.kernelMapping.get(editor.getPath()), kernel);
  });
});
