const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { wrapSession } = require("../helpers/session");
const path = require("node:path");
const { CompositeDisposable, Emitter } = require("lumine");
const root = path.resolve(__dirname, "../..");

describe("autocomplete without a running kernel", () => {
  let pack, facade, store, editor, oldGlobal, oldMinimum;
  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    oldMinimum = lumine.config.get("autocomplete.minimumWordLength");
    lumine.config.set("autocomplete.minimumWordLength", 1);
    if (lumine.packages.isPackageLoaded("jupyter-repl"))
      await lumine.packages.unloadPackage("jupyter-repl");
    pack = await lumine.packages.startPackage(root);
    facade = pack.mainModule.provideAutocomplete();
    store = require("../../lib/store");
    oldGlobal = store.globalMode;
    store.globalMode = false;
    editor = await lumine.workspace.open();
    editor.setText("a1");
    editor.moveToEndOfLine();
    store.updateEditor(editor);
    store.updateActivePaneItem(editor);
  });
  afterEach(async () => {
    editor.destroy();
    store.globalMode = oldGlobal;
    lumine.config.set("autocomplete.minimumWordLength", oldMinimum);
    if (lumine.packages.isPackageLoaded("jupyter-repl"))
      await lumine.packages.unloadPackage("jupyter-repl");
  });

  it("does not load the completion implementation or result renderers while inactive", async (t) => {
    const implementationPath = require.resolve("../../lib/services/provided/autocomplete");
    const rendererPath = require.resolve("../../lib/components/result-view");
    const beforeImplementation = require.cache[implementationPath];
    const beforeRenderer = require.cache[rendererPath];
    if (beforeImplementation) t.mock.method(beforeImplementation.exports, "provideAutocomplete");
    assert.equal(facade.enabled, false);
    assert.equal(facade.suggestionDetailsEnabled, false);
    t.mock.method(editor, "getTextInBufferRange", () => {
      throw new Error("No inactive provider text reads");
    });
    for (let index = 0; index < 100; index++) {
      assert.equal(
        facade.getSuggestions({ editor, bufferPosition: { row: 0, column: 2 }, prefix: "a1" }),
        null,
      );
      assert.equal(facade.getSuggestionDetailsOnSelect({ replacedText: "a1" }), null);
    }
    assert.equal(await facade.timeout(), null);
    assert.equal(editor.getTextInBufferRange.mock.callCount(), 0);
    assert.equal(require.cache[implementationPath], beforeImplementation);
    assert.equal(require.cache[rendererPath], beforeRenderer);
    if (beforeImplementation)
      assert.equal(beforeImplementation.exports.provideAutocomplete.mock.callCount(), 0);
  });

  it("becomes available only for an idle live kernel and declines again after shutdown", async () => {
    const kernel = {
      language: "python",
      executionState: "idle",
      transport: { lifecycle: "ready" },
      complete(_code, callback) {
        callback({ matches: ["a100"], cursor_start: 0, cursor_end: 2 });
      },
    };
    wrapSession(kernel);
    const key = store.filePath;
    store.runningKernels.push(kernel);
    store.kernelMapping.set(key, new Map([[store.grammar.name, kernel]]));
    assert.equal(facade.enabled, true);
    const results = await facade.getSuggestions({
      editor,
      bufferPosition: { row: 0, column: 2 },
      prefix: "a1",
    });
    assert.equal(results[0].text, "a100");
    kernel.executionState = "busy";
    assert.equal(facade.enabled, false);
    kernel.executionState = "idle";
    kernel.transport.lifecycle = "dead";
    assert.equal(facade.enabled, false);
    kernel.transport.lifecycle = "ready";
    kernel._destroyed = true;
    assert.equal(facade.enabled, false);
    store.runningKernels.length = 0;
    store.kernelMapping.delete(key);
    assert.equal(facade.getSuggestions({ editor }), null);
  });

  it("does not revive an old provider after the package generation changes", async () => {
    await lumine.packages.unloadPackage("jupyter-repl");
    pack = await lumine.packages.startPackage(root);
    assert.equal(facade.enabled, false);
    assert.equal(facade.getSuggestions({ editor }), null);
    assert.equal(facade.getSuggestionDetailsOnSelect({ replacedText: "a1" }), null);
  });
});

describe("completion deadlines when a kernel becomes unavailable", () => {
  let store, provider, kernel, events, kernelEvents, editor, settings;
  beforeEach(() => {
    settings = [
      "autocomplete.minimumWordLength",
      "jupyter-repl.autocomplete",
      "jupyter-repl.showInspectorResultsInAutocomplete",
    ].map((key) => [key, lumine.config.get(key)]);
    lumine.config.set("autocomplete.minimumWordLength", 1);
    lumine.config.set("jupyter-repl.autocomplete", true);
    lumine.config.set("jupyter-repl.showInspectorResultsInAutocomplete", true);
    events = new Emitter();
    kernelEvents = new Emitter();
    kernel = {
      language: "python",
      executionState: "idle",
      complete() {},
      inspect() {},
      onDidChangeExecutionState: (callback) => kernelEvents.on("state", callback),
    };
    store = {
      kernel,
      subscriptions: new CompositeDisposable(),
      onDidChangeCurrentKernel: (callback) => events.on("kernel", callback),
    };
    editor = {
      isDestroyed: () => false,
      getTextInBufferRange: () => "a1",
      getCursorBufferPosition: () => ({ row: 0, column: 2 }),
    };
    wrapSession(kernel);
    provider = require("../../lib/services/provided/autocomplete").provideAutocomplete(store, {
      getKernelForEditor: () => store.kernel?.getPluginWrapper() || null,
    });
  });
  afterEach(() => {
    store.subscriptions.dispose();
    events.dispose();
    kernelEvents.dispose();
    for (const [key, value] of settings) lumine.config.set(key, value);
  });
  const completion = () =>
    provider.getSuggestions({ editor, bufferPosition: { row: 0, column: 2 }, prefix: "a1" });

  it("settles completion and inspection immediately when the kernel is removed", async () => {
    kernel.complete = (_code, reply) =>
      reply({ matches: ["a100"], cursor_start: 0, cursor_end: 2 });
    const [suggestion] = await completion();
    kernel.complete = () => {};
    const pending = completion();
    const detail = provider.getSuggestionDetailsOnSelect(suggestion);
    store.kernel = null;
    events.emit("kernel", null);
    await assert.deepEqual(await pending, null);
    await assert.deepEqual(await detail, null);
  });

  it("settles an outstanding completion as soon as execution starts", async () => {
    const pending = completion();
    kernel.executionState = "busy";
    kernelEvents.emit("state", "busy");
    await assert.deepEqual(await pending, null);
  });
});
