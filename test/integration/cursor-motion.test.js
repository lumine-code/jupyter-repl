const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { moveDown } = require("../../lib/source-analysis/cursor-motion");

describe("execution cursor scrolling", () => {
  let editor, scroll;

  beforeEach(async (t) => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    editor = lumine.workspace.buildTextEditor();
    editor.setText("first\n\nnext\nlast");
    scroll = t.mock.fn();
    editor.onDidRequestAutoscroll(scroll);
    lumine.config.set("editor.scrollZone", [25, 75]);
  });

  afterEach(() => {
    editor.destroy();
    lumine.config.unset("editor.scrollZone");
    lumine.config.unset("jupyter-repl.scrollOnMoveDown");
  });

  it("uses the shared zone once after moving past blank rows", () => {
    lumine.config.set("jupyter-repl.scrollOnMoveDown", "zone");
    moveDown(editor, 0);
    assert.deepEqual(editor.getCursorBufferPosition().toArray(), [2, 0]);
    assert.deepEqual(
      scroll.mock.calls.map((call) => call.arguments).map(([event]) => event.options.mode),
      [[25, 75]],
    );
  });

  it("preserves the viewport when execution scrolling is disabled", () => {
    lumine.config.set("jupyter-repl.scrollOnMoveDown", "none");
    moveDown(editor, 0);
    assert.deepEqual(editor.getCursorBufferPosition().toArray(), [2, 0]);
    assert.equal(scroll.mock.callCount(), 0);
  });

  it("keeps explicit centering available through core", () => {
    lumine.config.set("jupyter-repl.scrollOnMoveDown", "center");
    moveDown(editor, 0);
    assert.deepEqual(
      scroll.mock.calls.map((call) => call.arguments).map(([event]) => event.options.mode),
      [[50, 50]],
    );
  });

  it("follows the same zone when execution appends a line", () => {
    lumine.config.set("jupyter-repl.scrollOnMoveDown", "zone");
    moveDown(editor, 3);
    assert.equal(editor.getText(), "first\n\nnext\nlast\n");
    assert.deepEqual(editor.getCursorBufferPosition().toArray(), [4, 0]);
    assert.deepEqual(
      scroll.mock.calls.map((call) => call.arguments).map(([event]) => event.options.mode),
      [[25, 75]],
    );
  });
});
