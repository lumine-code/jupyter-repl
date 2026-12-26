const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { kernelForEditor, captureEditorContext } = require("../../lib/execution-context");

describe("editor kernel resolution", () => {
  it("resolves the captured embedded language after the cursor enters another language", () => {
    const python = { name: "Python" };
    const javascript = { name: "JavaScript" };
    const original = {};
    const other = {};
    const editor = { getPath: () => "mixed.md" };
    const store = {
      editor,
      activePaneItem: editor,
      grammar: javascript,
      kernel: other,
      getEmbeddedGrammar: () => javascript,
      kernelMapping: new Map([
        [
          "mixed.md",
          new Map([
            ["Python", original],
            ["JavaScript", other],
          ]),
        ],
      ]),
    };
    assert.equal(kernelForEditor(editor, store, python), original);
    assert.equal(kernelForEditor(editor, store), other);
  });

  it("invalidates the source if its editor starts returning a different buffer", async () => {
    const grammar = { name: "Python", scopeName: "source.python" };
    const mode = {};
    let buffer = { getLanguageMode: () => mode };
    const editor = {
      getBuffer: () => buffer,
      getGrammar: () => grammar,
      getPath: () => "source.py",
    };
    const store = { editor, grammar, kernel: {}, markersMapping: new Map() };
    const context = await captureEditorContext(store, editor, { grammar });
    assert.equal(context.isCurrent(), true);
    buffer = { getLanguageMode: () => mode };
    assert.equal(context.isCurrent(), false);
  });

  it("binds a kernel-less editor to the first path acquired while preparing", async () => {
    const grammar = { name: "Python", scopeName: "source.python" };
    let path = null;
    const editor = { id: 1, getGrammar: () => grammar, getPath: () => path };
    const store = { editor, grammar, kernel: null, markersMapping: new Map() };
    const context = await captureEditorContext(store, editor, { grammar });
    path = "first.py";
    assert.equal(context.isCurrent(), true);
    path = "other.py";
    assert.equal(context.isCurrent(), false);
  });

  it("retires selection analysis after a round-trip rename or a restart of the same kernel", async (t) => {
    const editor = lumine.workspace.buildTextEditor();
    const buffer = editor.getBuffer();
    const session = { generation: 1 };
    const kernel = { getPluginWrapper: () => session };
    const grammar = { scopeName: "source.python", name: "Python" };
    t.mock.method(editor, "getGrammar", () => grammar);
    const store = { editor, grammar, kernel, markersMapping: new Map() };
    const capture = () => captureEditorContext(store, editor, { grammar, trackSelections: true });
    try {
      const source = await capture();
      assert.equal(source.isCurrent(), true);
      buffer.setPath(require("node:path").join(lumine.getConfigDirPath(), "moved.py"));
      buffer.setPath(null);
      assert.equal(source.isCurrent(), false);
      const prepared = await capture();
      assert.equal(prepared.isCurrent(), true);
      session.generation++;
      assert.equal(prepared.isCurrent(), false);
    } finally {
      editor.destroy();
    }
  });
});

describe("worker execution grammar", () => {
  let editor, previous, store, python;
  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;

    previous = lumine.grammars.syntaxExecution;
    lumine.grammars.syntaxExecution = "worker";
    for (const name of ["language-gfm", "language-python"])
      await lumine.packages.activatePackage(name);
    editor = lumine.workspace.buildTextEditor();
    editor.setText("introduction\n".repeat(400) + "```python\nprint(1)\n```\n");
    const markdown = lumine.grammars.grammarForScopeName("source.gfm");
    python = lumine.grammars.grammarForScopeName("source.python");
    lumine.grammars.assignGrammar(editor.getBuffer(), markdown);
    editor.setCursorBufferPosition([401, 3]);
    await editor.whenGrammarSettled();
    store = {
      editor: null,
      globalMode: false,
      getEmbeddedGrammar: () => markdown,
      markersMapping: new Map(),
      kernelMapping: new Map(),
    };
  });
  afterEach(() => {
    editor?.destroy();
    lumine.grammars.syntaxExecution = previous;
  });

  it("selects the embedded kernel before offscreen paint is available", async (t) => {
    const kernel = {};
    const presentationGrammar = t.mock.method(store, "getEmbeddedGrammar");
    store.kernelMapping.set(`Unsaved Editor ${editor.id}`, new Map([[python.name, kernel]]));
    const context = await captureEditorContext(store, editor);
    assert.equal(presentationGrammar.mock.callCount(), 0);
    assert.equal(context.grammar, python);
    assert.equal(context.kernel, kernel);
    assert.equal(context.isCurrent(), true);
    editor.getBuffer().insert([401, 0], "# ");
    assert.equal(context.isCurrent(), false);
  });

  it("cancels kernel selection when the cursor moves during syntax preparation", async (t) => {
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const original = editor.getScopeDescriptorsForBufferPositions.bind(editor);
    t.mock.method(editor, "getScopeDescriptorsForBufferPositions", async (...args) => {
      const value = await original(...args);
      await gate;
      return value;
    });
    const pending = captureEditorContext(store, editor);
    editor.setCursorBufferPosition([0, 0]);
    release();
    assert.equal(await pending, null);
  });

  it("discards Python scopes after the same selection reverses into Markdown", async (t) => {
    editor.setSelectedBufferRange(
      [
        [0, 0],
        [401, 3],
      ],
      { reversed: false, autoscroll: false },
    );
    const range = editor.getSelectedBufferRange();
    const held = Promise.withResolvers();
    const lookup = t.mock.method(
      editor,
      "getScopeDescriptorsForBufferPositions",
      (
        (value) => () =>
          value
      )(held.promise),
    );
    const pending = captureEditorContext(store, editor);
    assert.deepEqual(lookup.mock.calls.at(0).arguments[0][0].toArray(), [401, 3]);
    editor.getLastSelection().setBufferRange(range, { reversed: true, autoscroll: false });
    assert.equal(editor.getSelectedBufferRange().isEqual(range), true);
    assert.deepEqual(editor.getCursorBufferPosition().toArray(), [0, 0]);
    held.resolve([{ getScopesArray: () => ["source.gfm", "source.python"] }]);
    assert.equal(await pending, null);
  });
});
