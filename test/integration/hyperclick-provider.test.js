const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const { wrapSession } = require("../helpers/session");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs/promises");
const { Range, Emitter } = require("lumine");

describe("kernel source navigation through hyperclick", () => {
  let editor, target, provider, store, kernel, session, query, context;
  const range = () => new Range([0, 0], [0, 5]);
  const filename = path.join(__dirname, "runtime-target.py");
  const source = () => ({ filename, line: 2, source: "def target():\n    return 1\n" });

  beforeEach(async (t) => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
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
    const registry = new (require("../../lib/plugin-api/jupyter-provider"))(new Emitter(), {
      getStore: () => store,
      getAdapterServices: () => context.getAdapterServices(),
    });
    context.getKernelForEditor = (requestedEditor) => registry.getKernelForEditor(requestedEditor);
    // Resolve this Package generation after bootstrap/lifecycle specs.
    query = t.mock.method(
      require("../../lib/runtime-source"),
      "queryRuntimeSource",
      (
        (value) => () =>
          Promise.resolve(value)
      )(source()),
    );
    t.mock.method(
      fs,
      "stat",
      (
        (value) => () =>
          Promise.resolve(value)
      )({ isFile: () => true }),
    );
    t.mock.method(
      lumine.workspace,
      "open",
      (
        (value) => () =>
          Promise.resolve(value)
      )(target),
    );
    provider = require("../../lib/services/provided/hyperclick").createHyperclickProvider(context);
  });
  afterEach(() => {
    provider.dispose();
    kernel.emitter.emit("did-destroy");
    kernel.emitter.dispose();
    kernel.transport.events.dispose();
    editor.destroy();
    target.destroy();
  });

  it("uses the pointed editor's existing kernel and opens a freshly resolved source", async (t) => {
    store.kernel = { language: "python", executionState: "idle" };
    const lookup = t.mock.method(lumine.workspace, "getTextEditorsForPath");
    const suggestion = await provider.getSuggestionForWord(editor, "alias", range());
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        lookup.mock.calls,
        [filename, { exact: true }],
      ),
    );
    assert.equal(query.mock.calls[0].arguments[0], session);
    assert.deepEqual(suggestion.range, range());
    const latest = { ...source(), filename: path.join(__dirname, "rebound-target.py") };
    query.mock.mockImplementation(
      (
        (value) => () =>
          Promise.resolve(value)
      )(latest),
    );
    await suggestion.callback();
    assert.equal(query.mock.callCount(), 2);
    const [opened, options] = lumine.workspace.open.mock.calls.at(-1).arguments;
    assert.equal(opened, latest.filename);
    assert.equal(options.pane, lumine.workspace.paneForItem(editor));
    assert.equal(options.searchAllPanes, "window");
    assert.equal(typeof options.activation.isCurrent, "function");
    assert.partialDeepStrictEqual(target.getCursorBufferPosition(), { row: 1, column: 0 });
  });

  it("uses the source already open in the invoking window rather than its main-window copy", async (t) => {
    const workspace = lumine.workspace;
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "repl-hyperclick-"));
    const file = path.join(directory, "definition.py");
    const sourceFile = { ...source(), filename: file };
    let mainTarget, localTarget;
    try {
      await fs.writeFile(file, "# module\ndef target():\n    return 1\n");
      fs.stat.mock.restore();
      workspace.open.mock.restore();
      t.mock.method(workspace, "open");
      const auxiliary = await workspace.openEditorWindow({ show: false });
      const anchor = auxiliary.getEditorContainer().getActivePane();
      await workspace.movePaneItem(editor, { targetPane: anchor });
      const sibling = anchor.splitRight({ activate: false });
      const mainPane = workspace.getMainWindow().getEditorContainer().getActivePane();
      mainTarget = await workspace.open(file, { pane: mainPane });
      localTarget = await workspace.open(file, { pane: sibling });
      assert.notEqual(mainTarget, localTarget);
      mainTarget.setCursorBufferPosition([0, 0]);
      localTarget.setCursorBufferPosition([0, 0]);
      anchor.activate();
      query.mock.mockImplementation(
        (
          (value) => () =>
            Promise.resolve(value)
        )(sourceFile),
      );
      const suggestion = await provider.getSuggestionForWord(editor, "alias", range());
      workspace.open.mock.resetCalls();
      await suggestion.callback();

      assert.equal(workspace.open.mock.callCount(), 1);
      const call = workspace.open.mock.calls.at(-1);
      assert.equal(call?.arguments[0], file);
      assert.equal(call?.arguments[1]?.pane, anchor);
      assert.equal(call?.arguments[1]?.searchAllPanes, "window");
      assert.equal(await call?.result, localTarget);
      assert.equal(workspace.paneForItem(localTarget), sibling);
      assert.deepEqual(localTarget.getCursorBufferPosition().toArray(), [1, 0]);
      assert.deepEqual(mainTarget.getCursorBufferPosition().toArray(), [0, 0]);
    } finally {
      localTarget?.destroy();
      mainTarget?.destroy();
      await workspace.discardEditorWindows();
      await lumine.fileWatchClient.settlePendingTeardown();
      await fs.rm(file, { force: true });
      await fs.rmdir(directory);
    }
  });

  it("preserves the current pane and preview when a definition lookup finishes late", async (t) => {
    const workspace = lumine.workspace;
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "repl-hyperclick-"));
    const file = path.join(directory, "definition.py");
    const sourceFile = { ...source(), filename: file };
    let existing;
    try {
      await fs.writeFile(file, "# module\ndef target():\n    return 1\n");
      fs.stat.mock.restore();
      workspace.open.mock.restore();
      t.mock.method(workspace, "open");
      const origin = workspace.paneForItem(editor);
      const destination = origin.splitRight({ activate: false });
      const selectedPane = destination.splitRight({ activate: false });
      existing = await workspace.open(file, { pane: destination });
      existing.setCursorBufferPosition([0, 0]);
      destination.setPendingItem(existing);
      origin.activate();
      const focus = t.mock.method(lumine.views.getView(existing), "focus");
      query.mock.mockImplementation(
        (
          (value) => () =>
            Promise.resolve(value)
        )(sourceFile),
      );
      const suggestion = await provider.getSuggestionForWord(editor, "alias", range());
      const started = Promise.withResolvers();
      const result = Promise.withResolvers();
      query.mock.mockImplementation(() => {
        started.resolve();
        return result.promise;
      });
      workspace.open.mock.resetCalls();
      const following = suggestion.callback();
      try {
        await Promise.race([started.promise, following]);
        selectedPane.activate();
      } finally {
        result.resolve(sourceFile);
        await following;
      }

      assert.equal(workspace.open.mock.callCount(), 1);
      assert.equal(await workspace.open.mock.calls.at(-1).result, undefined);
      assert.equal(workspace.getActivePane(), selectedPane);
      assert.equal(workspace.paneForItem(existing), destination);
      assert.equal(destination.getPendingItem(), existing);
      assert.deepEqual(existing.getCursorBufferPosition().toArray(), [0, 0]);
      assert.equal(focus.mock.callCount(), 0);
    } finally {
      existing?.destroy();
      await lumine.fileWatchClient.settlePendingTeardown();
      await fs.rm(file, { force: true });
      await fs.rmdir(directory);
    }
  });

  it("declines unbound and busy kernels without sending a request", async () => {
    store.kernelMapping.clear();
    assert.equal(await provider.getSuggestionForWord(editor, "alias", range()), undefined);
    store.kernelMapping.set(`Unsaved Editor ${editor.id}`, kernel);
    kernel.executionState = "busy";
    assert.equal(await provider.getSuggestionForWord(editor, "alias", range()), undefined);
    assert.equal(query.mock.callCount(), 0);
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
    assert.ok(await provider.getSuggestionForWord(editor, "alias", range()));
    assert.equal(query.mock.calls[0].arguments[0], session);
  });

  it("reads dotted symbols at the mouse range and rejects calls and subscripts", async () => {
    const expressionAt = (editor, range) =>
      editor.analyzeSyntax(require.resolve("../../lib/source-analysis/hyperclick"), "expression", {
        range,
      });
    editor.setText("mod . alias");
    const word = new Range([0, 6], [0, 11]);
    assert.equal(await expressionAt(editor, word), "mod.alias");
    editor.setText("obj[0].alias");
    assert.equal(await expressionAt(editor, new Range([0, 7], [0, 12])), null);
    editor.setText("factory().alias");
    assert.equal(await expressionAt(editor, new Range([0, 10], [0, 15])), null);
  });

  it("leaves function-local references to lexical providers", async () => {
    editor.setText("def f(alias):\n    alias()");
    await editor.getBuffer().getLanguageMode().atGrammarSettlement();
    assert.equal(
      await provider.getSuggestionForWord(editor, "alias", new Range([1, 4], [1, 9])),
      undefined,
    );
    assert.equal(query.mock.callCount(), 0);
  });

  it("does not mistake a multiline attribute for a same-named global", async () => {
    editor.setText("(obj.\n    alias)");
    assert.equal(
      await provider.getSuggestionForWord(editor, "alias", new Range([1, 4], [1, 9])),
      undefined,
    );
    assert.equal(query.mock.callCount(), 0);
  });

  for (const [reason, invalidate] of [
    ["a source edit", () => editor.setText("other")],
    ["a kernel restart", () => kernel.transport.events.emit("reset", "Kernel restarted")],
  ]) {
    it(`stops waiting for syntax after ${reason} even if the worker has not answered`, async (t) => {
      const analysis = Promise.withResolvers();
      t.mock.method(
        editor,
        "analyzeSyntax",
        (
          (value) => () =>
            value
        )(analysis.promise),
      );
      const pending = provider.getSuggestionForWord(editor, "alias", range());
      const { signal } = editor.analyzeSyntax.mock.calls.at(0).arguments[3];
      assert.equal(signal.aborted, false);
      invalidate();
      assert.equal(signal.aborted, true);
      assert.equal(await pending, undefined);
      analysis.reject(new Error("late syntax failure"));
      assert.equal(query.mock.callCount(), 0);
    });
  }

  it("drops only the cancelled IPython waiter while a second lookup uses the same projection", async (t) => {
    const language = await lumine.packages.activatePackage("language-ipython");
    await language.resourceLoadPromise;
    editor.setGrammar(lumine.grammars.grammarForScopeName("source.python.ipy"));
    const projection = Promise.withResolvers();
    const project = t.mock.fn(
      (
        (value) => () =>
          value
      )(projection.promise),
    );
    const selection = { service: { project } };
    provider.dispose();
    provider = require("../../lib/services/provided/hyperclick").createHyperclickProvider({
      ...context,
      getIPythonSourceSelection: () => selection,
    });
    const controller = new AbortController();
    const first = provider.getSuggestionForWord(editor, "alias", range(), {
      signal: controller.signal,
    });
    await globalThis.conditionPromise(() => project.mock.callCount() === 1, "first projection");
    const second = provider.getSuggestionForWord(editor, "alias", range());
    await globalThis.conditionPromise(() => project.mock.callCount() === 2, "second projection");
    controller.abort();
    assert.equal(await first, undefined);
    assert.equal(project.mock.calls[0].arguments[1].signal.aborted, true);
    assert.equal(project.mock.calls[1].arguments[1].signal.aborted, false);
    assert.equal(query.mock.callCount(), 0);
    projection.resolve({ isCurrent: () => true, isPythonRange: () => true });
    assert.ok(await second);
    assert.equal(query.mock.callCount(), 1);
  });

  it("releases a pending file lookup when the pointer leaves the word", async () => {
    const stat = Promise.withResolvers();
    const controller = new AbortController();
    fs.stat.mock.mockImplementation((file) =>
      file === filename ? stat.promise : Promise.resolve({ isFile: () => true }),
    );
    const pending = provider.getSuggestionForWord(editor, "alias", range(), {
      signal: controller.signal,
    });
    await globalThis.conditionPromise(
      () => fs.stat.mock.calls.map((call) => call.arguments).some(([file]) => file === filename),
      "source file lookup",
    );
    controller.abort();
    assert.equal(await pending, undefined);
    stat.reject(new Error("late file failure"));
    assert.equal(lumine.workspace.open.mock.callCount(), 0);
  });

  it("leaves non-Python regions in an IPython document to their own providers", async () => {
    const language = await lumine.packages.activatePackage("language-ipython");
    await language.resourceLoadPromise;
    editor.setGrammar(lumine.grammars.grammarForScopeName("source.python.ipy"));
    const selection = {
      service: { project: async () => ({ isCurrent: () => true, isPythonRange: () => false }) },
    };
    provider.dispose();
    provider = require("../../lib/services/provided/hyperclick").createHyperclickProvider({
      ...context,
      getIPythonSourceSelection: () => selection,
    });
    assert.equal(await provider.getSuggestionForWord(editor, "alias", range()), undefined);
    assert.equal(query.mock.callCount(), 0);
  });

  it("discards a pending IPython answer even when its displaced projection provider returns", async () => {
    const language = await lumine.packages.activatePackage("language-ipython");
    await language.resourceLoadPromise;
    editor.setGrammar(lumine.grammars.grammarForScopeName("source.python.ipy"));
    const service = { project: async () => ({ isCurrent: () => true, isPythonRange: () => true }) };
    let selection = { service };
    provider.dispose();
    provider = require("../../lib/services/provided/hyperclick").createHyperclickProvider({
      ...context,
      getIPythonSourceSelection: () => selection,
    });
    let finish, started;
    const queried = new Promise((resolve) => {
      started = resolve;
    });
    query.mock.mockImplementation(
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
    assert.equal(await pending, undefined);
    query.mock.mockImplementation(
      (
        (value) => () =>
          Promise.resolve(value)
      )(source()),
    );
    assert.ok(await provider.getSuggestionForWord(editor, "alias", range()));
  });

  it("does not claim a symbol for which the kernel cannot provide source", async () => {
    query.mock.mockImplementation(async () => null);
    assert.equal(await provider.getSuggestionForWord(editor, "alias", range()), undefined);
    assert.equal(lumine.workspace.open.mock.callCount(), 0);
  });

  it("follows a bounded source preview without treating its cut-off line as a mismatch", async () => {
    query.mock.mockImplementation(
      (
        (value) => () =>
          Promise.resolve(value)
      )({ ...source(), source: "def target():\n    ret", sourceTruncated: true }),
    );
    const suggestion = await provider.getSuggestionForWord(editor, "alias", range());
    await suggestion.callback();
    assert.equal(target.getCursorBufferPosition().row, 1);
  });

  it("discards a late answer after the editor is rebound", async () => {
    let finish, started;
    const queried = new Promise((resolve) => {
      started = resolve;
    });
    query.mock.mockImplementation(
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
    assert.equal(await pending, undefined);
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
    assert.equal(lumine.workspace.open.mock.callCount(), 0);
  });

  it("aborts a pending probe when the provider is disposed", async () => {
    let finish, started;
    const queried = new Promise((resolve) => {
      started = resolve;
    });
    query.mock.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
          started();
        }),
    );
    const pending = provider.getSuggestionForWord(editor, "alias", range());
    await queried;
    const signal = query.mock.calls[0].arguments[2].signal;
    provider.dispose();
    assert.equal(signal.aborted, true);
    assert.equal(await pending, undefined);
    finish(source());
  });

  it("uses the notebook adapter's binding and guarded source link", async (t) => {
    store.kernelMapping.clear();
    // The notebook cell is an embedded editor, separate from the open pane editor.
    target.setGrammar(editor.getGrammar());
    target.setText("alias");
    const open = t.mock.fn(async () => true);
    const adapter = {
      getElement: () => item.element,
      resolveSourceFrame: t.mock.fn(
        (
          (value) => () =>
            value
        )({ open }),
      ),
    };
    const item = {
      element: document.createElement("div"),
      isDestroyed: () => false,
    };
    item.element.appendChild(target.element);
    t.mock.method(
      lumine.workspace,
      "getPaneItems",
      (
        (value) => () =>
          value
      )([item]),
    );
    context.getAdapterServices = () => [{ getAdapterForItem: () => adapter }];
    provider.dispose();
    provider = require("../../lib/services/provided/hyperclick").createHyperclickProvider(context);
    t.mock.method(
      require("../../lib/adapter-integration"),
      "getKernelForAdapter",
      (
        (value) => () =>
          value
      )(kernel),
    );
    query.mock.mockImplementation(
      (
        (value) => () =>
          Promise.resolve(value)
      )({ filename: "<ipython-input-7-hash>", line: 2, executionCount: 7 }),
    );
    const suggestion = await provider.getSuggestionForWord(target, "alias", range());
    await suggestion.callback();
    assert.ok(open.mock.callCount() > 0);
    const [frame, queriedKernel] = adapter.resolveSourceFrame.mock.calls.at(-1).arguments;
    assert.equal(frame.executionCount, 7);
    assert.equal(frame.generation, session.generation);
    assert.equal(queriedKernel, session);
    assert.equal(lumine.workspace.open.mock.callCount(), 0);
  });

  it("never opens an unproven temporary IPython source file", async () => {
    query.mock.mockImplementation(
      (
        (value) => () =>
          Promise.resolve(value)
      )({ ...source(), executionCount: 7 }),
    );
    assert.equal(await provider.getSuggestionForWord(editor, "alias", range()), undefined);
    assert.equal(
      fs.stat.mock.calls
        .map((call) => call.arguments)
        .some(([targetPath]) => targetPath === filename),
      false,
    );
  });

  it("does not expose a remote kernel path as a local source link", async () => {
    kernel.transport.session = {};
    assert.equal(await provider.getSuggestionForWord(editor, "alias", range()), undefined);
    assert.equal(
      fs.stat.mock.calls
        .map((call) => call.arguments)
        .some(([targetPath]) => targetPath === filename),
      false,
    );
  });

  it("does not move or focus a file after restarting during its asynchronous open", async (t) => {
    const suggestion = await provider.getSuggestionForWord(editor, "alias", range());
    let finishOpen, opening;
    const opened = new Promise((resolve) => {
      opening = resolve;
    });
    lumine.workspace.open.mock.mockImplementation(() => {
      opening();
      return new Promise((resolve) => {
        finishOpen = resolve;
      });
    });
    t.mock.method(target, "setCursorBufferPosition", () => {});
    const following = suggestion.callback();
    await opened;
    kernel.transport.events.emit("reset", "Kernel restarted");
    finishOpen(target);
    await following;
    assert.equal(target.setCursorBufferPosition.mock.callCount(), 0);
  });
});
