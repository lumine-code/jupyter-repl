const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

describe("stepping through IPython cells", () => {
  let editor;
  let cells;
  let source;

  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    await lumine.packages.activatePackage(path.resolve(__dirname, "../../../language-ipython"));
    const provider = await lumine.packages.activatePackage(
      path.resolve(__dirname, "../../../jupyter-cells"),
    );
    cells = provider.mainModule.provideJupyterCells();
    source = require("../../lib/execution/run-source");
    editor = await lumine.workspace.open();
    lumine.grammars.assignLanguageMode(editor.getBuffer(), "source.python.ipy");
    await editor.getBuffer().getLanguageMode().ready;
  });

  afterEach(async () => {
    editor.destroy();
    await lumine.packages.deactivatePackage("jupyter-cells");
  });

  it("keeps an unindexed magic body out of the host kernel", async () => {
    await lumine.packages.activatePackage("language-python");
    lumine.grammars.assignLanguageMode(editor.getBuffer(), "source.python");
    editor.setText("%%bash\necho first\necho second");
    editor.setCursorBufferPosition([0, 0]);
    assert.equal(
      await source.nextBlock(editor, () => null, { kernel: { language: "python" } }),
      null,
    );
  });

  it("steps across cell markers while respecting literal cells, magic bodies and empty cells", async () => {
    editor.setText(
      "first()\n# %% [markdown]\n# Title\ntext\n# %% [raw]\npayload\n# %%\n%%bash\necho hello\n# %%\n# %%\nlast()",
    );
    const next = async (row) => {
      editor.setCursorBufferPosition([row, 0]);
      return source.nextBlock(editor, () => cells, { kernel: { language: "python" } });
    };
    assert.equal((await next(0)).blocks[0].cellType, "markdown");
    assert.equal((await next(2)).blocks[0].cellType, "raw");
    assert.equal((await next(5)).blocks[0].code, "%%bash\necho hello");
    assert.deepEqual(await next(7), { row: 9, blocks: [] });
    assert.equal((await next(9)).blocks[0].code, "last()");
    assert.equal(await next(11), null);
  });
});
