const { moveDown } = require("../lib/source-analysis/cursor-motion");

describe("execution cursor scrolling", () => {
  let editor, scroll;

  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    editor = lumine.workspace.buildTextEditor();
    editor.setText("first\n\nnext\nlast");
    scroll = jasmine.createSpy("autoscroll request");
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
    expect(editor.getCursorBufferPosition().toArray()).toEqual([2, 0]);
    expect(scroll.calls.allArgs().map(([event]) => event.options.mode)).toEqual([[25, 75]]);
  });

  it("preserves the viewport when execution scrolling is disabled", () => {
    lumine.config.set("jupyter-repl.scrollOnMoveDown", "none");
    moveDown(editor, 0);
    expect(editor.getCursorBufferPosition().toArray()).toEqual([2, 0]);
    expect(scroll).not.toHaveBeenCalled();
  });

  it("keeps explicit centering available through core", () => {
    lumine.config.set("jupyter-repl.scrollOnMoveDown", "center");
    moveDown(editor, 0);
    expect(scroll.calls.allArgs().map(([event]) => event.options.mode)).toEqual([[50, 50]]);
  });

  it("follows the same zone when execution appends a line", () => {
    lumine.config.set("jupyter-repl.scrollOnMoveDown", "zone");
    moveDown(editor, 3);
    expect(editor.getText()).toBe("first\n\nnext\nlast\n");
    expect(editor.getCursorBufferPosition().toArray()).toEqual([4, 0]);
    expect(scroll.calls.allArgs().map(([event]) => event.options.mode)).toEqual([[25, 75]]);
  });
});
