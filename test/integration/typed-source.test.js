const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { Range } = require("lumine");

describe("typed source preparation", () => {
  let editor;
  let cells;
  let registration;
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
    registration?.dispose();
    editor.destroy();
    await lumine.packages.deactivatePackage("jupyter-cells");
  });

  it("classifies a non-code cell before Python bracket and indentation heuristics", async () => {
    editor.setText("# %% [markdown]\n# Heading\n    [not Python]\n# %% [raw]\nprint('raw')\n");
    editor.setCursorBufferPosition([2, 4]);
    const blocks = await source.selectionBlocks(editor, () => cells);
    assert.deepEqual(
      blocks.map((block) => block.cellType),
      ["markdown"],
    );
    assert.equal(blocks[0].code, "# Heading\n    [not Python]");
  });

  it("splits a selection across code, Markdown and raw without changing literal source", async () => {
    editor.setText("# %%\nvalue = 1\n# %% [markdown]\n# Heading\n# %% [raw]\n# payload\n");
    editor.setSelectedBufferRange([
      [1, 0],
      [5, 9],
    ]);
    const blocks = await source.selectionBlocks(editor, () => cells);
    assert.deepEqual(
      blocks.map((block) => block.cellType),
      ["code", "markdown", "raw"],
    );
    assert.deepEqual(
      blocks.map((block) => block.code),
      ["value = 1", "# Heading", "# payload"],
    );
  });

  it("preserves full magic arguments for selected body and runs the full magic without a selection", async () => {
    editor.setText("# %%\n%%bash -e\nprintf 'one'\nprintf 'two'\n# %%\nvalue = 1\n");
    editor.setSelectedBufferRange([
      [3, 0],
      [3, 12],
    ]);
    let blocks = await source.selectionBlocks(editor, () => cells);
    assert.equal(blocks[0].code, "%%bash -e\nprintf 'two'");
    editor.setCursorBufferPosition([2, 5]);
    blocks = await source.selectionBlocks(editor, () => cells);
    assert.equal(blocks[0].code, "%%bash -e\nprintf 'one'\nprintf 'two'");
  });

  it("retains ordinary line and multiline statement detection inside code cells", async () => {
    editor.setText("# %%\nvalues = [\n    1,\n    2,\n]\nlater = 3\n# %% [raw]\nnot code\n");
    editor.setCursorBufferPosition([1, 2]);
    const blocks = await source.selectionBlocks(editor, () => cells);
    assert.deepEqual(
      blocks.map((block) => block.cellType),
      ["code"],
    );
    assert.equal(blocks[0].code, "values = [\n    1,\n    2,\n]");
    const all = await source.inlineBlocks(editor, 0, editor.getLastBufferRow(), () => cells);
    assert.deepEqual(
      all.map((block) => block.cellType),
      ["code", "code", "raw"],
    );
    assert.equal(all[1].code, "later = 3");
  });

  it("prepares a notebook fragment through the original body grammar", async () => {
    editor.destroy();
    editor = lumine.workspace.buildTextEditor();
    registration = lumine.textEditors.add(editor, { role: "fragment" });
    editor.setText("\n%%bash -e\nprintf 'one'\nprintf 'two'\n");
    editor.setSelectedBufferRange(new Range([3, 0], [3, 12]));
    const block = require("../../lib/cell-magic").selectionBlock(editor, editor.getLastSelection());
    assert.equal(block.code, "%%bash -e\nprintf 'two'");
    assert.equal(
      (await cells.getExecutionBlocks(editor, editor.getSelectedBufferRange()))[0].code,
      block.code,
    );
  });

  it("preserves an EOF-only magic header when part of a notebook header is selected", async () => {
    await lumine.packages.activatePackage("language-python");
    editor.destroy();
    editor = lumine.workspace.buildTextEditor();
    registration = lumine.textEditors.add(editor, { role: "fragment" });
    lumine.grammars.assignLanguageMode(editor.getBuffer(), "source.python");
    for (const fixture of [
      { source: "%%time -n 3", row: 0, header: "%%time -n 3" },
      { source: "\n%%! --flag", row: 1, header: "%%! --flag" },
    ]) {
      editor.setText(fixture.source);
      editor.setSelectedBufferRange(new Range([fixture.row, 2], [fixture.row, 3]));
      const block = require("../../lib/cell-magic").selectionBlock(
        editor,
        editor.getLastSelection(),
      );
      assert.equal(block.code, fixture.header);
      assert.equal(block.row, fixture.row);
      assert.equal(
        (await cells.getExecutionBlocks(editor, editor.getSelectedBufferRange()))[0].code,
        block.code,
      );
    }
  });

  it("requires a published cells service for mixed IPython execution", async () => {
    const repl = await lumine.packages.activatePackage(path.resolve(__dirname, "../.."));
    const readCells = repl.mainModule.getJupyterCellsService;
    try {
      editor.setText("# %% [raw]\nprint('raw')\n");
      editor.setSelectedBufferRange([
        [1, 0],
        [1, 12],
      ]);
      assert.notEqual(readCells(), null);

      await lumine.packages.deactivatePackage("jupyter-cells");
      assert.equal(readCells(), null);
      assert.deepEqual(await source.selectionBlocks(editor, readCells), []);
      assert.ok(
        lumine.notifications.getNotifications().at(-1).getMessage().includes("jupyter-cells"),
      );

      await lumine.packages.activatePackage("jupyter-cells");
      const blocks = await source.selectionBlocks(editor, readCells);
      assert.deepEqual(
        blocks.map((block) => block.cellType),
        ["raw"],
      );
    } finally {
      await lumine.packages.deactivatePackage(repl.name);
    }
  });

  it("keeps cell magic execution available in ordinary Python without jupyter-cells", async () => {
    await lumine.packages.activatePackage("language-python");
    lumine.grammars.assignLanguageMode(editor.getBuffer(), "source.python");
    editor.setText("%%time\nvalue = 1\nlater = 2\n");
    const blocks = await source.inlineBlocks(editor, 0, editor.getLastBufferRow(), () => null);
    assert.deepEqual(
      blocks.map((block) => block.cellType),
      ["code"],
    );
    assert.equal(blocks[0].code, "%%time\nvalue = 1\nlater = 2\n");
    const below = await source.inlineBlocks(editor, 2, editor.getLastBufferRow(), () => null);
    assert.equal(below[0].code, "%%time\nlater = 2\n");
  });

  it("keeps an EOF-only magic intact in the inline fallback without a cells service", async () => {
    await lumine.packages.activatePackage("language-python");
    lumine.grammars.assignLanguageMode(editor.getBuffer(), "source.python");
    editor.setText("%%time -n 3");

    const blocks = await source.inlineBlocks(editor, 0, 0, () => null);

    assert.deepEqual(blocks, [{ code: "%%time -n 3", row: 0, cellType: "code" }]);
  });

  it("does not reinterpret empty cell bodies as the next executable cell", async () => {
    editor.setText(
      "# %% [markdown]\n# %% [raw]\n# %% Empty Code\n# %% Code\ndangerous()\n# %% [raw]\n# %% Magic\n%%bash -e\nprintf 'once'\n",
    );
    for (const row of [0, 1, 2, 5]) {
      editor.setCursorBufferPosition([row, 0]);
      assert.deepEqual(await source.selectionBlocks(editor, () => cells), []);
    }
    const blocks = await source.inlineBlocks(editor, 0, editor.getLastBufferRow(), () => cells);
    assert.deepEqual(
      blocks.map((block) => block.cellType),
      ["code", "code"],
    );
    assert.deepEqual(
      blocks.map((block) => block.code),
      ["dangerous()", "%%bash -e\nprintf 'once'\n"],
    );
  });

  it("preserves later magic cells when earlier analysis retires the cells cache", async (t) => {
    editor.setText("# %% Code\nfirst()\n# %% Magic\n%%bash -e\nprintf 'once'\n");
    const getCell = cells.getCell.bind(cells);
    let available = true;
    t.mock.method(cells, "getCell", (...args) => (available ? getCell(...args) : null));
    const codeManager = require("../../lib/code-manager");
    const method = editor.getBuffer().getLanguageMode().asynchronousSyntax
      ? "findCodeBlocksInRange"
      : "findCodeBlockAtRow";
    const plan = codeManager[method].bind(codeManager);
    t.mock.method(codeManager, method, (...args) => {
      available = false;
      return plan(...args);
    });

    const blocks = await source.inlineBlocks(editor, 0, editor.getLastBufferRow(), () => cells);

    assert.equal(available, false);
    assert.deepEqual(
      blocks.map((block) => block.code),
      ["first()", "%%bash -e\nprintf 'once'\n"],
    );
  });

  it("cancels selected execution when text moves while preparation awaits parsing", async () => {
    editor.setText("# %% Code\nextra()\nharmless()\n# %% Next\ndangerous()\n");
    editor.setSelectedBufferRange([
      [2, 0],
      [3, 0],
    ]);
    let resume;
    let entered;
    const started = new Promise((resolve) => {
      entered = resolve;
    });
    const service = {
      getCellDescriptors: async () => [],
      getExecutionBlocks: () =>
        new Promise((resolve) => {
          resume = resolve;
          entered();
        }),
    };
    const pending = source.selectionBlocks(editor, () => service);
    await started;
    editor.setTextInBufferRange(
      [
        [0, 0],
        [2, 0],
      ],
      "",
    );
    resume([{ code: "dangerous()", row: 2, cellType: "code" }]);
    assert.deepEqual(await pending, []);
    assert.ok(
      lumine.notifications.getNotifications().at(-1).getMessage().includes("Source changed"),
    );
  });
});
