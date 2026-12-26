const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("concurrent kernel pickers in editor windows", () => {
  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;

    globalThis.attachToDOM(lumine.workspace.getElement());
    await lumine.packages.activatePackage("jupyter-repl");
  });
  afterEach(async () => {
    await lumine.packages.deactivatePackage("jupyter-repl");
    await lumine.workspace.discardEditorWindows();
  });
  it("keeps local kernel choices bound to each initiating editor", async (t) => {
    const { KernelManager } = require("../../lib/kernel-manager");
    const KernelPicker = require("../../lib/kernel-picker");
    const workspace = lumine.workspace;
    const first = await workspace.open();
    const extra = await workspace.openEditorWindow({ show: false });
    const second = workspace.buildTextEditor();
    extra.getEditorContainer().getActivePane().activateItem(second, { activatePane: true });
    const spec = { name: "python3", display_name: "Python 3", language: "python" };
    const specs = t.mock.method(
      KernelManager.prototype,
      "getAllKernelSpecsForGrammar",
      (
        (value) => () =>
          Promise.resolve(value)
      )([spec]),
    );
    const start = t.mock.method(KernelManager.prototype, "startKernel", () => {});
    const pickers = [];
    const toggle = KernelPicker.prototype.toggle;
    t.mock.method(KernelPicker.prototype, "toggle", function (context) {
      pickers.push(this);
      return toggle.call(this, context);
    });
    const local = lumine.commands.dispatch(first.getElement(), "jupyter-repl:start-local-kernel");
    const remote = lumine.commands.dispatch(second.getElement(), "jupyter-repl:start-local-kernel");
    await Promise.all([local, remote]);
    assert.equal(specs.mock.callCount(), 2);
    assert.equal(pickers.length, 2);
    assert.equal(
      pickers.every((picker) => picker.selectListHost.isVisible()),
      true,
    );
    assert.equal(
      pickers[0].selectList.getElement().ownerDocument,
      workspace.getMainWindow().getDocument(),
    );
    assert.equal(pickers[1].selectList.getElement().ownerDocument, extra.getDocument());
    for (const picker of pickers) {
      await picker.selectList.selectItem(spec);
      await picker.selectList.confirmSelection();
    }
    assert.deepEqual(
      start.mock.calls.map((call) => call.arguments).map((args) => args[2]),
      [first, second],
    );
  });
});
