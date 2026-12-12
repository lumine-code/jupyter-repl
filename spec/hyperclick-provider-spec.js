const { wrapSession } = require("./helpers/session");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs/promises");
const { Range, Emitter } = require("lumine");

describe("kernel source navigation through hyperclick", () => {
  let editor, target, provider, store, kernel, session, query, context;
  const range = () => new Range([0, 0], [0, 5]);
  const filename = path.join(__dirname, "runtime-target.py");
  const source = () => ({ filename, line: 2, source: "def target():\n    return 1\n" });

  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    jasmine.attachToDOM(lumine.views.getView(lumine.workspace));
    const language = await lumine.packages.activatePackage("language-python");
    await language.resourceLoadPromise;
    editor = await lumine.workspace.open();
    editor.setGrammar(lumine.grammars.grammarForScopeName("source.python"));
    editor.setText("alias");
    target = lumine.workspace.buildTextEditor();
    target.setText("# module\ndef target():\n    return 1\n");
    kernel = {
      language: "python",
      grammar: editor.getGrammar(),
      executionState: "idle",
      destroyed: false,
      transport: { lifecycle: "ready", _connectionGeneration: 1, _destroyed: false },
    };
    kernel.emitter = new Emitter();
    kernel.transport.events = new Emitter();
    kernel.transport.onDidResetComms = (callback) => kernel.transport.events.on("reset", callback);
    session = wrapSession(kernel);
    store = {
      globalMode: false,
      getEmbeddedGrammar: (requestedEditor) => requestedEditor.getGrammar(),
      runningKernels: [kernel],
      kernelMapping: new Map([[`Unsaved Editor ${editor.id}`, kernel]]),
    };
    context = { getAdapterServices: () => [], getIPythonSourceSelection: () => null };
    const registry = new (require("../lib/plugin-api/jupyter-provider"))(new Emitter(), {
      getStore: () => store,
      getAdapterServices: () => context.getAdapterServices(),
    });
    context.getKernelForEditor = (requestedEditor) => registry.getKernelForEditor(requestedEditor);
    // Resolve this Package generation after bootstrap/lifecycle specs.
    query = spyOn(require("../lib/runtime-source"), "queryRuntimeSource").and.resolveTo(source());
    spyOn(fs, "stat").and.resolveTo({ isFile: () => true });
    spyOn(lumine.workspace, "open").and.resolveTo(target);
    provider = require("../lib/services/provided/hyperclick").createHyperclickProvider(context);
  });
  afterEach(() => {
    provider.dispose();
    kernel.emitter.emit("did-destroy");
    kernel.emitter.dispose();
    kernel.transport.events.dispose();
    editor.destroy();
    target.destroy();
  });

  it("uses the pointed editor's existing kernel and opens a freshly resolved source", async () => {
    store.kernel = { language: "python", executionState: "idle" };
    const lookup = spyOn(lumine.workspace, "getTextEditorsForPath").and.callThrough();
    const suggestion = await provider.getSuggestionForWord(editor, "alias", range());
    expect(lookup).toHaveBeenCalledWith(filename, { exact: true });
    expect(query.calls.argsFor(0)[0]).toBe(session);
    expect(suggestion.range).toEqual(range());
    const latest = { ...source(), filename: path.join(__dirname, "rebound-target.py") };
    query.and.resolveTo(latest);
    await suggestion.callback();
    expect(query.calls.count()).toBe(2);
    const [opened, options] = lumine.workspace.open.calls.mostRecent().args;
    expect(opened).toBe(latest.filename);
    expect(options.pane).toBe(lumine.workspace.paneForItem(editor));
    expect(options.searchAllPanes).toBe("window");
    expect(typeof options.activation.isCurrent).toBe("function");
    expect(target.getCursorBufferPosition()).toEqual(
      jasmine.objectContaining({ row: 1, column: 0 }),
    );
  });

  it("uses the source already open in the invoking window rather than its main-window copy", async () => {
    const workspace = lumine.workspace;
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "repl-hyperclick-"));
    const file = path.join(directory, "definition.py");
    const sourceFile = { ...source(), filename: file };
    let mainTarget, localTarget;
    try {
      await fs.writeFile(file, "# module\ndef target():\n    return 1\n");
      fs.stat.and.callThrough();
      workspace.open.and.callThrough();
      const auxiliary = await workspace.openEditorWindow({ show: false });
      const anchor = auxiliary.getEditorContainer().getActivePane();
      await workspace.movePaneItem(editor, { targetPane: anchor });
      const sibling = anchor.splitRight({ activate: false });
      const mainPane = workspace.getMainWindow().getEditorContainer().getActivePane();
      mainTarget = await workspace.open(file, { pane: mainPane });
      localTarget = await workspace.open(file, { pane: sibling });
      expect(mainTarget).not.toBe(localTarget);
      mainTarget.setCursorBufferPosition([0, 0]);
      localTarget.setCursorBufferPosition([0, 0]);
      anchor.activate();
      query.and.resolveTo(sourceFile);
      const suggestion = await provider.getSuggestionForWord(editor, "alias", range());
      workspace.open.calls.reset();
      await suggestion.callback();

      expect(workspace.open.calls.count()).toBe(1);
      const call = workspace.open.calls.mostRecent();
      expect(call?.args[0]).toBe(file);
      expect(call?.args[1]?.pane).toBe(anchor);
      expect(call?.args[1]?.searchAllPanes).toBe("window");
      expect(await call?.returnValue).toBe(localTarget);
      expect(workspace.paneForItem(localTarget)).toBe(sibling);
      expect(localTarget.getCursorBufferPosition().toArray()).toEqual([1, 0]);
      expect(mainTarget.getCursorBufferPosition().toArray()).toEqual([0, 0]);
    } finally {
      localTarget?.destroy();
      mainTarget?.destroy();
      await workspace.discardEditorWindows();
      await lumine.fileWatchClient.settlePendingTeardown();
      await fs.rm(file, { force: true });
      await fs.rmdir(directory);
    }
  });

  it("preserves the current pane and preview when a definition lookup finishes late", async () => {
    const workspace = lumine.workspace;
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "repl-hyperclick-"));
    const file = path.join(directory, "definition.py");
    const sourceFile = { ...source(), filename: file };
    let existing;
    try {
      await fs.writeFile(file, "# module\ndef target():\n    return 1\n");
      fs.stat.and.callThrough();
      workspace.open.and.callThrough();
      const origin = workspace.paneForItem(editor);
      const destination = origin.splitRight({ activate: false });
      const selectedPane = destination.splitRight({ activate: false });
      existing = await workspace.open(file, { pane: destination });
      existing.setCursorBufferPosition([0, 0]);
      destination.setPendingItem(existing);
      origin.activate();
      const focus = spyOn(lumine.views.getView(existing), "focus").and.callThrough();
      query.and.resolveTo(sourceFile);
      const suggestion = await provider.getSuggestionForWord(editor, "alias", range());
      const started = Promise.withResolvers();
      const result = Promise.withResolvers();
      query.and.callFake(() => {
        started.resolve();
        return result.promise;
      });
      workspace.open.calls.reset();
      const following = suggestion.callback();
      try {
        await Promise.race([started.promise, following]);
        selectedPane.activate();
      } finally {
        result.resolve(sourceFile);
        await following;
      }

      expect(workspace.open.calls.count()).toBe(1);
      expect(await workspace.open.calls.mostRecent().returnValue).toBeUndefined();
      expect(workspace.getActivePane()).toBe(selectedPane);
      expect(workspace.paneForItem(existing)).toBe(destination);
      expect(destination.getPendingItem()).toBe(existing);
      expect(existing.getCursorBufferPosition().toArray()).toEqual([0, 0]);
      expect(focus).not.toHaveBeenCalled();
    } finally {
      existing?.destroy();
      await lumine.fileWatchClient.settlePendingTeardown();
      await fs.rm(file, { force: true });
      await fs.rmdir(directory);
    }
  });

  it("declines unbound and busy kernels without sending a request", async () => {
    store.kernelMapping.clear();
    expect(await provider.getSuggestionForWord(editor, "alias", range())).toBeUndefined();
    store.kernelMapping.set(`Unsaved Editor ${editor.id}`, kernel);
    kernel.executionState = "busy";
    expect(await provider.getSuggestionForWord(editor, "alias", range())).toBeUndefined();
    expect(query).not.toHaveBeenCalled();
  });

  it("keeps the language-matched global kernel without changing the active editor", async () => {
    store.globalMode = true;
    store.kernelMapping.clear();
    const unrelated = {
      language: "javascript",
      grammar: { name: "JavaScript", scopeName: "source.js" },
      executionState: "idle",
    };
    store.runningKernels = [unrelated, kernel];
    expect(await provider.getSuggestionForWord(editor, "alias", range())).toBeTruthy();
    expect(query.calls.argsFor(0)[0]).toBe(session);
  });

  it("reads dotted symbols at the mouse range and rejects calls and subscripts", async () => {
    const expressionAt = (editor, range) =>
      editor.analyzeSyntax(require.resolve("../lib/source-analysis/hyperclick"), "expression", {
        range,
      });
    editor.setText("mod . alias");
    const word = new Range([0, 6], [0, 11]);
    expect(await expressionAt(editor, word)).toBe("mod.alias");
    editor.setText("obj[0].alias");
    expect(await expressionAt(editor, new Range([0, 7], [0, 12]))).toBeNull();
    editor.setText("factory().alias");
    expect(await expressionAt(editor, new Range([0, 10], [0, 15]))).toBeNull();
  });

  it("leaves function-local references to lexical providers", async () => {
    editor.setText("def f(alias):\n    alias()");
    await editor.getBuffer().getLanguageMode().atGrammarSettlement();
    expect(
      await provider.getSuggestionForWord(editor, "alias", new Range([1, 4], [1, 9])),
    ).toBeUndefined();
    expect(query).not.toHaveBeenCalled();
  });

  it("does not mistake a multiline attribute for a same-named global", async () => {
    editor.setText("(obj.\n    alias)");
    expect(
      await provider.getSuggestionForWord(editor, "alias", new Range([1, 4], [1, 9])),
    ).toBeUndefined();
    expect(query).not.toHaveBeenCalled();
  });

  for (const [reason, invalidate] of [
    ["a source edit", () => editor.setText("other")],
    ["a kernel restart", () => kernel.transport.events.emit("reset", "Kernel restarted")],
  ]) {
    it(`stops waiting for syntax after ${reason} even if the worker has not answered`, async () => {
      const analysis = Promise.withResolvers();
      spyOn(editor, "analyzeSyntax").and.returnValue(analysis.promise);
      const pending = provider.getSuggestionForWord(editor, "alias", range());
      const { signal } = editor.analyzeSyntax.calls.first().args[3];
      expect(signal.aborted).toBeFalse();
      invalidate();
      expect(signal.aborted).toBeTrue();
      expect(await pending).toBeUndefined();
      analysis.reject(new Error("late syntax failure"));
      expect(query).not.toHaveBeenCalled();
    });
  }

  it("drops only the cancelled IPython waiter while a second lookup uses the same projection", async () => {
    const language = await lumine.packages.activatePackage("language-ipython");
    await language.resourceLoadPromise;
    editor.setGrammar(lumine.grammars.grammarForScopeName("source.python.ipy"));
    const projection = Promise.withResolvers();
    const project = jasmine.createSpy("project").and.returnValue(projection.promise);
    const selection = { service: { project } };
    provider.dispose();
    provider = require("../lib/services/provided/hyperclick").createHyperclickProvider({
      ...context,
      getIPythonSourceSelection: () => selection,
    });
    const controller = new AbortController();
    const first = provider.getSuggestionForWord(editor, "alias", range(), {
      signal: controller.signal,
    });
    await globalThis.conditionPromise(() => project.calls.count() === 1, "first projection");
    const second = provider.getSuggestionForWord(editor, "alias", range());
    await globalThis.conditionPromise(() => project.calls.count() === 2, "second projection");
    controller.abort();
    expect(await first).toBeUndefined();
    expect(project.calls.argsFor(0)[1].signal.aborted).toBeTrue();
    expect(project.calls.argsFor(1)[1].signal.aborted).toBeFalse();
    expect(query).not.toHaveBeenCalled();
    projection.resolve({ isCurrent: () => true, isPythonRange: () => true });
    expect(await second).toBeTruthy();
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("releases a pending file lookup when the pointer leaves the word", async () => {
    const stat = Promise.withResolvers();
    const controller = new AbortController();
    fs.stat.and.callFake((file) =>
      file === filename ? stat.promise : Promise.resolve({ isFile: () => true }),
    );
    const pending = provider.getSuggestionForWord(editor, "alias", range(), {
      signal: controller.signal,
    });
    await globalThis.conditionPromise(
      () => fs.stat.calls.allArgs().some(([file]) => file === filename),
      "source file lookup",
    );
    controller.abort();
    expect(await pending).toBeUndefined();
    stat.reject(new Error("late file failure"));
    expect(lumine.workspace.open).not.toHaveBeenCalled();
  });

  it("leaves non-Python regions in an IPython document to their own providers", async () => {
    const language = await lumine.packages.activatePackage("language-ipython");
    await language.resourceLoadPromise;
    editor.setGrammar(lumine.grammars.grammarForScopeName("source.python.ipy"));
    const selection = {
      service: { project: async () => ({ isCurrent: () => true, isPythonRange: () => false }) },
    };
    provider.dispose();
    provider = require("../lib/services/provided/hyperclick").createHyperclickProvider({
      ...context,
      getIPythonSourceSelection: () => selection,
    });
    expect(await provider.getSuggestionForWord(editor, "alias", range())).toBeUndefined();
    expect(query).not.toHaveBeenCalled();
  });

  it("discards a pending IPython answer even when its displaced projection provider returns", async () => {
    const language = await lumine.packages.activatePackage("language-ipython");
    await language.resourceLoadPromise;
    editor.setGrammar(lumine.grammars.grammarForScopeName("source.python.ipy"));
    const service = { project: async () => ({ isCurrent: () => true, isPythonRange: () => true }) };
    let selection = { service };
    provider.dispose();
    provider = require("../lib/services/provided/hyperclick").createHyperclickProvider({
      ...context,
      getIPythonSourceSelection: () => selection,
    });
    let finish, started;
    const queried = new Promise((resolve) => {
      started = resolve;
    });
    query.and.callFake(
      () =>
        new Promise((resolve) => {
          finish = resolve;
          started();
        }),
    );
    const pending = provider.getSuggestionForWord(editor, "alias", range());
    await queried;
    selection = { service };
    finish(source());
    expect(await pending).toBeUndefined();
    query.and.resolveTo(source());
    expect(await provider.getSuggestionForWord(editor, "alias", range())).toBeTruthy();
  });

  it("does not claim a symbol for which the kernel cannot provide source", async () => {
    query.and.resolveTo(null);
    expect(await provider.getSuggestionForWord(editor, "alias", range())).toBeUndefined();
    expect(lumine.workspace.open).not.toHaveBeenCalled();
  });

  it("follows a bounded source preview without treating its cut-off line as a mismatch", async () => {
    query.and.resolveTo({ ...source(), source: "def target():\n    ret", sourceTruncated: true });
    const suggestion = await provider.getSuggestionForWord(editor, "alias", range());
    await suggestion.callback();
    expect(target.getCursorBufferPosition().row).toBe(1);
  });

  it("discards a late answer after the editor is rebound", async () => {
    let finish, started;
    const queried = new Promise((resolve) => {
      started = resolve;
    });
    query.and.callFake(
      () =>
        new Promise((resolve) => {
          finish = resolve;
          started();
        }),
    );
    const pending = provider.getSuggestionForWord(editor, "alias", range());
    await queried;
    store.kernelMapping.set(`Unsaved Editor ${editor.id}`, {
      ...kernel,
      getPluginWrapper: () => ({ id: "rebound" }),
    });
    finish(source());
    expect(await pending).toBeUndefined();
  });

  it("refuses cached hover callbacks after editing, restarting or disposing", async () => {
    const edited = await provider.getSuggestionForWord(editor, "alias", range());
    editor.setText("other");
    await edited.callback();
    editor.setText("alias");
    const restarted = await provider.getSuggestionForWord(editor, "alias", range());
    kernel.transport.events.emit("reset", "Kernel restarted");
    await restarted.callback();
    const retired = await provider.getSuggestionForWord(editor, "alias", range());
    provider.dispose();
    await retired.callback();
    expect(lumine.workspace.open).not.toHaveBeenCalled();
  });

  it("aborts a pending probe when the provider is disposed", async () => {
    let finish, started;
    const queried = new Promise((resolve) => {
      started = resolve;
    });
    query.and.callFake(
      () =>
        new Promise((resolve) => {
          finish = resolve;
          started();
        }),
    );
    const pending = provider.getSuggestionForWord(editor, "alias", range());
    await queried;
    const signal = query.calls.argsFor(0)[2].signal;
    provider.dispose();
    expect(signal.aborted).toBe(true);
    expect(await pending).toBeUndefined();
    finish(source());
  });

  it("uses the notebook adapter's binding and guarded source link", async () => {
    store.kernelMapping.clear();
    // The notebook cell is an embedded editor, separate from the open pane editor.
    target.setGrammar(editor.getGrammar());
    target.setText("alias");
    const open = jasmine.createSpy("open runtime cell").and.resolveTo(true);
    const adapter = {
      getElement: () => item.element,
      resolveSourceFrame: jasmine.createSpy("resolve source").and.returnValue({ open }),
    };
    const item = {
      element: document.createElement("div"),
      isDestroyed: () => false,
    };
    item.element.appendChild(target.element);
    spyOn(lumine.workspace, "getPaneItems").and.returnValue([item]);
    context.getAdapterServices = () => [{ getAdapterForItem: () => adapter }];
    provider.dispose();
    provider = require("../lib/services/provided/hyperclick").createHyperclickProvider(context);
    spyOn(require("../lib/adapter-integration"), "getKernelForAdapter").and.returnValue(kernel);
    query.and.resolveTo({ filename: "<ipython-input-7-hash>", line: 2, executionCount: 7 });
    const suggestion = await provider.getSuggestionForWord(target, "alias", range());
    await suggestion.callback();
    expect(open).toHaveBeenCalled();
    const [frame, queriedKernel] = adapter.resolveSourceFrame.calls.mostRecent().args;
    expect(frame.executionCount).toBe(7);
    expect(frame.generation).toBe(session.generation);
    expect(queriedKernel).toBe(session);
    expect(lumine.workspace.open).not.toHaveBeenCalled();
  });

  it("never opens an unproven temporary IPython source file", async () => {
    query.and.resolveTo({ ...source(), executionCount: 7 });
    expect(await provider.getSuggestionForWord(editor, "alias", range())).toBeUndefined();
    expect(fs.stat.calls.allArgs().some(([targetPath]) => targetPath === filename)).toBe(false);
  });

  it("does not expose a remote kernel path as a local source link", async () => {
    kernel.transport.session = {};
    expect(await provider.getSuggestionForWord(editor, "alias", range())).toBeUndefined();
    expect(fs.stat.calls.allArgs().some(([targetPath]) => targetPath === filename)).toBe(false);
  });

  it("does not move or focus a file after restarting during its asynchronous open", async () => {
    const suggestion = await provider.getSuggestionForWord(editor, "alias", range());
    let finishOpen, opening;
    const opened = new Promise((resolve) => {
      opening = resolve;
    });
    lumine.workspace.open.and.callFake(() => {
      opening();
      return new Promise((resolve) => {
        finishOpen = resolve;
      });
    });
    spyOn(target, "setCursorBufferPosition");
    const following = suggestion.callback();
    await opened;
    kernel.transport.events.emit("reset", "Kernel restarted");
    finishOpen(target);
    await following;
    expect(target.setCursorBufferPosition).not.toHaveBeenCalled();
  });
});
