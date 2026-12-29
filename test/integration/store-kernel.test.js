const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const store = require("../../lib/store");

// The store used to derive the current kernel through mobx, so every consumer
// re-read it for free and `filePath` was a cached computed. Both are plain now:
// the kernel change is announced by whoever mutates the state, and nothing
// caches. These specs pin the two behaviours that depended on mobx.

describe("store kernel tracking", () => {
  let previousEditor;
  let previousActivePaneItem;
  let editor;

  function fakeKernel(name = "Python 3") {
    return {
      displayName: name,
      grammar: { name: "Python", scopeName: "source.python" },
      language: "python",
    };
  }

  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    previousEditor = store.editor;
    previousActivePaneItem = store.activePaneItem;
    editor = await lumine.workspace.open();
    store.updateEditor(editor);
    store.updateActivePaneItem(editor);
  });

  afterEach(() => {
    store.kernelMapping.clear();
    store.runningKernels = [];
    editor.destroy();
    // Only hand back what is still alive: the store reads the grammar off
    // whatever editor it is given, and an earlier spec may have destroyed the
    // one that was current when this file started.
    const live = previousEditor && !previousEditor.isDestroyed() ? previousEditor : null;
    store.updateEditor(live);
    store.updateActivePaneItem(live ? previousActivePaneItem : null);
  });

  it("announces the current kernel when one is mapped to the active file", () => {
    const seen = [];
    const subscription = store.onDidChangeCurrentKernel((kernel) => seen.push(kernel));
    const kernel = fakeKernel();

    store.kernelMapping.set(store.filePath, new Map([[store.grammar.name, kernel]]));
    store._emitKernelsChanged();

    assert.equal(store.kernel, kernel);
    assert.deepEqual(seen, [kernel]);
    subscription.dispose();
  });

  it("stays quiet when a change leaves the same kernel current", () => {
    const kernel = fakeKernel();
    store.kernelMapping.set(store.filePath, new Map([[store.grammar.name, kernel]]));
    store._emitKernelsChanged();

    let calls = 0;
    const subscription = store.onDidChangeCurrentKernel(() => calls++);

    // Re-announcing the same state must not look like a change.
    store._emitKernelsChanged();
    store.updateActivePaneItem(editor);

    assert.equal(calls, 0);
    subscription.dispose();
  });

  it("announces the other file's kernel on a tab switch, in event order", async () => {
    // A tab switch fires did-change-active-pane-item first and
    // did-change-active-text-editor second; the store hears them in that
    // order. The first sees the sticky old editor and must stay quiet; the
    // second carries the new file and must announce its kernel.
    const kernelA = fakeKernel("A");
    const kernelB = fakeKernel("B");
    const editorB = await lumine.workspace.open();
    store.kernelMapping.set(store.filePath, new Map([[store.grammar.name, kernelA]]));
    store._emitKernelsChanged();
    assert.equal(store.kernel, kernelA);

    const seen = [];
    const subscription = store.onDidChangeCurrentKernel((kernel) => seen.push(kernel));

    store.updateActivePaneItem(editorB);
    store.updateEditor(editorB);
    const keyB = store.filePath;
    store.kernelMapping.set(keyB, new Map([[store.grammar.name, kernelB]]));
    store._emitKernelsChanged();

    assert.equal(store.kernel, kernelB);
    assert.equal(seen[seen.length - 1], kernelB);

    // And back: the same two-step sequence re-announces the first kernel.
    store.updateActivePaneItem(editor);
    store.updateEditor(editor);
    assert.equal(store.kernel, kernelA);
    assert.equal(seen[seen.length - 1], kernelA);

    subscription.dispose();
    editorB.destroy();
  });

  it("announces the change when the active pane item moves away", () => {
    const kernel = fakeKernel();
    store.kernelMapping.set(store.filePath, new Map([[store.grammar.name, kernel]]));
    store._emitKernelsChanged();

    const seen = [];
    const subscription = store.onDidChangeCurrentKernel((k) => seen.push(k));

    // A non-editor centre item with no path of its own has no kernel.
    store.updateActivePaneItem({ getURI: () => "lumine://something-else" });

    assert.equal(store.kernel, null);
    assert.deepEqual(seen, [null]);
    subscription.dispose();
  });

  it("reports the kernel an active pane item declares for itself", () => {
    // The store used to name jupyter-explorer and the inspector by URI. It
    // asks the item instead now, so a panel that has moved into its own
    // package still gets the status bar to follow what is on screen.
    const kernel = fakeKernel("Panel kernel");
    store.runningKernels = [kernel];

    store.updateActivePaneItem({
      getURI: () => "lumine://some-other-package/panel",
      getJupyterKernel: () => kernel,
    });

    assert.equal(store.kernel, kernel);
  });

  it("maps a declared plugin wrapper without creating sessions for unrelated kernels", (t) => {
    // Another package only ever holds wrappers, and consumers inside this one
    // expect the internal kernel, so the wrapper must not escape.
    const kernel = fakeKernel();
    const wrapper = {};
    kernel.getPluginWrapper = () => wrapper;
    const unrelated = { ...fakeKernel(), pluginWrapper: null, getPluginWrapper: t.mock.fn() };
    store.runningKernels = [unrelated, kernel];

    store.updateActivePaneItem({ getJupyterKernel: () => wrapper });

    assert.equal(store.kernel, kernel);
    assert.equal(unrelated.getPluginWrapper.mock.callCount(), 0);
  });

  it("answers null for a declared kernel it does not know", () => {
    store.runningKernels = [fakeKernel()];
    store.updateActivePaneItem({ getJupyterKernel: () => ({ displayName: "A stranger" }) });

    assert.equal(store.kernel, null);
  });

  it("follows an item that changes which kernel it shows", () => {
    const { Emitter } = require("lumine");
    const first = fakeKernel("First");
    const second = fakeKernel("Second");
    store.runningKernels = [first, second];

    const emitter = new Emitter();
    let shown = first;
    store.updateActivePaneItem({
      getJupyterKernel: () => shown,
      onDidChangeJupyterKernel: (callback) => emitter.on("did-change", callback),
    });

    const seen = [];
    const subscription = store.onDidChangeCurrentKernel((kernel) => seen.push(kernel));

    shown = second;
    emitter.emit("did-change");

    assert.equal(store.kernel, second);
    assert.deepEqual(seen, [second]);
    subscription.dispose();
  });

  it("keeps an unsaved notebook kernel current across split views of one document", () => {
    const owner = {};
    const firstView = { document: owner };
    const secondView = { document: owner };
    const kernel = fakeKernel("Notebook kernel");
    store.runningKernels = [kernel];
    store.updateActivePaneItem(firstView);
    store.setExternalKernel(kernel, {
      filePath: "Jupyter Adapter document-1",
      paneItem: firstView,
      owner,
    });

    store.updateActivePaneItem(secondView);

    assert.equal(store.kernel, kernel);
  });

  it("keeps a prepared notebook binding silent until commit and restores it on rollback", (t) => {
    const previous = fakeKernel("Previous");
    const next = {
      ...fakeKernel("Next"),
      kernelSpec: { display_name: "Next" },
      transport: {},
    };
    const filePath = "C:\\work\\notebook.ipynb";
    store.kernelMapping.set(filePath, previous);
    const added = t.mock.fn();
    const changed = t.mock.fn();
    const subscriptions = [store.onDidAddKernel(added), store.onDidChangeKernels(changed)];

    const rolledBack = store.prepareNotebookKernel(next, filePath);
    assert.equal(store.kernelMapping.get(filePath), next);
    assert.ok(!store.runningKernels.includes(next));
    assert.equal(added.mock.callCount(), 0);
    assert.equal(changed.mock.callCount(), 0);
    assert.equal(store.rollbackNotebookKernel(rolledBack), true);
    assert.equal(store.kernelMapping.get(filePath), previous);

    const committed = store.prepareNotebookKernel(next, filePath);
    assert.equal(store.commitNotebookKernel(committed), true);
    assert.ok(store.runningKernels.includes(next));
    assert.deepEqual(globalThis.callArgs(added), [[next]]);
    assert.equal(changed.mock.callCount(), 1);

    for (const subscription of subscriptions) subscription.dispose();
  });

  it("moves a kernel from its unsaved placeholder onto the saved path", (t) => {
    // An editor with no path is keyed by its id; saving has to carry the
    // kernel over, or it is stranded under a key nothing looks up again.
    const unsavedKey = `Unsaved Editor ${editor.id}`;
    const kernel = fakeKernel();
    // A mapping holds either a Kernel or a grammar-name map; the map is the
    // shape a spec can build without a real kernel.
    const mapping = new Map([[store.grammar.name, kernel]]);
    store.kernelMapping.set(unsavedKey, mapping);

    const savedPath = "/tmp/saved-by-spec.py";
    t.mock.method(editor, "getPath", () => savedPath);
    store.forceEditorUpdate();

    assert.equal(store.kernelMapping.has(unsavedKey), false);
    assert.equal(store.kernelMapping.get(savedPath), mapping);
  });

  it("leaves the mapping alone when the editor was never unsaved", (t) => {
    const savedPath = "/tmp/already-saved.py";
    t.mock.method(editor, "getPath", () => savedPath);
    const mapping = new Map([[store.grammar.name, fakeKernel()]]);
    store.kernelMapping.set(savedPath, mapping);

    store.forceEditorUpdate();

    assert.equal(store.kernelMapping.get(savedPath), mapping);
    assert.equal(store.kernelMapping.size, 1);
  });
});
