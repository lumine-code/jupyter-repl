const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { Disposable } = require("lumine");

const FAMILY = [
  "jupyter-repl",
  "jupyter-cells",
  "jupyter-view",
  "jupyter-inspector",
  "jupyter-variables",
  "jupyter-explorer",
  "jupyter-watches",
  "jupyter-prompt",
  "jupyter-monitor",
];

async function flush() {
  for (let index = 0; index < 12; index++) await Promise.resolve();
}

function main(name) {
  return lumine.packages.getActivePackage(name).mainModule;
}

function peerModule(name, file) {
  return require(path.resolve(lumine.packages.getLoadedPackage(name).path, "lib", file));
}

async function stopFamily() {
  for (const name of [...FAMILY].reverse()) {
    if (lumine.packages.isPackageLoaded(name)) await lumine.packages.unloadPackage(name);
  }
  await flush();
}

async function activateFamily(order = FAMILY) {
  for (const name of order) {
    await lumine.packages.activatePackage(
      name === "jupyter-repl" ? path.resolve(__dirname, "../..") : name,
    );
  }
  await flush();
}

// The runtime, service hub and all consumers are real. Only the wire boundary
// is controlled, so late messages and channel order remain deterministic.
function kernel(grammar) {
  const KernelTransport = require("../../lib/kernel-transport");
  const Kernel = require("../../lib/kernel");
  class Transport extends KernelTransport {
    supportsComms = false;
    requests = [];
    constructor() {
      super({ name: "python3", display_name: "Python 3", language: "python" }, grammar);
      this.setLifecycle("ready");
      this.setExecutionState("idle");
    }
    execute(code, receive) {
      this.requests.push({ code, receive });
      return { cancelQueued: () => false };
    }
    executeWatch(code, receive) {
      return this.execute(code, receive);
    }
    complete(code, receive) {
      const record = { code, receive };
      this.requests.push(record);
      return new Disposable();
    }
    inspect(code, _cursor, receive) {
      return this.complete(code, receive);
    }
    reply(record, type, content, channel = "iopub") {
      record.receive(
        {
          header: { msg_id: `${type}-${this.requests.length}`, msg_type: type },
          parent_header: { msg_id: "request", msg_type: "execute_request" },
          content,
        },
        channel,
      );
    }
    finish(record, outputs = []) {
      for (const output of outputs) {
        const { output_type: type, ...content } = output;
        this.reply(record, type, content);
      }
      this.reply(record, "execute_reply", { status: "ok" }, "shell");
      this.reply(record, "status", { execution_state: "idle" });
    }
  }
  return new Kernel(new Transport());
}

