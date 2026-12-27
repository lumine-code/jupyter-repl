const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const etch = require("@lumine-code/etch");
let Traceback;
let parseTraceback;
let captureSource;
let rangeFor;
let captureExecution;
let resolverForOutput;
let sourceLink;
let getSuggestionForElement;

describe("traceback navigation", () => {
  let view;
  let sourceBuffers = [];
  function sourceEditor(getText, options = {}) {
    const { TextBuffer } = require("lumine");
    let text = getText();
    const buffer = new TextBuffer({ text });
    sourceBuffers.push(buffer);
    return {
      ...options,
      getText,
      getBuffer() {
        const current = getText();
        if (current !== text) {
          text = current;
          buffer.setText(current);
        }
        return buffer;
      },
    };
  }
  beforeEach(() => {
    Traceback = require("../../lib/components/result-view/traceback");
    ({ parseTraceback } = require("../../lib/traceback/traceback"));
    ({
      captureSource,
      rangeFor,
      captureExecution,
      resolverForOutput,
      sourceLink,
    } = require("../../lib/traceback/traceback-context"));
    ({ getSuggestionForElement } = require("../../lib/traceback/traceback-targets"));
  });
  afterEach(() => {
    view?.destroy();
    view = null;
    for (const buffer of sourceBuffers) buffer.destroy();
    sourceBuffers = [];
  });

  it("rejects links after a round-trip rename or a buffer swap at the same text revision", () => {
    const editor = sourceEditor(() => "run()");
    const buffer = editor.getBuffer();
    const original = captureSource(editor, "run()", 0);
    buffer.setPath(require("node:path").join(lumine.getConfigDirPath(), "moved.py"));
    buffer.setPath(null);
    assert.equal(rangeFor(original, { line: 1 }), null);
    const swapped = captureSource(editor, "run()", 0);
    const other = sourceEditor(() => "run()").getBuffer();
    assert.equal(other.getTextRevision(), buffer.getTextRevision());
    editor.getBuffer = () => other;
    assert.equal(rangeFor(swapped, { line: 1 }), null);
  });

  it("recognizes ANSI IPython frames and classic quoted Windows paths", () => {
    const parts = parseTraceback(
      '\u001b[32mCell In[17], line 2\u001b[0m\n    1/0\n  File "C:\\work\\a b.py", line 9, in f\n    f()\nZeroDivisionError: division by zero',
      "ZeroDivisionError",
    );
    assert.deepEqual(
      parts.filter((part) => part.location).map((part) => part.location),
      [
        { executionCount: 17, line: 2 },
        { filename: "C:\\work\\a b.py", line: 9 },
      ],
    );
  });

  it("keeps the exception visible while library frames are folded", () => {
    view = new Traceback({
      output: {
        ename: "ValueError",
        traceback: [
          "Traceback (most recent call last):",
          '  File "/venv/lib/python3.13/site-packages/demo.py", line 3, in f',
          "    raise ValueError('bad')",
          "ValueError: bad",
        ],
      },
    });
    const details = view.element.querySelector("details");
    assert.equal(details.open, false);
    assert.ok(details.textContent.includes("library frame"));
    assert.ok(!details.textContent.includes("ValueError: bad"));
    assert.ok(view.element.textContent.includes("ValueError: bad"));
  });

  it("opens existing local source files through a provider callback and preserves plain clicks", async (t) => {
    const open = t.mock.method(
      lumine.workspace,
      "open",
      globalThis.mockResult.value(Promise.resolve({})),
    );
    view = new Traceback({
      output: { traceback: [`  File "${__filename}", line 4, in example`, "RuntimeError: bad"] },
    });
    document.body.appendChild(view.element);
    const location = view.element.querySelector(".traceback-location");
    assert.equal(location.tagName, "SPAN");
    assert.equal(location.getAttribute("title"), null);
    assert.equal(view.element.getAttribute("data-hyperclick-boundary"), "true");
    assert.equal(view.element.querySelector("button"), null);
    location.click();
    await Promise.resolve();
    assert.equal(open.mock.callCount(), 0);
    const suggestion = getSuggestionForElement(location);
    assert.equal(suggestion.element, location);
    await suggestion.callback();
    assert.equal(open.mock.callCount(), 1);
    const [filename, options] = open.mock.calls.at(-1).arguments;
    assert.equal(filename, __filename);
    assert.equal(options.pane, lumine.workspace.resolveCommandContext(location).documentPane);
    assert.equal(options.searchAllPanes, "window");
    assert.equal(options.initialLine, 3);
    assert.equal(options.initialColumn, 0);
  });

  it("leaves unsupported kernel tracebacks and missing or remote paths readable", () => {
    view = new Traceback({
      output: {
        traceback: [
          "Julia stacktrace",
          "<script>bad()</script>",
          '  File "https://example.com/code.py", line 5',
          "Error: bad",
        ],
      },
    });
    assert.ok(!view.element.querySelector(".traceback-location"));
    assert.ok(!view.element.querySelector("script"));
    assert.ok(view.element.textContent.includes("<script>bad()</script>"));
  });

  it("parses a SyntaxError underline as an exact end-exclusive range", () => {
    const [part] = parseTraceback(
      "Cell In[4], line 1\n    if True print('x')\n            ^^^^^\nSyntaxError: invalid syntax",
      "SyntaxError",
    );
    assert.equal(part.location.column, 8);
    assert.equal(part.location.endColumn, 13);
    const editor = sourceEditor(() => "if True print('x')");
    assert.deepEqual(rangeFor(captureSource(editor, editor.getText(), 0), part.location), [
      [0, 8],
      [0, 13],
    ]);
  });

  it("maps dedented execution rows back to the original selected block", () => {
    const editor = sourceEditor(() => "before\n    x = 1\n    y = x / 0\nafter");
    const snapshot = captureSource(editor, "x = 1\ny = x / 0", 2);
    assert.deepEqual(rangeFor(snapshot, { line: 2, column: 8, endColumn: 9 }), [
      [2, 12],
      [2, 13],
    ]);
  });

  it("refuses source links after source edits and for unmappable magic transformations", () => {
    let text = "x = 1\nx / 0";
    const editor = sourceEditor(() => text);
    const snapshot = captureSource(editor, text, 1);
    text = "different()\nx / 0";
    assert.equal(rangeFor(snapshot, { line: 2 }), null);
    assert.equal(
      captureSource(editor, "get_ipython().run_cell_magic('bash', '', 'echo hello')", 1),
      null,
    );
  });

  it("maps normalized Python source back into a CRLF buffer", () => {
    const editor = sourceEditor(() => "before\r\nx = 1\r\nx / 0\r\nafter");
    const snapshot = captureSource(editor, "x = 1\nx / 0", 2);
    assert.deepEqual(rangeFor(snapshot, { line: 2 }), [
      [2, 0],
      [2, 0],
    ]);
  });

  it("binds older frame counts to executed snapshots instead of the newest source", () => {
    const kernel = {};
    const editor = sourceEditor(() => "def f():\n    return 1 / 0\nf()");
    const first = captureExecution(editor, kernel, "def f():\n    return 1 / 0", 1);
    first({ stream: "execution_count", data: 17 });
    const second = captureExecution(editor, kernel, "f()", 2);
    second({ stream: "execution_count", data: 18 });
    const error = { output_type: "error" };
    second(error);
    const resolve = resolverForOutput(error);
    assert.ok(resolve({ executionCount: 17, line: 2 }));
    assert.equal(resolve({ executionCount: 18, line: 2 }), null);
    assert.equal(resolve({ executionCount: 19, line: 1 }), null);
  });

  it("does not reuse a previous kernel generation's count for new outputs", () => {
    const kernel = {};
    const editor = sourceEditor(() => "first()\nsecond()");
    const first = captureExecution(editor, kernel, "first()", 0);
    first({ stream: "execution_count", data: 1 });
    first({ stream: "execution_count", data: 1 });
    const second = captureExecution(editor, kernel, "second()", 1);
    second({ stream: "execution_count", data: 1 });
    const error = { output_type: "error" };
    second(error);
    assert.equal(resolverForOutput(error)({ executionCount: 1, line: 2 }), null);
  });

  it("clears old provenance on restart even after the first count left the history limit", () => {
    const kernel = {};
    const editor = sourceEditor(() => "work()");
    for (let count = 1; count <= 201; count++) {
      captureExecution(editor, kernel, "work()", 0)({ stream: "execution_count", data: count });
    }
    const next = captureExecution(editor, kernel, "work()", 0);
    next({ stream: "execution_count", data: 1 });
    const error = { output_type: "error" };
    next(error);
    assert.equal(resolverForOutput(error)({ executionCount: 201, line: 1 }), null);
  });

  it("invalidates the old suggestion immediately when identical text reuses a span for new props", async (t) => {
    const first = t.mock.fn();
    const second = t.mock.fn();
    const output = { traceback: ["Cell In[7], line 1", "Error: failed"] };
    view = new Traceback({ output, resolveTracebackFrame: () => ({ open: first }) });
    document.body.appendChild(view.element);
    const span = view.element.querySelector(".traceback-location");
    const revision = span.getAttribute("data-hyperclick-revision");
    const previous = getSuggestionForElement(span);
    view.update({ output: { ...output }, resolveTracebackFrame: () => ({ open: second }) });
    assert.equal(previous.isCurrent(), false);
    await previous.callback();
    assert.equal(first.mock.callCount(), 0);
    etch.updateSync(view);
    assert.equal(view.element.querySelector(".traceback-location"), span);
    assert.notEqual(span.getAttribute("data-hyperclick-revision"), revision);
    await getSuggestionForElement(span).callback();
    assert.equal(second.mock.callCount(), 1);
    await previous.callback();
    assert.equal(first.mock.callCount(), 0);
  });

  it("does not reuse a suggestion after source edits or source-editor destruction", async (t) => {
    let code = "work()";
    let destroyed = false;
    const editor = sourceEditor(() => code, { isDestroyed: () => destroyed });
    const snapshot = captureSource(editor, code, 0);
    const open = t.mock.method(lumine.workspace, "open", () => {});
    view = new Traceback({
      output: { traceback: ["Cell In[1], line 1", "RuntimeError: failed"] },
      resolveTracebackFrame: (frame) => sourceLink(snapshot, frame),
    });
    document.body.appendChild(view.element);
    const span = view.element.querySelector(".traceback-location");
    const suggestion = getSuggestionForElement(span);
    code = "other_file()";
    assert.equal(suggestion.isCurrent(), false);
    await suggestion.callback();
    assert.equal(open.mock.callCount(), 0);
    code = "work()";
    destroyed = true;
    assert.equal(getSuggestionForElement(span), null);
    await suggestion.callback();
    assert.equal(open.mock.callCount(), 0);
  });

  it("rejects retained callbacks after kernel generation changes, disconnects and view destruction", async (t) => {
    const open = t.mock.fn();
    const kernel = {
      executionState: "idle",
      generation: 1,
      connectionState: "ready",
      isDestroyed: () => false,
      capabilities: { localSource: true },
    };
    view = new Traceback({
      output: { traceback: ["Cell In[1], line 1"] },
      kernel,
      resolveTracebackFrame: () => ({ open }),
    });
    document.body.appendChild(view.element);
    const span = view.element.querySelector(".traceback-location");
    const suggestion = getSuggestionForElement(span);
    kernel.generation++;
    assert.equal(suggestion.isCurrent(), false);
    await suggestion.callback();
    kernel.generation = 1;
    kernel.connectionState = "recovering";
    assert.equal(getSuggestionForElement(span), null);
    await suggestion.callback();
    view.destroy();
    view = null;
    assert.equal(suggestion.isCurrent(), false);
    await suggestion.callback();
    assert.equal(open.mock.callCount(), 0);
  });

  it("rejects changed raw output or span text even when the component has not been patched yet", async (t) => {
    const open = t.mock.fn();
    const output = { traceback: ["Cell In[1], line 1"] };
    view = new Traceback({ output, resolveTracebackFrame: () => ({ open }) });
    document.body.appendChild(view.element);
    const span = view.element.querySelector(".traceback-location");
    const suggestion = getSuggestionForElement(span);
    output.traceback[0] = "Cell In[2], line 1";
    assert.equal(suggestion.isCurrent(), false);
    await suggestion.callback();
    output.traceback[0] = "Cell In[1], line 1";
    span.textContent = "File another.py:1";
    assert.equal(suggestion.isCurrent(), false);
    await suggestion.callback();
    assert.equal(open.mock.callCount(), 0);
  });
});
