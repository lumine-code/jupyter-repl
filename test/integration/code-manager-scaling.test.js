const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { findCodeBlockAtRow } = require("../../lib/code-manager");

// The old private containing-range query could walk backwards to the top of
// the file. These pin both parts of the replacement contract: Jupyter asks the
// public exact-row API only for foldable rows, and still returns real folds.
describe("code-manager scaling", () => {
  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
  });

  let editor;

  const open = async (text) => {
    await lumine.packages.activatePackage("language-python");
    editor = await lumine.workspace.open("code-manager-scaling.py");
    editor.getBuffer().setText(text);
    const languageMode = editor.getBuffer().getLanguageMode();
    if (languageMode.atTransactionEnd) {
      await languageMode.atTransactionEnd();
    }
    return editor;
  };

  describe("the fold-range query", () => {
    it("is not asked about a row that is not foldable", async (t) => {
      await open(Array.from({ length: 200 }, (_, i) => `x${i} = ${i}`).join("\n"));
      const foldQueries = t.mock.method(editor, "getFoldableRangeAtBufferRow");

      const result = await editor.analyzeSyntax(
        require.resolve("../helpers/source-analysis"),
        "inspectBlocks",
        {
          rows: Array.from({ length: 200 }, (_, row) => row),
          tabLength: editor.getTabLength(),
        },
      );
      assert.deepEqual(result.foldQueries, []);
      assert.equal(foldQueries.mock.callCount(), 0);
    });

    it("still returns the fold's contents for a row that is foldable", async (t) => {
      await open("def f():\n    a = 1\n    b = 2\nc = 3\n");
      const foldQueries = t.mock.method(editor, "getFoldableRangeAtBufferRow");
      const block = await findCodeBlockAtRow(editor, 0);
      assert.equal(block.code, "def f():\n    a = 1\n    b = 2");
      assert.equal(block.row, 2);
      if (editor.getBuffer().getLanguageMode().asynchronousSyntax)
        assert.equal(foldQueries.mock.callCount(), 0);
      else
        assert.deepEqual(
          foldQueries.mock.calls.map((call) => call.arguments),
          [[0]],
        );
      const result = await editor.analyzeSyntax(
        require.resolve("../helpers/source-analysis"),
        "inspectBlocks",
        {
          rows: [0],
          tabLength: editor.getTabLength(),
        },
      );
      assert.deepEqual(result.foldQueries, [0]);
    });
  });
});
