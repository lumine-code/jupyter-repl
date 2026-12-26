const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { wrapSession } = require("../helpers/session");
const { CompositeDisposable } = require("lumine");
const { provideAutocomplete } = require("../../lib/services/provided/autocomplete");

describe("kernel autocomplete request lifetime", () => {
  let store, provider, editor, code, position, sent, replies;

  beforeEach((t) => {
    t.mock.method(lumine.config, "get", (key) => {
      if (key === "jupyter-repl.autocomplete") return true;
      if (key === "jupyter-repl.showInspectorResultsInAutocomplete") return true;
      if (key === "autocomplete.minimumWordLength") return 1;
    });
    sent = [];
    replies = [];
    code = "pr";
    position = { row: 0, column: 2 };
    editor = {
      isDestroyed: () => false,
      getTextInBufferRange: ([start, end]) => code.slice(start[1], end[1]),
      getCursorBufferPosition: () => position,
    };
    store = {
      subscriptions: new CompositeDisposable(),
      kernel: {
        language: "python",
        executionState: "idle",
        complete: (source, callback) => {
          sent.push(source);
          replies.push(callback);
        },
        inspect: (_code, _position, callback) => replies.push(callback),
      },
    };
    wrapSession(store.kernel);
    provider = provideAutocomplete(store, {
      getKernelForEditor: () => store.kernel?.getPluginWrapper() || null,
    });
  });

  afterEach(() => store.subscriptions.dispose());

  function suggestions() {
    return provider.getSuggestions({ editor, bufferPosition: { ...position }, prefix: code });
  }

  it("settles a superseded completion without waiting for its kernel reply", async () => {
    const first = suggestions();
    await Promise.resolve();
    const second = suggestions();
    await assert.deepEqual(await first, null);
    await Promise.resolve();
    replies.at(-1)({ matches: ["print"], cursor_start: 0, cursor_end: 2 });
    assert.equal((await second)[0].text, "print");
  });

  it("discards a response after its source text changes", async () => {
    const pending = suggestions();
    code = "ab";
    await Promise.resolve();
    replies.at(-1)({ matches: ["print"], cursor_start: 0, cursor_end: 2 });
    await assert.deepEqual(await pending, null);
  });

  it("checks a revisionless editor's text just once when the kernel replies", async (t) => {
    const read = t.mock.method(editor, "getTextInBufferRange");
    const pending = suggestions();
    await Promise.resolve();
    replies.at(-1)({ matches: ["print"], cursor_start: 0, cursor_end: 2 });
    assert.equal((await pending)[0].text, "print");
    assert.equal(read.mock.callCount(), 2);
  });

  it("reads only a short suffix of a long line and keeps Unicode replacement boundaries", async (t) => {
    const token = "pré😀";
    code = "x".repeat(32_000) + " + " + token;
    position = { row: 0, column: code.length };
    const buffer = { getTextRevision: () => 1 };
    editor.getBuffer = () => buffer;
    const read = t.mock.method(editor, "getTextInBufferRange");
    const pending = suggestions();
    await Promise.resolve();
    assert.deepEqual(sent, [token]);
    replies.at(-1)({ matches: ["pré😀fix"], cursor_start: 0, cursor_end: 4 });
    assert.equal((await pending)[0].replacementPrefix, token);
    assert.deepEqual(
      read.mock.calls.map((call) => call.arguments),
      [
        [
          [
            [0, code.length - 256],
            [0, code.length],
          ],
        ],
      ],
    );
  });

  it("keeps a PHP variable's initial dollar sign at the edge of a read window", async () => {
    const token = "$" + "x".repeat(255);
    code = "prefix" + token;
    position = { row: 0, column: code.length };
    store.kernel.language = "php";
    const buffer = { getTextRevision: () => 1 };
    editor.getBuffer = () => buffer;
    const pending = suggestions();
    await Promise.resolve();
    assert.deepEqual(sent, [token]);
    replies.at(-1)({ matches: [] });
    await pending;
  });

  it("sends all text before the cursor for languages without a suffix rule", async () => {
    code = "x = print + value!";
    position = { row: 0, column: code.indexOf("!") };
    store.kernel.language = "julia";
    const buffer = { getTextRevision: () => 1 };
    editor.getBuffer = () => buffer;
    const pending = suggestions();
    await Promise.resolve();
    assert.deepEqual(sent, ["x = print + value"]);
    replies.at(-1)({ matches: [] });
    await pending;
  });

  it("discards a response when the editor switches to a buffer at the same revision", async () => {
    let buffer = { getTextRevision: () => 1 };
    editor.getBuffer = () => buffer;
    const pending = suggestions();
    buffer = { getTextRevision: () => 1 };
    await Promise.resolve();
    replies.at(-1)({ matches: ["print"], cursor_start: 0, cursor_end: 2 });
    await assert.deepEqual(await pending, null);
  });

  it("discards a response after the cursor moves", async () => {
    const pending = suggestions();
    position = { row: 0, column: 0 };
    await Promise.resolve();
    replies.at(-1)({ matches: ["print"], cursor_start: 0, cursor_end: 2 });
    await assert.deepEqual(await pending, null);
  });

  it("discards a response after the kernel changes", async () => {
    const pending = suggestions();
    store.kernel = null;
    await Promise.resolve();
    replies.at(-1)({ matches: ["print"], cursor_start: 0, cursor_end: 2 });
    await assert.deepEqual(await pending, null);
  });

  it("settles pending requests when the provider is disposed", async () => {
    const pending = suggestions();
    store.subscriptions.dispose();
    await assert.deepEqual(await pending, null);
    assert.equal(suggestions(), null);
  });

  it("releases a successful completion's deadline immediately", async (t) => {
    t.mock.method(window, "clearTimeout");
    const pending = suggestions();
    await Promise.resolve();
    replies.at(-1)({ matches: ["print"], cursor_start: 0, cursor_end: 2 });
    await pending;
    assert.ok(window.clearTimeout.mock.callCount() > 0);
  });

  it("settles when middleware rejects a request synchronously", async () => {
    store.kernel.complete = () => {
      throw new Error("Kernel disconnected");
    };
    await assert.deepEqual(await suggestions(), null);
  });

  it("tolerates an inspection reply with no documentation", async () => {
    const completing = suggestions();
    await Promise.resolve();
    replies.at(-1)({ matches: ["print"], cursor_start: 0, cursor_end: 2 });
    const [suggestion] = await completing;
    const pending = provider.getSuggestionDetailsOnSelect(suggestion);
    await Promise.resolve();
    replies.at(-1)({ found: true });
    await assert.deepEqual(await pending, null);
  });
});
