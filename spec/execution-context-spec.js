const { kernelForEditor, captureEditorContext } = require("../lib/execution-context");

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
    expect(kernelForEditor(editor, store, python)).toBe(original);
    expect(kernelForEditor(editor, store)).toBe(other);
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
    expect(context.isCurrent()).toBeTrue();
    buffer = { getLanguageMode: () => mode };
    expect(context.isCurrent()).toBeFalse();
  });

  it("binds a kernel-less editor to the first path acquired while preparing", async () => {
    const grammar = { name: "Python", scopeName: "source.python" };
    let path = null;
    const editor = { id: 1, getGrammar: () => grammar, getPath: () => path };
    const store = { editor, grammar, kernel: null, markersMapping: new Map() };
    const context = await captureEditorContext(store, editor, { grammar });
    path = "first.py";
    expect(context.isCurrent()).toBeTrue();
    path = "other.py";
    expect(context.isCurrent()).toBeFalse();
  });

  it("retires selection analysis after a round-trip rename or a restart of the same kernel", async () => {
    const editor = lumine.workspace.buildTextEditor();
    const buffer = editor.getBuffer();
    const session = { generation: 1 };
    const kernel = { getPluginWrapper: () => session };
    const grammar = { scopeName: "source.python", name: "Python" };
    spyOn(editor, "getGrammar").and.returnValue(grammar);
    const store = { editor, grammar, kernel, markersMapping: new Map() };
    const capture = () => captureEditorContext(store, editor, { grammar, trackSelections: true });
    try {
      const source = await capture();
      expect(source.isCurrent()).toBeTrue();
      buffer.setPath(require("node:path").join(lumine.getConfigDirPath(), "moved.py"));
      buffer.setPath(null);
      expect(source.isCurrent()).toBeFalse();
      const prepared = await capture();
      expect(prepared.isCurrent()).toBeTrue();
      session.generation++;
      expect(prepared.isCurrent()).toBeFalse();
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
    jasmine.useRealClock();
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

  it("selects the embedded kernel before offscreen paint is available", async () => {
    const kernel = {};
    const presentationGrammar = spyOn(store, "getEmbeddedGrammar").and.callThrough();
    store.kernelMapping.set(`Unsaved Editor ${editor.id}`, new Map([[python.name, kernel]]));
    const context = await captureEditorContext(store, editor);
    expect(presentationGrammar).not.toHaveBeenCalled();
    expect(context.grammar).toBe(python);
    expect(context.kernel).toBe(kernel);
    expect(context.isCurrent()).toBeTrue();
    editor.getBuffer().insert([401, 0], "# ");
    expect(context.isCurrent()).toBeFalse();
  });

  it("cancels kernel selection when the cursor moves during syntax preparation", async () => {
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const original = editor.getScopeDescriptorsForBufferPositions.bind(editor);
    spyOn(editor, "getScopeDescriptorsForBufferPositions").and.callFake(async (...args) => {
      const value = await original(...args);
      await gate;
      return value;
    });
    const pending = captureEditorContext(store, editor);
    editor.setCursorBufferPosition([0, 0]);
    release();
    expect(await pending).toBeNull();
  });

  it("discards Python scopes after the same selection reverses into Markdown", async () => {
    editor.setSelectedBufferRange(
      [
        [0, 0],
        [401, 3],
      ],
      { reversed: false, autoscroll: false },
    );
    const range = editor.getSelectedBufferRange();
    const held = Promise.withResolvers();
    const lookup = spyOn(editor, "getScopeDescriptorsForBufferPositions").and.returnValue(
      held.promise,
    );
    const pending = captureEditorContext(store, editor);
    expect(lookup.calls.first().args[0][0].toArray()).toEqual([401, 3]);
    editor.getLastSelection().setBufferRange(range, { reversed: true, autoscroll: false });
    expect(editor.getSelectedBufferRange().isEqual(range)).toBeTrue();
    expect(editor.getCursorBufferPosition().toArray()).toEqual([0, 0]);
    held.resolve([{ getScopesArray: () => ["source.gfm", "source.python"] }]);
    expect(await pending).toBeNull();
  });
});
