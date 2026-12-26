const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("empty kernel store lookup", () => {
  let store, editor, Kernel;

  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    // A preceding package lifecycle spec can replace this whole module graph.
    const Store = require("../../lib/store").constructor;
    Kernel = require("../../lib/kernel");
    store = new Store();
    editor = await lumine.workspace.open();
    store.editor = editor;
    store.activePaneItem = editor;
    store.grammar = editor.getGrammar();
  });

  afterEach(() => {
    store.runningKernels = [];
    store.dispose();
    store.emitter.dispose();
    editor.destroy();
  });

  function knownKernel(grammar = store.grammar) {
    const kernel = Object.create(Kernel.prototype);
    kernel.transport = { grammar, kernelSpec: { display_name: "Test kernel" } };
    return kernel;
  }

  it("keeps replacement collections writable through the store facade", () => {
    const kernel = knownKernel();
    const path = "/work/shared.ipynb";
    const kernels = [kernel];
    const mapping = new Map([[path, kernel]]);
    const starting = new Map([["pending", true]]);
    store.runningKernels = kernels;
    store.kernelMapping = mapping;
    store.startingKernels = starting;
    store.activePaneItem = { getPath: () => path };

    assert.equal(store.runningKernels, kernels);
    assert.equal(store.kernelMapping, mapping);
    assert.equal(store.startingKernels, starting);
    assert.equal(store.kernel, kernel);
    store.startKernel("another");
    assert.equal(starting.get("another"), true);
    store.deleteKernel(kernel);
    assert.equal(mapping.has(path), false);
    assert.deepEqual(store.runningKernels, []);
  });

  it("does not consult pane, editor path, grammar, or config when there is nothing to resolve", (t) => {
    const pane = {
      getJupyterKernel: t.mock.fn(() => {
        throw new Error("Unexpected pane lookup");
      }),
    };
    store.activePaneItem = pane;
    store.globalMode = true;
    store.grammar = {
      get name() {
        throw new Error("Unexpected grammar lookup");
      },
    };
    const path = t.mock.method(editor, "getPath", () => {
      throw new Error("Unexpected editor path lookup");
    });
    const config = t.mock.method(lumine.config, "get");
    const grammar = t.mock.method(store, "getEmbeddedGrammar", () => {
      throw new Error("Unexpected embedded grammar lookup");
    });

    assert.equal(store.kernel, null);
    assert.equal(pane.getJupyterKernel.mock.callCount(), 0);
    assert.equal(path.mock.callCount(), 0);
    assert.equal(config.mock.callCount(), 0);
    assert.equal(grammar.mock.callCount(), 0);
  });

  it("preserves a provisional notebook binding before its kernel joins the running set", () => {
    const kernel = knownKernel();
    const path = "/work/provisional.ipynb";
    store.activePaneItem = { getPath: () => path };
    const registration = store.prepareNotebookKernel(kernel, path);

    assert.ok(store.runningKernels.length === 0);
    assert.equal(store.kernel, kernel);
    assert.equal(store.rollbackNotebookKernel(registration), true);
    assert.equal(store.kernel, null);
  });

  it("preserves a running global kernel that has no file mapping yet", () => {
    const grammar = { name: "Python", scopeName: "source.python" };
    const kernel = knownKernel(grammar);
    store.globalMode = true;
    store.grammar = grammar;
    store.runningKernels.push(kernel);

    assert.ok(store.kernelMapping.size === 0);
    assert.equal(store.kernel, kernel);
  });

  it("announces start, path remapping, and stop through the current data", (t) => {
    const firstPath = "/work/first.py";
    const secondPath = "/work/renamed.py";
    let currentPath = firstPath;
    t.mock.method(editor, "getPath", () => currentPath);
    const kernel = knownKernel();
    const seen = [];
    store.onDidChangeCurrentKernel((current) => seen.push(current));
    assert.equal(store.kernel, null);
    store.runningKernels.push(kernel);
    store.kernelMapping.set(firstPath, kernel);
    store._emitKernelsChanged();
    assert.equal(store.kernel, kernel);
    currentPath = secondPath;
    store._notifyKernelChanged();
    assert.equal(store.kernel, null);
    store.remapKernelKey(firstPath, secondPath);
    assert.equal(store.kernel, kernel);
    store.deleteKernel(kernel);
    assert.equal(store.kernel, null);
    assert.ok(store.kernelMapping.size === 0);
    assert.ok(store.runningKernels.length === 0);
    assert.deepEqual(seen, [kernel, null, kernel, null]);
  });

  it("does not parse huge or malformed global mappings or produce repeated notifications", (t) => {
    const originalGet = lumine.config.get.bind(lumine.config);
    let mappings;
    const config = t.mock.method(lumine.config, "get", (key, ...args) =>
      key === "jupyter-repl.languageMappings" ? mappings : originalGet(key, ...args),
    );
    const notifications = t.mock.method(lumine.notifications, "addError", () => {});
    store.globalMode = true;
    store.grammar = { name: "Python", scopeName: "source.python" };
    for (const value of [
      JSON.stringify(
        Object.fromEntries(
          Array.from({ length: 10000 }, (_, index) => [`language-${index}`, `grammar-${index}`]),
        ),
      ),
      "{",
    ]) {
      mappings = value;
      for (let index = 0; index < 100; index++) assert.equal(store.kernel, null);
    }
    assert.equal(config.mock.callCount(), 0);
    assert.equal(notifications.mock.callCount(), 0);
  });
});
