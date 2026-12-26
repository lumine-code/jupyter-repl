const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Jupyter source command availability", () => {
  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
  });

  it("requires source ownership without requiring a running kernel", async () => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    await lumine.packages.activatePackage("jupyter-repl");
    const target = lumine.workspace.getElement();
    for (const action of [
      "run",
      "run-and-move-down",
      "move-down-and-run",
      "run-all-inline",
      "recalculate-all-inline",
      "clear-results",
    ])
      assert.equal(lumine.commands.canDispatch(target, "jupyter-repl:" + action), false, action);
    assert.equal(lumine.commands.canDispatch(target, "jupyter-repl:start-local-kernel"), true);
    const editor = await lumine.workspace.open();
    assert.equal(lumine.commands.canDispatch(editor.getElement(), "jupyter-repl:run"), true);
    editor.destroy();
    await lumine.packages.deactivatePackage("jupyter-repl");
  });
});
