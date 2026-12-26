const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("source analysis keeps the execution's kernel context", () => {
  let editor, source, resolveKernel;
  const compound = "if ready:\n    run()\nelse:\n    wait()";

  beforeEach(async (t) => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    source = require("../../lib/run-source");
    resolveKernel = t.mock.method(
      require("../../lib/execution-context"),
      "kernelForEditor",
      (
        (value) => () =>
          value
      )({
        language: "python",
      }),
    );
    editor = await lumine.workspace.open();
    editor.setText(compound + "\noutside()");
    editor.setCursorBufferPosition([0, 0]);
    t.mock.method(
      editor,
      "getGrammar",
      (
        (value) => () =>
          value
      )({ scopeName: "source.python", name: "Python" }),
    );
    t.mock.method(editor, "getSyntaxNodeAtBufferPosition", () => null);
    t.mock.method(editor, "isFoldableAtBufferRow", () => false);
  });

  afterEach(() => editor.destroy());

  it("drops delayed cell descriptors before reading a closed editor", async (t) => {
    const gate = Promise.withResolvers();
    const range = editor.getBuffer().getRange();
    const cells = {
      getCellDescriptors: () => gate.promise,
      getExecutionBlocks: t.mock.fn(),
      getCell: t.mock.fn(),
    };
    const pending = source.inlineBlocks(editor, 0, editor.getLastBufferRow(), () => cells);
    editor.destroy();
    gate.resolve([{ range, cellType: "code" }]);
    assert.deepEqual(await pending, []);
    assert.equal(cells.getCell.mock.callCount(), 0);
    assert.equal(cells.getExecutionBlocks.mock.callCount(), 0);
  });

  function pendingCells() {
    let resume;
    let entered;
    const started = new Promise((resolve) => (entered = resolve));
    const cells = {
      getCellDescriptors: () =>
        new Promise((resolve) => {
          resume = () => resolve([{ range: editor.getBuffer().getRange(), cellType: "code" }]);
          entered();
        }),
      getExecutionBlocks: async (_editor, range) => [
        {
          code: editor.getTextInBufferRange(range),
          row: range.end.row - (range.end.column === 0 ? 1 : 0),
          cellType: "code",
        },
      ],
      getCell: () => editor.getBuffer().getRange(),
    };
    return { cells, started, resume: () => resume() };
  }

  it("captures the selection's kernel before waiting for cell descriptors", async () => {
    const pending = pendingCells();
    const run = source.selectionBlocks(editor, () => pending.cells);
    assert.deepEqual(
      resolveKernel.mock.calls.map((call) => call.arguments),
      [[editor]],
    );
    await pending.started;
    resolveKernel.mock.mockImplementation(
      (
        (value) => () =>
          value
      )({ language: "javascript" }),
    );
    pending.resume();

    const blocks = await run;

    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].code.trimEnd(), compound);
    assert.equal(blocks[0].row, 3);
    assert.equal(resolveKernel.mock.callCount(), 1);
  });

  it("uses one captured kernel across an inline scan after cell synchronization", async () => {
    const pending = pendingCells();
    const run = source.inlineBlocks(editor, 0, editor.getLastBufferRow(), () => pending.cells);
    assert.deepEqual(
      resolveKernel.mock.calls.map((call) => call.arguments),
      [[editor]],
    );
    await pending.started;
    resolveKernel.mock.mockImplementation(
      (
        (value) => () =>
          value
      )({ language: "javascript" }),
    );
    pending.resume();

    const blocks = await run;

    assert.deepEqual(
      blocks.map((block) => block.code.trimEnd()),
      [compound, "outside()"],
    );
    assert.equal(resolveKernel.mock.callCount(), 1);
  });

  it("passes an explicitly absent kernel through to block detection", async () => {
    resolveKernel.mock.mockImplementation(() => {
      throw new Error("the request has no kernel");
    });

    const blocks = await source.inlineBlocks(editor, 0, editor.getLastBufferRow(), () => null, {
      kernel: null,
    });

    assert.deepEqual(
      blocks.map((block) => block.code),
      ["if ready:", "    run()", "else:", "    wait()", "outside()"],
    );
    assert.equal(resolveKernel.mock.callCount(), 0);
  });
});
