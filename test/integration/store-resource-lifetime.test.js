const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { Disposable } = require("lumine");

describe("store resource ownership", () => {
  let store;

  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    // The singleton may have been reloaded by a lifecycle spec; always create
    // this case's store from the current module generation.
    const Store = require("../../lib/store").constructor;
    store = new Store();
  });

  afterEach(() => {
    store.dispose();
    store.emitter.dispose();
  });

  it("releases the marker store when its editor is destroyed", async (t) => {
    const editor = await lumine.workspace.open();
    const markers = store.newMarkerStore(editor.id, editor);
    t.mock.method(markers, "clear");
    editor.destroy();
    assert.ok(markers.clear.mock.callCount() > 0);
    assert.equal(store.markersMapping.has(editor.id), false);
  });

  it("releases the active item's kernel subscription on disposal", (t) => {
    const dispose = t.mock.fn();
    store.updateActivePaneItem({
      getJupyterKernel: () => null,
      onDidChangeJupyterKernel: () => new Disposable(dispose),
    });
    store.dispose();
    assert.equal(dispose.mock.callCount(), 1);
    assert.equal(store._activeItemKernelSubscription, null);
  });

  it("resolves the kernel only once when selecting an editor in per-file mode", async (t) => {
    const editor = await lumine.workspace.open();
    store.globalMode = false;
    store.updateActivePaneItem(editor);
    const lookup = t.mock.getter(store, "kernel", () => null);
    store.updateEditor(editor);
    assert.equal(lookup.mock.callCount(), 1);
    editor.destroy();
  });

  it("does not map an old file to a different global kernel after an observer switches tabs", async (t) => {
    const first = await lumine.workspace.open();
    const second = await lumine.workspace.open();
    const firstPath = "/project/first.py";
    const secondPath = "/project/second.r";
    t.mock.method(first, "getPath", () => firstPath);
    t.mock.method(second, "getPath", () => secondPath);
    const python = {};
    const r = {};
    store.globalMode = true;
    t.mock.getter(store, "kernel", () => (store.editor === first ? python : r));
    store.subscriptions.add(
      store.onDidChangeCurrentKernel((kernel) => {
        if (kernel === python) store.updateEditor(second);
      }),
    );
    store.updateEditor(first);
    assert.ok(store.editor === second, "The newer editor should remain current");
    assert.equal(store.kernelMapping.has(firstPath), false);
    assert.equal(store.kernelMapping.get(secondPath), r);
    first.destroy();
    second.destroy();
  });

  it("clears launch markers and context references on disposal", () => {
    store.startingKernels.set("Python 3", true);
    store._externalKernel = {};
    store._externalKernelContext = { paneItem: {} };
    store.dispose();
    assert.equal(store.startingKernels.size, 0);
    assert.equal(store._externalKernel, null);
    assert.equal(store._externalKernelContext, null);
    assert.equal(store.activePaneItem, null);
    assert.equal(store.editor, null);
  });
});