describe("nine-package Jupyter lifecycle", () => {
  let kernels, edges;

  beforeEach(async () => {
    globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
    kernels = [];
    edges = [];
    await stopFamily();
    await lumine.packages.activatePackage("language-python");
    await lumine.packages.activatePackage("language-ipython");
    await lumine.packages.activatePackage("language-json");
    await lumine.packages.activatePackage("language-text");
  });

  afterEach(async () => {
    for (const edge of edges.reverse()) edge.dispose();
    for (const item of [...lumine.workspace.getPaneItems()]) item.destroy?.();
    for (const value of kernels) value.destroy();
    await stopFamily();
    await lumine.fileWatchClient.settlePendingTeardown();
  });

  function makeKernel() {
    const value = kernel(lumine.grammars.grammarForScopeName("source.python"));
    kernels.push(value);
    return value;
  }

  async function sourceEditor(code = "# %%\nvalue = 1") {
    const editor = await lumine.workspace.open();
    editor.setText(code);
    lumine.grammars.assignLanguageMode(editor.getBuffer(), "source.python");
    await editor.getBuffer().getLanguageMode().atTransactionEnd?.();
    return editor;
  }

  function registerEditor(value, editor) {
    const store = require("../../lib/store");
    store.newKernel(value, `Unsaved Editor ${editor.id}`, editor, editor.getGrammar());
    store.updateEditor(editor);
    store.updateActivePaneItem(editor);
    return value.getPluginWrapper();
  }

  for (const order of [
    FAMILY,
    [...FAMILY.slice(1), FAMILY[0]],
    [
      "jupyter-prompt",
      "jupyter-monitor",
      ...FAMILY.filter((name) => !["jupyter-prompt", "jupyter-monitor"].includes(name)),
    ],
  ]) {
    it(`connects all nine packages with ${order[0]} activated first`, async () => {
      await activateFamily(order);
      const provider = main("jupyter-repl").provideJupyterKernel();
      const output = main("jupyter-repl").provideJupyterOutput();
      const execution = main("jupyter-repl").provideJupyterExecution();
      assert.equal(main("jupyter-variables").getSession().provider, provider);
      assert.equal(main("jupyter-watches").getSession().provider, provider);
      assert.equal(main("jupyter-watches").getSession().outputService, output);
      assert.equal(
        main("jupyter-inspector").deserializeInspectorPane().component.session.provider,
        provider,
      );
      assert.equal(main("jupyter-view").executionService, execution);
      assert.equal(peerModule("jupyter-view", "output-renderer").get(), output);
      assert.equal(peerModule("jupyter-cells", "services").getExecution(), execution);
      assert.equal(peerModule("jupyter-cells", "services").getKernel(), provider);
      assert.equal(peerModule("jupyter-cells", "services").getOutput(), output);
      assert.equal(main("jupyter-prompt").getKernelProvider(), provider);
      assert.equal(main("jupyter-prompt").getExecutionService(), execution);
      assert.equal(main("jupyter-prompt").getPromptPanel(), null);
      assert.equal(main("jupyter-monitor").deserializeMonitorPane().component.provider, provider);
    });
  }

  async function promptPanel() {
    lumine.commands.dispatch(lumine.views.getView(lumine.workspace), "jupyter-prompt:toggle-focus");
    await flush();
    return main("jupyter-prompt").getPromptPanel();
  }

  it("runs standalone prompt code on its captured session through shared dock output", async () => {
    await activateFamily();
    const editor = await sourceEditor();
    const value = makeKernel();
    registerEditor(value, editor);
    const panel = await promptPanel();
    const running = panel.run("print('prompt')");
    await flush();
    const request = value.transport.requests.find((record) => record.code === "print('prompt')");
    assert.ok(request);
    const otherEditor = await sourceEditor();
    const other = makeKernel();
    registerEditor(other, otherEditor);
    value.transport.finish(request, [{ output_type: "stream", name: "stdout", text: "prompt\n" }]);
    await running;
    assert.equal(panel.history[0].status, "ok");
    assert.equal(value.outputStore.outputs.at(-1).text, "prompt\n");
    assert.equal(
      other.transport.requests.some((record) => record.code === "print('prompt')"),
      false,
    );
  });

  it("retires prompt observation on unload while the runtime and monitor stay available", async () => {
    await activateFamily();
    const editor = await sourceEditor();
    const value = makeKernel();
    const session = registerEditor(value, editor);
    const monitor = main("jupyter-monitor").deserializeMonitorPane();
    const panel = await promptPanel();
    const running = panel.run("never_finishes()");
    await flush();
    const request = value.transport.requests.find((record) => record.code === "never_finishes()");
    assert.ok(request);
    await lumine.packages.unloadPackage("jupyter-prompt");
    await running;
    assert.equal(panel.destroyed, true);
    assert.equal(panel.history[0].status, "cancelled");
    assert.equal(session.isDestroyed(), false);
    assert.ok(monitor.component.provider.getRunningKernels().includes(session));
    value.transport.finish(request, [{ output_type: "stream", name: "stdout", text: "late\n" }]);
    await flush();
    assert.equal(
      value.outputStore.outputs.some((output) => output.text === "late\n"),
      false,
    );
    await lumine.packages.activatePackage("jupyter-prompt");
    assert.equal(
      main("jupyter-prompt").getKernelProvider(),
      main("jupyter-repl").provideJupyterKernel(),
    );
    assert.equal(main("jupyter-prompt").getPromptPanel(), null);
  });

  it("unloads and restores the standalone monitor without retiring shared sessions", async () => {
    await activateFamily();
    const editor = await sourceEditor();
    const session = registerEditor(makeKernel(), editor);
    const provider = main("jupyter-repl").provideJupyterKernel();
    const monitor = main("jupyter-monitor").deserializeMonitorPane();
    await lumine.workspace.open(monitor);
    assert.ok(monitor.component.provider.getRunningKernels().includes(session));
    await lumine.packages.unloadPackage("jupyter-monitor");
    assert.equal(monitor.destroyed, true);
    assert.equal(session.isDestroyed(), false);
    assert.equal(main("jupyter-prompt").getKernelProvider(), provider);
    await lumine.packages.activatePackage("jupyter-monitor");
    await flush();
    const restored = main("jupyter-monitor").deserializeMonitorPane();
    assert.notEqual(restored, monitor);
    assert.equal(restored.component.provider, provider);
    assert.ok(restored.component.provider.getRunningKernels().includes(session));
  });

  it("resolves an inactive panel expression to its own session", async () => {
    await activateFamily();
    const editor = await sourceEditor();
    const active = registerEditor(makeKernel(), editor);
    const target = makeKernel();
    const store = require("../../lib/store");
    store.commitNotebookKernel(store.prepareNotebookKernel(target, "panel-owned-session"));
    const session = target.getPluginWrapper();
    const item = await main("jupyter-explorer").provideExplorer().explore(session, "value");
    target.transport.finish(target.transport.requests[0], [
      { output_type: "stream", name: "stdout", text: '{"kind":"scalar","repr":"value"}\n' },
    ]);
    await flush();
    await lumine.workspace.open(editor);
    const expression = item.element
      .querySelector("lumine-text-editor.explorer-expression")
      .getModel();
    const provider = main("jupyter-repl").provideJupyterKernel();
    assert.equal(provider.getActiveKernel(), active);
    assert.equal(provider.getKernelForEditor(expression), session);
    assert.equal(provider.getKernelForItem(item), session);
    assert.equal(
      main("jupyter-repl").provideJupyterContext().getFocusedEditor({ target: expression.element }),
      expression,
    );
  });

  it("resolves notebook fragments through their document adapter with another editor active", async () => {
    await activateFamily();
    const notebook = await main("jupyter-view").newNotebook();
    await notebook._sourceEditorSetupPromise;
    const adapterService = main("jupyter-view").provideJupyterAdapter();
    const adapter = adapterService.getAdapterForItem(notebook);
    const target = makeKernel();
    const integration = require("../../lib/adapters/adapter-integration");
    assert.equal(
      await integration.bindExistingAdapterKernel([adapterService], adapter, target),
      true,
    );
    const fragment = notebook.getCellEditor(1);
    const editor = await sourceEditor();
    const active = registerEditor(makeKernel(), editor);
    const provider = main("jupyter-repl").provideJupyterKernel();
    assert.equal(provider.getActiveKernel(), active);
    assert.equal(provider.getKernelForEditor(fragment), target.getPluginWrapper());
    assert.equal(provider.getKernelForItem(notebook), target.getPluginWrapper());
    assert.equal(
      peerModule("jupyter-cells", "services").getAdapter(notebook).getKernelOwner(),
      notebook.document,
    );
  });

  it("invalidates real-session observations before late output reaches panel models", async () => {
    await activateFamily();
    const editor = await sourceEditor();
    const value = makeKernel();
    const session = registerEditor(value, editor);
    const watch = main("jupyter-watches").getSession().storeFor(session).createWatch();
    watch.setCode("value");
    watch.toggleWatching();
    const variables = main("jupyter-variables").getSession().storeFor(session);
    variables.fetchVariables();
    await flush();
    const old = [...value.transport.requests];
    value.transport.emitDidResetComms("Connection replaced");
    for (const request of old)
      value.transport.finish(request, [{ output_type: "stream", name: "stdout", text: "late" }]);
    await flush();
    assert.equal(session.generation, 1);
    assert.equal(watch.getCode(), "value");
    assert.deepEqual(watch.outputStore.outputs, []);
    assert.equal(watch._running, false);
    assert.deepEqual(variables.variables, []);
    assert.equal(variables.refreshing, false);
  });

  it("keeps watch models and editors when a real output provider edge is replaced", async () => {
    await activateFamily();
    const editor = await sourceEditor();
    const session = registerEditor(makeKernel(), editor);
    const watches = main("jupyter-watches");
    const watch = watches.getSession().storeFor(session).createWatch();
    watch.setCode("value");
    watch.outputStore.appendOutput({ output_type: "stream", name: "stdout", text: "retained" });
    const pane = await lumine.workspace.open(watches.WATCHES_URI);
    // The Watches package owns the Etch instance that mounted this component.
    await pane.component.update();
    const firstEditor = [...watches.getSession().storeFor(session).editors.keys()][0];
    assert.ok(firstEditor, "Watches mounted the expression editor");
    const output = main("jupyter-repl").provideJupyterOutput();
    const replacement = new Proxy(output, {});
    const edge = lumine.packages.serviceHub.provide("jupyter.output", "1.0.0", replacement);
    edges.push(edge);
    await flush();
    await pane.component.update();
    assert.ok(watches.getSession().outputService === replacement, "Watches uses the new provider");
    const store = watches.getSession().storeFor(session);
    assert.ok(store.watches[0] === watch, "Watches retained the original watch");
    assert.equal(watch.getCode(), "value");
    assert.equal(watch.outputStore.outputs[0].text, "retained");
    assert.ok(
      [...store.editors.keys()][0] === firstEditor,
      "Watches retained the expression editor",
    );
    edge.dispose();
    await flush();
    assert.notEqual(pane.destroyed, true);
    assert.equal(watch.outputStore.outputs[0].text, "retained");
  });

  it("reconnects notebook and cells consumers after runtime cache teardown", async () => {
    await activateFamily();
    const notebook = await main("jupyter-view").newNotebook();
    await notebook._sourceEditorSetupPromise;
    const canvas = document.createElement("canvas");
    canvas.width = 2;
    canvas.height = 3;
    canvas.getContext("2d").fillRect(0, 0, canvas.width, canvas.height);
    const png = canvas.toDataURL("image/png");
    const cell = notebook.document.getCell(0);
    cell.addOutput({
      output_type: "display_data",
      data: { "image/png": png.split(",")[1] },
      metadata: {},
    });
    const storedOutputs = JSON.stringify(cell.outputs);
    const waitForPng = (alt, description) =>
      globalThis.conditionPromise(() => {
        const image = notebook.getElement()?.querySelector(".jupyter-output-container img");
        return (
          image?.alt === alt &&
          image.getAttribute("src") === png &&
          image.complete &&
          image.naturalWidth === canvas.width &&
          image.naturalHeight === canvas.height
        );
      }, description);
    await waitForPng("Output", "notebook PNG rendered through REPL");

    const cells = peerModule("jupyter-cells", "services");
    const firstExecution = cells.getExecution();
    const firstOutput = peerModule("jupyter-view", "output-renderer").get();
    const prompt = main("jupyter-prompt");
    const monitor = main("jupyter-monitor").deserializeMonitorPane();
    const retired = makeKernel();
    const retiredSession = retired.getPluginWrapper();
    require("../../lib/store").commitNotebookKernel(
      require("../../lib/store").prepareNotebookKernel(retired, "retired-session"),
    );
    await lumine.packages.unloadPackage("jupyter-repl");
    await flush();
    assert.equal(retiredSession.isDestroyed(), true);
    assert.equal(notebook.document.isDestroyed(), false);
    assert.ok(lumine.workspace.getPaneItems().includes(notebook));
    assert.equal(cells.getExecution(), null);
    assert.equal(main("jupyter-view").executionService, null);
    assert.equal(peerModule("jupyter-view", "output-renderer").get(), null);
    await waitForPng("", "notebook PNG rendered without the REPL provider");
    assert.equal(JSON.stringify(cell.outputs), storedOutputs);
    assert.equal(prompt.getKernelProvider(), null);
    assert.equal(prompt.getExecutionService(), null);
    assert.deepEqual(monitor.component.provider.getRunningKernels(), []);
    assert.notEqual(monitor.destroyed, true);
    await lumine.packages.activatePackage(path.resolve(__dirname, "../.."));
    await flush();
    assert.ok(cells.getExecution());
    assert.equal(cells.getExecution() !== firstExecution, true);
    assert.equal(main("jupyter-view").executionService, cells.getExecution());
    assert.equal(peerModule("jupyter-view", "output-renderer").get() !== firstOutput, true);
    await waitForPng("Output", "notebook PNG rendered through the new REPL provider");
    assert.equal(JSON.stringify(cell.outputs), storedOutputs);
    assert.equal(prompt.getExecutionService(), cells.getExecution());
    assert.equal(prompt.getKernelProvider(), main("jupyter-repl").provideJupyterKernel());
    assert.equal(monitor.component.provider, prompt.getKernelProvider());
    const fresh = makeKernel();
    assert.notEqual(fresh.getPluginWrapper().id, retiredSession.id);
    const service = main("jupyter-view").provideJupyterAdapter();
    const adapter = service.getAdapterForItem(notebook);
    assert.equal(
      await require("../../lib/adapters/adapter-integration").bindExistingAdapterKernel(
        [service],
        adapter,
        fresh,
      ),
      true,
    );
    assert.equal(
      main("jupyter-repl").provideJupyterKernel().getKernelForItem(notebook),
      fresh.getPluginWrapper(),
    );
    notebook.document.updateCellSource(0, "1 + 1", notebook);
    const notebookRun = main("jupyter-view").executeNotebook("cell", false, {
      target: notebook.getElement(),
    });
    const notebookReceipt = await notebookRun;
    assert.equal(notebookReceipt.accepted, true);
    await flush();
    const notebookRequest = fresh.transport.requests.at(-1);
    assert.equal(notebookRequest.code, "1 + 1");
    fresh.transport.finish(notebookRequest, [
      {
        output_type: "execute_result",
        data: { "text/plain": "2" },
        metadata: {},
        execution_count: 1,
      },
    ]);
    assert.equal((await notebookReceipt.done).status, "ok");
    assert.equal(notebook.document.getCell(0).outputs.at(-1).data["text/plain"], "2");

    const editor = await sourceEditor("# %%\nprint('source')");
    const sourceKernel = makeKernel();
    registerEditor(sourceKernel, editor);
    const sourceRun = peerModule("jupyter-cells", "run-cells").runCell(editor, false, editor);
    const sourceReceipt = await sourceRun;
    assert.equal(sourceReceipt.accepted, true);
    await flush();
    const sourceRequest = sourceKernel.transport.requests.at(-1);
    assert.ok(sourceRequest.code.includes("print('source')"));
    sourceKernel.transport.finish(sourceRequest, [
      { output_type: "stream", name: "stdout", text: "source\n" },
    ]);
    assert.equal((await sourceReceipt.done).status, "ok");
  });

  it("does not let disposed same-object edges erase their replacements", async () => {
    await activateFamily();
    const output = main("jupyter-repl").provideJupyterOutput();
    for (const name of [
      "jupyter-cells",
      "jupyter-view",
      "jupyter-inspector",
      "jupyter-variables",
      "jupyter-watches",
    ]) {
      const consumer = main(name);
      const old = consumer.consumeJupyterOutput(output);
      const current = consumer.consumeJupyterOutput(output);
      edges.push(current);
      old.dispose();
      const actual =
        name === "jupyter-cells"
          ? peerModule(name, "services").getOutput()
          : name === "jupyter-watches"
            ? consumer.getSession().outputService
            : peerModule(name, "output-renderer").get();
      assert.equal(actual, output, name);
    }
    const provider = main("jupyter-repl").provideJupyterKernel();
    const execution = main("jupyter-repl").provideJupyterExecution();
    const prompt = main("jupyter-prompt");
    const oldKernel = prompt.consumeJupyterKernel(provider);
    const currentKernel = prompt.consumeJupyterKernel(provider);
    const oldExecution = prompt.consumeJupyterExecution(execution);
    const currentExecution = prompt.consumeJupyterExecution(execution);
    const monitor = main("jupyter-monitor");
    const oldMonitor = monitor.consumeJupyterKernel(provider);
    const currentMonitor = monitor.consumeJupyterKernel(provider);
    edges.push(currentKernel, currentExecution, currentMonitor);
    oldKernel.dispose();
    oldExecution.dispose();
    oldMonitor.dispose();
    assert.equal(prompt.getKernelProvider(), provider);
    assert.equal(prompt.getExecutionService(), execution);
    assert.equal(monitor.deserializeMonitorPane().component.provider, provider);
  });
});
