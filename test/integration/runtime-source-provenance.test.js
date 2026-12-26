const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const { Disposable, Emitter, TextBuffer } = require("lumine");

describe("executed editor source provenance", () => {
  let context, text, editor, kernel, events, buffer;
  const frame = () => ({
    filename: "<ipython-input-17-a1b2>",
    line: 1,
    source: "@identity\ndef fn():\n    return 1",
    generation: 1,
  });

  beforeEach(async (t) => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    context = require("../../lib/traceback-context");
    text = "before\n@identity\ndef fn():\n    return 1\nfn()";
    buffer = new TextBuffer({ text });
    let capturedText = text;
    editor = {
      getText: () => text,
      getBuffer() {
        if (capturedText !== text) {
          capturedText = text;
          buffer.setText(text);
        }
        return buffer;
      },
      isDestroyed: () => false,
      setSelectedBufferRange: t.mock.fn(),
      scrollToBufferPosition: t.mock.fn(),
    };
    events = new Emitter();
    kernel = {
      generation: 1,
      connectionState: "ready",
      isDestroyed: () => false,
      onDidChangeGeneration: (callback) => events.on("generation", callback),
      onDidDestroy: (callback) => events.on("destroy", callback),
      onDidChangeExecutionState: (callback) => events.on("state", callback),
    };
    context.captureExecution(
      editor,
      kernel,
      "@identity\ndef fn():\n    return 1",
      3,
    )({ stream: "execution_count", data: 17 });
  });
  afterEach(() => {
    events.dispose();
    buffer.destroy();
  });

  it("uses the captured execution count and decorator line to open its source", async (t) => {
    t.mock.method(
      lumine.workspace,
      "open",
      (
        (value) => () =>
          value
      )(Promise.resolve(editor)),
    );
    const getView = lumine.views.getView.bind(lumine.views);
    const sourceView = document.createElement("div");
    t.mock.method(lumine.views, "getView", (candidate) =>
      candidate === editor ? sourceView : getView(candidate),
    );
    const link = context.resolveSourceFrame(kernel, frame());
    assert.ok(link);
    await link.open();
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        lumine.workspace.open.mock.calls,
        [editor, { searchAllPanes: true }],
      ),
    );
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        editor.setSelectedBufferRange.mock.calls,
        [
          [
            [1, 0],
            [1, 0],
          ],
          { autoscroll: false },
        ],
      ),
    );
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        editor.scrollToBufferPosition.mock.calls,
        [[1, 0], { mode: "zone" }],
      ),
    );
  });

  it("accepts an explicit IPython execution count for modern temporary filenames", () => {
    const query = { ...frame(), filename: "C:/Temp/ipykernel_77/abc.py", executionCount: 17 };
    assert.ok(context.resolveSourceFrame(kernel, query));
    assert.equal(context.resolveSourceFrame(kernel, { ...query, executionCount: 18 }), null);
  });

  it("leaves embedded fragments to their notebook adapter", (t) => {
    const original = lumine.textEditors.roleFor.bind(lumine.textEditors);
    t.mock.method(lumine.textEditors, "roleFor", (candidate) =>
      candidate === editor ? "fragment" : original(candidate),
    );
    assert.equal(context.resolveSourceFrame(kernel, frame()), null);
  });

  it("rejects changed buffers and mismatched runtime source lines", () => {
    assert.equal(context.resolveSourceFrame(kernel, { ...frame(), source: "@different" }), null);
    text = text.replace("before", "changed");
    assert.equal(context.resolveSourceFrame(kernel, frame()), null);
  });

  it("rejects a restarted transport before any new execution count arrives", () => {
    kernel.generation++;
    assert.equal(context.resolveSourceFrame(kernel, frame()), null);
  });

  it("clears live provenance as the public session generation changes", () => {
    const query = { ...frame(), generation: undefined };
    for (let attempt = 0; attempt < 2; attempt++) {
      context.captureExecution(
        editor,
        kernel,
        "@identity\ndef fn():\n    return 1",
        3,
      )({ stream: "execution_count", data: 17 });
      assert.ok(context.resolveSourceFrame(kernel, query));
      events.emit("generation", ++kernel.generation);

      assert.equal(context.resolveSourceFrame(kernel, query), null);
    }
  });

  it("rechecks public connection state when a resolved link is clicked", async (t) => {
    const link = context.resolveSourceFrame(kernel, frame());
    const open = t.mock.method(lumine.workspace, "open", () => {});
    t.mock.method(lumine.notifications, "addWarning", () => {});
    kernel.connectionState = "unresponsive";
    await link.open();
    assert.equal(open.mock.callCount(), 0);
    assert.equal(editor.setSelectedBufferRange.mock.callCount(), 0);
  });

  it("rechecks generation after opening an editor asynchronously", async (t) => {
    let finishOpen;
    t.mock.method(
      lumine.workspace,
      "open",
      (
        (value) => () =>
          value
      )(new Promise((resolve) => (finishOpen = resolve))),
    );
    const pending = context.resolveSourceFrame(kernel, frame()).open();
    kernel.generation++;
    finishOpen(editor);
    await pending;
    assert.equal(editor.setSelectedBufferRange.mock.callCount(), 0);
  });

  it("declines an expired origin at lookup and after an asynchronous source open", async (t) => {
    let originCurrent = false;
    let finishOpen;
    const query = { ...frame(), isCurrent: () => originCurrent };
    assert.equal(context.resolveSourceFrame(kernel, query), null);
    originCurrent = true;
    t.mock.method(
      lumine.workspace,
      "open",
      (
        (value) => () =>
          value
      )(new Promise((resolve) => (finishOpen = resolve))),
    );
    const pending = context.resolveSourceFrame(kernel, query).open();
    originCurrent = false;
    finishOpen(editor);
    await pending;
    assert.equal(editor.setSelectedBufferRange.mock.callCount(), 0);
    assert.equal(editor.scrollToBufferPosition.mock.callCount(), 0);
  });

  it("does not reuse a previous count's resolved link when that count is rebound", async (t) => {
    const link = context.resolveSourceFrame(kernel, frame());
    context.captureExecution(editor, kernel, "fn()", 4)({ stream: "execution_count", data: 17 });
    const open = t.mock.method(lumine.workspace, "open", () => {});
    t.mock.method(lumine.notifications, "addWarning", () => {});
    await link.open();
    assert.equal(open.mock.callCount(), 0);
  });

  it("preserves old traceback output mappings across a later kernel restart", () => {
    const receive = context.captureExecution(editor, kernel, "fn()", 4);
    receive({ stream: "execution_count", data: 18 });
    const error = { output_type: "error" };
    receive(error);
    kernel.generation++;
    assert.equal(context.resolveSourceFrame(kernel, frame()), null);
    assert.ok(context.resolverForOutput(error)({ executionCount: 17, line: 1 }));
  });

  it("does not subscribe to kernels with no recorded execution provenance", (t) => {
    const unknown = {
      isDestroyed: () => false,
      connectionState: "ready",
      onDidChangeExecutionState: t.mock.fn(
        (
          (value) => () =>
            value
        )(new Disposable()),
      ),
    };
    assert.equal(context.resolveSourceFrame(unknown, frame()), null);
    assert.equal(unknown.onDidChangeExecutionState.mock.callCount(), 0);
  });
});
