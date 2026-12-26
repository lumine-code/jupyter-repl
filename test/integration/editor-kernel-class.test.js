const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
let Kernel = require("../../lib/kernel");

// The package puts a `jupyter-kernel` class on every editor whose file has a
// running kernel, so styles and keymaps can be scoped to one. `observeTextEditors`
// fires once per editor already open, and it used to re-sweep the whole
// workspace from there — one pass over every editor, for every editor. Splitting
// that into a single-editor update is only correct if an editor opened after a
// kernel started still gets marked, which is what this pins.

const PACKAGE_PATH = path.join(__dirname, "../..");

describe("the jupyter-kernel editor class", () => {
  let store;
  let directory;
  let previousEditor;
  let editors;
  let kernels;

  beforeEach(
    async () => {
      const textGrammarPackage = await lumine.packages.activatePackage("language-text");
      await textGrammarPackage.resourceLoadPromise;
      editors = [];
      kernels = [];
      directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "jupyter-repl-class-")));

      const activation = lumine.packages.activatePackage(PACKAGE_PATH);
      lumine.commands.dispatch(lumine.views.getView(lumine.workspace), "jupyter-repl:debug-toggle");
      await activation;
      store = require("../../lib/store");
      previousEditor = store.editor;
      Kernel = require("../../lib/kernel");
    },
    { timeout: 30000 },
  );

  afterEach(async () => {
    for (const editor of editors) {
      editor.destroy();
    }
    for (const kernel of kernels) kernel.destroy();
    store.runningKernels = [];
    store.kernelMapping.clear();
    if (previousEditor && !previousEditor.isDestroyed()) {
      store.editor = previousEditor;
    }
    await lumine.packages.deactivatePackage("jupyter-repl");
    await lumine.fileWatchClient.settlePendingTeardown();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  async function openEditor(filePath) {
    const editor = await lumine.workspace.open(filePath);
    editors.push(editor);
    return editor;
  }

  // `getFilesForKernel` narrows on `instanceof Kernel` before reading the
  // grammar off it, so a plain object would take the multi-language branch.
  function startKernelFor(filePath) {
    const KernelTransport = require("../../lib/kernel-transport");
    const transport = new KernelTransport(
      { name: "python3", language: "python", display_name: "Python" },
      { name: "Python" },
    );
    transport.setLifecycle("ready");
    transport.setExecutionState("idle");
    const kernel = new Kernel(transport);
    kernels.push(kernel);
    store.runningKernels.push(kernel);
    store.kernelMapping.set(filePath, kernel);
    return kernel;
  }

  function write(name) {
    const filePath = path.join(directory, name);
    fs.writeFileSync(filePath, "print(1)\n");
    return filePath;
  }

  it("coalesces embedded grammar updates only during the current visit to an editor", async (t) => {
    const markdown = await lumine.packages.activatePackage("language-gfm");
    await markdown.resourceLoadPromise;
    const other = await openEditor(write("other.txt"));
    const editor = await openEditor(write("first.md"));
    editor.setGrammar(lumine.grammars.grammarForScopeName("source.gfm"));
    const pane = lumine.workspace.paneForItem(editor);
    const update = t.mock.method(store, "setGrammar", () => {});
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100000 });
    try {
      editor.setCursorBufferPosition([0, 1]);
      t.mock.timers.tick(50);
      editor.setCursorBufferPosition([0, 2]);
      t.mock.timers.tick(74);
      assert.equal(update.mock.callCount(), 0);
      t.mock.timers.tick(1);
      assert.deepEqual(globalThis.callArgs(update), [[editor]]);

      editor.setCursorBufferPosition([0, 3]);
      pane.activateItem(other);
      pane.activateItem(editor);
      update.mock.resetCalls();
      t.mock.timers.tick(75);
      assert.equal(update.mock.callCount(), 0);

      editor.setCursorBufferPosition([0, 4]);
      store.subscriptions.dispose();
      update.mock.resetCalls();
      t.mock.timers.tick(75);
      assert.equal(update.mock.callCount(), 0);
    } finally {
      t.mock.timers.reset();
    }
  });

  it("tracks grammar changes on the active editor and cancels work when it closes", async (t) => {
    const markdown = await lumine.packages.activatePackage("language-gfm");
    await markdown.resourceLoadPromise;
    const editor = await openEditor(write("dynamic.txt"));
    const update = t.mock.method(store, "setGrammar", () => {});
    editor.setGrammar(lumine.grammars.grammarForScopeName("source.gfm"));
    update.mock.resetCalls();
    t.mock.timers.enable({ apis: ["setTimeout"] });
    try {
      editor.setCursorBufferPosition([0, 1]);
      t.mock.timers.tick(75);
      assert.deepEqual(globalThis.callArgs(update), [[editor]]);
      editor.setCursorBufferPosition([0, 2]);
      editor.setGrammar(lumine.grammars.grammarForScopeName("text.plain"));
      update.mock.resetCalls();
      t.mock.timers.tick(75);
      assert.equal(update.mock.callCount(), 0);
      editor.setGrammar(lumine.grammars.grammarForScopeName("source.gfm"));
      editor.setCursorBufferPosition([0, 3]);
      editor.destroy();
      update.mock.resetCalls();
      t.mock.timers.tick(75);
      assert.equal(update.mock.callCount(), 0);
    } finally {
      t.mock.timers.reset();
    }
  });

  it("marks an editor whose file has a running kernel, and leaves the others alone", async () => {
    const withKernel = await openEditor(write("with.py"));
    const withoutKernel = await openEditor(write("without.py"));

    startKernelFor(withKernel.getPath());
    store._emitKernelsChanged();

    assert.equal(withKernel.element.classList.contains("jupyter-kernel"), true);
    assert.equal(withoutKernel.element.classList.contains("jupyter-kernel"), false);
  });

  it("marks an editor opened after its kernel was already running", async () => {
    const filePath = write("later.py");
    startKernelFor(filePath);
    store._emitKernelsChanged();

    const editor = await openEditor(filePath);

    assert.equal(editor.element.classList.contains("jupyter-kernel"), true);
  });

  it("unmarks every editor once the kernel is gone", async () => {
    const editor = await openEditor(write("gone.py"));
    startKernelFor(editor.getPath());
    store._emitKernelsChanged();
    assert.equal(editor.element.classList.contains("jupyter-kernel"), true);

    store.runningKernels = [];
    store.kernelMapping.clear();
    store._emitKernelsChanged();

    assert.equal(editor.element.classList.contains("jupyter-kernel"), false);
  });

  it("updates every matching split without visiting unrelated editors", async (t) => {
    const other = await openEditor(write("other.py"));
    const editor = await openEditor(write("shared.py"));
    const split = editor.copy();
    editors.push(split);
    lumine.workspace.paneForItem(editor).splitRight({ activate: false }).addItem(split);
    const key = editor.getPath();
    const kernel = startKernelFor(key);
    store.kernelMapping.set(key, new Map([[kernel.grammar.name, kernel]]));
    const lookup = t.mock.method(lumine.workspace, "getTextEditorsForPath");
    const scan = t.mock.method(lumine.workspace, "getTextEditors");
    const unrelated = t.mock.method(other, "getElement");
    store._emitKernelsChanged();
    globalThis.assertCalledWith(lookup, key, { exact: true });
    assert.equal(editor.element.classList.contains("jupyter-kernel"), true);
    assert.equal(split.element.classList.contains("jupyter-kernel"), true);
    store.kernelMapping.delete(key);
    store._emitKernelsChanged();
    assert.equal(editor.element.classList.contains("jupyter-kernel"), false);
    assert.equal(split.element.classList.contains("jupyter-kernel"), false);
    assert.equal(scan.mock.callCount(), 0);
    assert.equal(unrelated.mock.callCount(), 0);
  });

  it("marks the specific untitled editor and follows its first save", async (t) => {
    const editor = await openEditor();
    const split = editor.copy();
    editors.push(split);
    lumine.workspace.paneForItem(editor).splitRight({ activate: false }).addItem(split);
    const lookup = t.mock.method(lumine.workspace, "getTextEditorForId");
    startKernelFor(`Unsaved Editor ${editor.id}`);
    store._emitKernelsChanged();
    globalThis.assertCalledWith(lookup, String(editor.id));
    assert.equal(editor.element.classList.contains("jupyter-kernel"), true);
    assert.equal(split.element.classList.contains("jupyter-kernel"), false);
    store.updateEditor(editor);
    editor.getBuffer().setPath(write("saved.py"));
    assert.equal(editor.element.classList.contains("jupyter-kernel"), true);
    assert.equal(split.element.classList.contains("jupyter-kernel"), true);
  });
});
