const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Pending result marker ownership", () => {
  let store, markers, editor, kernel, result;
  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    await lumine.packages.activatePackage("jupyter-repl");
    store = require("../../lib/store");
    result = require("../../lib/result");
    const Kernel = require("../../lib/kernel");
    const KernelTransport = require("../../lib/kernel-transport");
    editor = await lumine.workspace.open();
    editor.setText("pending_code()");
    markers = store.markersMapping.get(editor.id) || store.newMarkerStore(editor.id, editor);
    const transport = new KernelTransport(
      { language: "python", display_name: "Controlled" },
      editor.getGrammar(),
    );
    transport.setLifecycle("ready");
    kernel = new Kernel(transport);
    store.newKernel(kernel, `Unsaved Editor ${editor.id}`, editor, editor.getGrammar());
  });
  afterEach(async () => {
    markers.clear();
    kernel.destroy();
    editor.destroy();
    await lumine.packages.deactivatePackage("jupyter-repl");
  });
  const reserve = () =>
    result.createPendingResult({ editor, kernel, markers }, { row: 0, cellType: "code" });
  it("does not recreate a delayed result in the retired marker store after package deactivation", async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });

    reserve();
    assert.equal(markers.markers.size, 0);
    await lumine.packages.deactivatePackage("jupyter-repl");
    t.mock.timers.tick(20);
    assert.equal(editor.isDestroyed(), false);
    assert.equal(markers.markers.size, 0);
    assert.equal(store.markersMapping.has(editor.id), false);
  });
  it("keeps a live reservation and allows a normal clear followed by another result", (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });

    reserve();
    t.mock.timers.tick(20);
    assert.equal(markers.markers.size, 1);
    markers.clear();
    assert.equal(markers.markers.size, 0);
    reserve();
    t.mock.timers.tick(20);
    assert.equal(markers.markers.size, 1);
  });
});
