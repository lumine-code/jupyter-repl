const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("source context ownership", () => {
  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
  });

  it("observes a reentrant active session change during its initial callback", () => {
    const { Emitter } = require("lumine");
    const Provider = require("../../lib/plugin-api/jupyter-provider");
    const emitter = new Emitter();
    const store = { kernel: null };
    const internal = { id: "observed-session" };
    const session = require("../helpers/session").wrapSession(internal);
    const provider = new Provider(emitter, { getStore: () => store });
    const observed = [];
    const subscription = provider.observeActiveKernel((value) => {
      observed.push(value);
      if (observed.length === 1) {
        store.kernel = internal;
        emitter.emit("did-change-kernel", internal);
      }
    });
    assert.deepEqual(observed, [null, session]);
    subscription.dispose();
    emitter.dispose();
  });
  it("does not read an editor through a retired cached context method", async () => {
    const { createContextService } = require("../../lib/context-service");
    const editor = await lumine.workspace.open();
    let current = true;
    const context = createContextService({
      isCurrent: () => current,
      getCellsService: () => ({
        getCurrentCell: () => [
          [0, 0],
          [0, 1],
        ],
      }),
      getAdapterServices: () => [],
    });
    try {
      editor.setText("name");
      const expression = context.getExpressionAtCursor;
      const range = context.getCellRange;
      current = false;
      assert.equal(expression(editor), "");
      assert.equal(range(editor), null);
      assert.equal(context.getFocusedEditor({ target: editor.element }), null);
    } finally {
      editor.destroy();
    }
  });

  it("exposes public registry methods without store or emitter accessors", async () => {
    const pkg = await lumine.packages.activatePackage(
      require("node:path").resolve(__dirname, "../.."),
    );
    const kernels = pkg.mainModule.provideJupyterKernel();
    assert.equal(typeof kernels.getKernelForEditor, "function");
    assert.equal(kernels._getStore, undefined);
    assert.equal(kernels._emitter, undefined);
    assert.ok(!Object.keys(kernels).includes("_getAdapterServices"));
  });

  it("refuses initially None expression and cell requests before reading source", async (t) => {
    const { createContextService } = require("../../lib/context-service");
    const { getExpressionInfoAtCursor } = require("../../lib/source-analysis/expressions");
    const editor = await lumine.workspace.open();
    const cells = t.mock.fn(() => {
      throw new Error("None must not resolve cells");
    });
    const context = createContextService({
      getCellsService: () => ({ getCurrentCell: cells }),
      getAdapterServices: () => [],
    });
    try {
      editor.setText("alpha.beta");
      lumine.grammars.assignGrammar(editor, lumine.grammars.nullGrammar);
      const text = t.mock.method(editor, "getText", () => {
        throw new Error("None must not read source");
      });
      const selected = t.mock.method(editor, "getTextInBufferRange", () => {
        throw new Error("None must not read selections");
      });
      const row = t.mock.method(editor, "lineTextForBufferRow", () => {
        throw new Error("None must not read rows");
      });

      assert.equal(context.getExpressionAtCursor(editor), "");
      assert.equal(context.getCellRange(editor), null);
      assert.deepEqual(getExpressionInfoAtCursor(editor), { expression: "", cursorPosition: 0 });
      assert.equal(context.getFocusedEditor({ target: editor.element }), editor);
      assert.equal(text.mock.callCount(), 0);
      assert.equal(selected.mock.callCount(), 0);
      assert.equal(row.mock.callCount(), 0);
      assert.equal(cells.mock.callCount(), 0);
      assert.equal(editor.getBuffer().getText(), "alpha.beta");
    } finally {
      editor.destroy();
    }
  });

  it("resumes cached context methods with current source after real to None to the same grammar", async (t) => {
    const { createContextService } = require("../../lib/context-service");
    const editor = await lumine.workspace.open();
    const grammar = lumine.grammars.grammarForScopeName("text.plain");
    const cells = t.mock.fn(
      (
        (value) => () =>
          value
      )([
        [0, 0],
        [0, 10],
      ]),
    );
    const context = createContextService({
      getCellsService: () => ({ getCurrentCell: cells }),
      getAdapterServices: () => [],
    });
    const expression = context.getExpressionAtCursor;
    const range = context.getCellRange;
    try {
      lumine.grammars.assignGrammar(editor, grammar);
      editor.setText("alpha.beta");
      editor.setCursorBufferPosition([0, 5]);
      assert.equal(expression(editor), "alpha.beta");
      assert.deepEqual(range(editor), [
        [0, 0],
        [0, 10],
      ]);

      lumine.grammars.assignGrammar(editor, lumine.grammars.nullGrammar);
      editor.setText("gamma.delta");
      const readSelection = editor.getTextInBufferRange;
      const readRow = editor.lineTextForBufferRow;
      const selected = t.mock.method(editor, "getTextInBufferRange", () => {
        throw new Error("None must not read selections");
      });
      const row = t.mock.method(editor, "lineTextForBufferRow", () => {
        throw new Error("None must not read rows");
      });
      cells.mock.resetCalls();
      assert.equal(expression(editor), "");
      assert.equal(range(editor), null);
      assert.equal(selected.mock.callCount(), 0);
      assert.equal(row.mock.callCount(), 0);
      assert.equal(cells.mock.callCount(), 0);

      selected.mock.mockImplementation(readSelection);
      row.mock.mockImplementation(readRow);
      lumine.grammars.assignGrammar(editor, grammar);
      editor.setCursorBufferPosition([0, 5]);
      assert.equal(editor.getGrammar(), grammar);
      assert.equal(expression(editor), "gamma.delta");
      assert.deepEqual(range(editor), [
        [0, 0],
        [0, 10],
      ]);
      assert.equal(selected.mock.callCount(), 1);
      assert.equal(row.mock.callCount(), 1);
      assert.equal(cells.mock.callCount(), 1);
      assert.equal(editor.getText(), "gamma.delta");
    } finally {
      editor.destroy();
    }
  });
});
