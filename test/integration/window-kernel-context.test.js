const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { CompositeDisposable, Emitter } = require("lumine");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

describe("window-local kernel status and command pickers", () => {
  let owner, consumer, notebook, notebookDocument, directory;
  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;

    globalThis.attachToDOM(lumine.workspace.getElement());
    await lumine.packages.activatePackage("status-bar");
    owner = new CompositeDisposable();
    notebook = notebookDocument = directory = null;
    const { StatusBarConsumer } = require("../../lib/services/consumed/status-bar/status-bar");
    consumer = new StatusBarConsumer();
  });
  afterEach(async () => {
    consumer.dispose();
    owner.dispose();
    const watchedFile = notebookDocument?.file;
    notebook?.destroy();
    notebookDocument?.destroy();
    await watchedFile?.closed;
    if (directory) fs.rmSync(directory, { recursive: true, force: true });
    await lumine.workspace.discardEditorWindows();
  });
  it("follows a pane's declared session without creating unrelated wrappers", async (t) => {
    const WindowKernelContext = require("../../lib/kernels/window-kernel-context");
    const events = new Emitter();
    owner.add(events);
    const unrelated = { pluginWrapper: null, getPluginWrapper: t.mock.fn() };
    const selected = { pluginWrapper: {} };
    let declared = selected.pluginWrapper;
    const getJupyterKernel = t.mock.fn(() => declared);
    await lumine.workspace.open({
      getTitle: () => "Kernel panel",
      element: document.createElement("div"),
      getJupyterKernel,
      onDidChangeJupyterKernel: (callback) => events.on("binding", callback),
    });
    const session = {
      runningKernels: [],
      kernelMapping: new Map(),
      onDidChangeKernels: (callback) => events.on("kernels", callback),
      onDidChangeCurrentKernel: (callback) => events.on("current", callback),
    };
    getJupyterKernel.mock.resetCalls();
    const context = new WindowKernelContext(session, lumine.workspace.getMainWindow());
    owner.add(context);
    const changes = [];
    owner.add(context.onDidChangeCurrentKernel((kernel) => changes.push(kernel)));
    assert.equal(context.kernel, null);
    assert.equal(getJupyterKernel.mock.callCount(), 0);
    session.runningKernels.push(unrelated, selected);
    events.emit("kernels");
    assert.equal(context.kernel, selected);
    declared = null;
    events.emit("binding");
    assert.equal(context.kernel, null);
    assert.deepEqual(changes, [selected, null]);
    assert.equal(unrelated.getPluginWrapper.mock.callCount(), 0);
  });

  it("keeps the notebook kernel visible while editing its cells", async (t) => {
    await lumine.packages.activatePackage("language-python");
    await lumine.packages.activatePackage("language-json");
    const peer = await lumine.packages.loadPackage("jupyter-view");
    const NotebookDocument = require(path.join(peer.path, "lib/notebook-document"));
    const JupyterNotebookEditor = require(path.join(peer.path, "lib/jupyter-notebook-editor"));
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "jupyter-window-kernel-"));
    const filePath = path.join(directory, "notebook.ipynb");
    fs.writeFileSync(
      filePath,
      JSON.stringify({
        cells: [
          {
            cell_type: "code",
            id: "python",
            metadata: {},
            source: ["1 + 1"],
            execution_count: null,
            outputs: [],
          },
        ],
        metadata: { kernelspec: { name: "python3", language: "python" } },
        nbformat: 4,
        nbformat_minor: 5,
      }),
    );
    notebookDocument = new NotebookDocument(filePath);
    await notebookDocument.load();
    notebook = new JupyterNotebookEditor(notebookDocument);
    await notebook._sourceEditorSetupPromise;
    const window = lumine.workspace.getMainWindow();
    const container = window.getEditorContainer();
    container.getActivePane().activateItem(notebook, { activatePane: true });
    const events = new Emitter();
    owner.add(events);
    const kernel = {
      displayName: "Python 3",
      executionState: "idle",
      onDidChangeStatus: (callback) => events.on("status", callback),
    };
    const session = {
      runningKernels: [kernel],
      kernelMapping: new Map([[filePath, kernel]]),
      markersMapping: new Map(),
      getEmbeddedGrammar: (editor) => editor.getGrammar(),
      newMarkerStore: () => ({}),
      onDidChangeKernels: (callback) => events.on("kernels", callback),
      onDidChangeCurrentKernel: (callback) => events.on("current", callback),
    };
    const WindowKernelContext = require("../../lib/kernels/window-kernel-context");
    const context = new WindowKernelContext(session, window);
    owner.add(context);
    const changed = t.mock.fn();
    owner.add(context.onDidChangeCurrentKernel(changed));
    const service = lumine.packages.getActivePackage("status-bar").mainModule.provideStatusBar();
    lumine.config.set("jupyter-repl.statusBarDisable", false);
    owner.add(
      consumer.addStatusBar(context, service.forWindow(window), {
        window,
        beforeRender: () => require("@lumine-code/etch").setScheduler(lumine.views),
      }),
    );
    const tile = window.getElement().querySelector("status-bar-tile.jupyter-repl");
    assert.equal(context.kernel, kernel);
    assert.ok(tile.textContent.includes("Python 3"));

    for (const language of ["python", "json"]) {
      notebook.setCellLanguage(0, language);
      for (const mode of ["edit", "command"]) {
        notebook.view.setMode(mode);
        await lumine.views.getNextUpdatePromise();
        assert.equal(context.editor ?? null, notebook.getActiveEmbeddedTextEditor());
        if (mode === "edit") assert.equal(context.grammar.scopeName, `source.${language}`);
        assert.equal(context.kernel, kernel);
        assert.equal(context.capture().kernel, kernel);
        assert.notEqual(tile.style.display, "none");
        assert.ok(tile.textContent.includes("Python 3"));
      }
    }
    assert.equal(changed.mock.callCount(), 0);
    session.kernelMapping.delete(filePath);
    events.emit("kernels");
    await lumine.views.getNextUpdatePromise();
    assert.ok(!context.kernel);
    assert.equal(tile.style.display, "none");
  });
  it("shows local kernels without changing the session editor and captures picker targets", async (t) => {
    const WindowKernelContext = require("../../lib/kernels/window-kernel-context");
    const workspace = lumine.workspace;
    const first = await workspace.open();
    const main = workspace.getMainWindow();
    const extra = await workspace.openEditorWindow({ show: true });
    const second = workspace.buildTextEditor();
    extra.getEditorContainer().getActivePane().activateItem(second, { activatePane: true });
    const events = new Emitter();
    owner.add(events);
    const firstKernel = {
      displayName: "First",
      executionState: "idle",
      transport: { lifecycle: "ready" },
      onDidChangeStatus: (callback) => events.on("first-status", callback),
    };
    const secondKernel = {
      displayName: "Second",
      executionState: "idle",
      transport: { lifecycle: "ready" },
      onDidChangeStatus: (callback) => events.on("second-status", callback),
    };
    const session = {
      editor: second,
      activePaneItem: second,
      grammar: second.getGrammar(),
      kernel: secondKernel,
      runningKernels: [firstKernel, secondKernel],
      markersMapping: new Map(),
      kernelMapping: new Map([
        [`Unsaved Editor ${first.id}`, firstKernel],
        [`Unsaved Editor ${second.id}`, secondKernel],
      ]),
      getEmbeddedGrammar: (editor) => editor.getGrammar(),
      newMarkerStore(id) {
        const markers = {};
        this.markersMapping.set(id, markers);
        return markers;
      },
      onDidChangeKernels: (callback) => events.on("kernels", callback),
      onDidChangeCurrentKernel: (callback) => events.on("current", callback),
    };
    const local = new WindowKernelContext(session, main),
      remote = new WindowKernelContext(session, extra);
    owner.add(local, remote);
    assert.equal(local.kernel, firstKernel);
    assert.equal(remote.kernel, secondKernel);
    const service = lumine.packages.getActivePackage("status-bar").mainModule.provideStatusBar();
    for (const [context, window] of [
      [local, main],
      [remote, extra],
    ])
      owner.add(
        consumer.addStatusBar(context, service.forWindow(window), {
          window,
          beforeRender: () => require("@lumine-code/etch").setScheduler(lumine.views),
        }),
      );
    assert.ok(
      main.getElement().querySelector("status-bar-tile.jupyter-repl").textContent.includes("First"),
    );
    assert.ok(
      extra
        .getElement()
        .querySelector("status-bar-tile.jupyter-repl")
        .textContent.includes("Second"),
    );
    assert.equal(session.editor, second);
    const handle = t.mock.fn();
    await consumer.showKernelCommands(local.capture(), handle, main);
    await consumer.showKernelCommands(remote.capture(), handle, extra);
    const left = consumer.signalLists.get(main).view,
      right = consumer.signalLists.get(extra).view;
    assert.equal(left.selectListHost.isVisible(), true);
    assert.equal(right.selectListHost.isVisible(), true);
    assert.equal(right.selectList.getElement().ownerDocument, extra.getDocument());
    session.kernelMapping.delete(`Unsaved Editor ${first.id}`);
    events.emit("kernels");
    assert.equal(local.kernel, null);
    await left.selectList.selectItem(left.selectList.getItems()[0]);
    await left.selectList.confirmSelection();
    assert.equal(handle.mock.calls.at(-1).arguments[1].kernel, firstKernel);
    assert.equal(right.store.kernel, secondKernel);
  });
});
