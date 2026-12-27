const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Jupyter source budgets", () => {
  let budget;
  beforeEach(() => {
    budget = require("../../lib/execution/source-budget");
  });

  it("captures the current execution limit for individual and streamed worker requests", async (t) => {
    const manager = require("../../lib/code-manager");
    const editor = {
      getBuffer: () => ({ getLanguageMode: () => ({ asynchronousSyntax: true }) }),
      getTabLength: () => 4,
      analyzeSyntax: t.mock.fn(async () => ({ count: 0 })),
    };
    const options = { kernel: null, cellsService: null };
    lumine.config.set("jupyter-repl.maxExecutionSize", 1);
    await manager.findCodeBlockAtRow(editor, 0, options);
    lumine.config.set("jupyter-repl.maxExecutionSize", 2);
    await manager.findCodeBlocksInRange(editor, 0, 3, options);
    assert.deepEqual(
      editor.analyzeSyntax.mock.calls.map(({ arguments: [, method, params] }) => [
        method,
        params.maxSourceUnits,
      ]),
      [
        ["block", 1024 * 1024],
        ["range", 2 * 1024 * 1024],
      ],
    );
  });

  it("honours each worker request's limit before reading a selection or a line", (t) => {
    const { TextBuffer } = require("lumine");
    const { block } = require("../../lib/source-analysis/block-analysis");
    const { expression } = require("../../lib/source-analysis/hyperclick");
    const buffer = new TextBuffer({ text: "value" });
    t.after(() => buffer.destroy());
    const context = {
      getBuffer: () => buffer,
      getTextInBufferRange: t.mock.fn(() => "value"),
      lineTextForBufferRow: t.mock.fn(() => "value"),
    };
    const request = {
      method: "findCodeBlock",
      cursor: [0, 5],
      range: [
        [0, 0],
        [0, 5],
      ],
      maxSourceUnits: 4,
    };
    const tooLarge = { code: "ERR_JUPYTER_SOURCE_LIMIT", limit: 4, length: 5 };
    assert.throws(() => block(context, request), tooLarge);
    assert.throws(() => expression(context, request), tooLarge);
    assert.equal(context.getTextInBufferRange.mock.callCount(), 0);
    assert.equal(context.lineTextForBufferRow.mock.callCount(), 0);
    assert.equal(block(context, { ...request, maxSourceUnits: 5 }).code, "value");
    assert.equal(expression(context, { ...request, maxSourceUnits: 5 }), "value");
  });

  it("checks adapter snapshot length before requesting its legacy string", (testContext) => {
    const source = {
      length: 512 * 1024 * 1024,
      toString: testContext.mock.fn(() => {
        throw new Error("must not read");
      }),
    };
    const target = { sourceSnapshot: source };
    Object.defineProperty(target, "source", {
      get() {
        throw new Error("legacy getter");
      },
    });
    assert.throws(
      () => budget.readTargetSource(target),
      (error) => error instanceof Error && /Execution source exceeds/.test(error.message),
    );
    assert.equal(source.toString.mock.callCount(), 0);
    const text = "a😀\r\ne\u0301";
    assert.equal(
      budget.readTargetSource({ sourceSnapshot: { length: text.length, toString: () => text } }),
      text,
    );
  });

  it("checks selected-range metadata before reading an oversized source", (testContext) => {
    const editor = {
      getBuffer: () => ({
        clipPosition: (point) => ({ row: point[0], column: point[1] }),
        characterIndexForPosition: (point) => point.column,
      }),
      getTextInBufferRange: testContext.mock.fn(() => {
        throw new Error("must not read");
      }),
    };
    assert.throws(
      () =>
        budget.readRange(editor, [
          [0, 0],
          [0, 512 * 1024 * 1024],
        ]),
      (error) => error instanceof Error && /Execution source exceeds/.test(error.message),
    );
    assert.throws(
      () =>
        budget.readRange(editor, [
          [0, 512 * 1024 * 1024],
          [0, 0],
        ]),
      (error) => error instanceof Error && /Execution source exceeds/.test(error.message),
    );
    assert.equal(editor.getTextInBufferRange.mock.callCount(), 0);
  });

  it("finds the comment syntax column beyond a chunk without reading the whole row", (testContext) => {
    const { TextBuffer } = require("lumine");
    const parts = [" ".repeat(4096), "\t\u00a0code".padEnd(4096, "x")];
    const buffer = new TextBuffer({ text: "\n\n\n" + parts.join("") });
    const editor = {
      getBuffer: () => buffer,
      lineTextForBufferRow: testContext.mock.fn(() => {
        throw new Error("must not read");
      }),
    };
    try {
      const read = testContext.mock.method(buffer, "getTextInRange");
      assert.equal(budget.readLineStart(editor, 3).column, 4098);
      assert.deepEqual(globalThis.callArgs(read), [
        [
          [
            [3, 0],
            [3, 4096],
          ],
        ],
      ]);
    } finally {
      buffer.destroy();
    }
  });

  it("skips giant blank lines and leading indentation through the snapshot index", (testContext) => {
    const { TextBuffer } = require("lumine");
    let blank = TextBuffer.createTextSnapshot(" \t".repeat(16384));
    while (blank.canMaterialize()) blank = blank.replace(blank.length, blank.length, blank);
    let document = blank.replace(blank.length, blank.length, "\r\n");
    document = document.replace(document.length, document.length, blank);
    document = document.replace(document.length, document.length, "\u00a0print()");
    const buffer = new TextBuffer({ text: document });
    const editor = { getBuffer: () => buffer };
    try {
      const read = testContext.mock.method(buffer, "getTextInRange");
      const probe = testContext.mock.method(
        Object.getPrototypeOf(document),
        "trailingHorizontalWhitespace",
      );
      assert.equal(budget.readLineStart(editor, 0).column, -1);
      assert.equal(budget.readLineStart(editor, 1).column, blank.length + 1);
      assert.equal(read.mock.callCount(), 2);
      assert.ok(probe.mock.callCount() < 100);
    } finally {
      buffer.destroy();
    }
  });

  it("rejects oversized direct kernel requests before registering or sending work", () => {
    const Kernel = require("../../lib/kernel");
    const receiver = { _nextExecutionToken: 0, firstMiddlewareAdapter: {} };
    for (const operation of ["execute", "complete", "inspect"])
      assert.throws(
        () => Kernel.prototype[operation].call(receiver, { length: 512 * 1024 * 1024 }),
        (error) => error instanceof Error && /Execution source exceeds/.test(error.message),
      );
    assert.equal(receiver._nextExecutionToken, 0);
  });

  it("bounds escaped JSON and the aggregate multipart frame before serialization", () => {
    assert.throws(
      () => budget.serializeMessage({ code: "\u0000".repeat(1000) }, { units: 0, limit: 100 }),
      (error) => error instanceof Error && /JSON transport budget/.test(error.message),
    );
    const shared = { units: 0, limit: 400 };
    assert.equal(
      JSON.parse(budget.serializeMessage({ code: "a".repeat(30) }, shared)).code,
      "a".repeat(30),
    );
    assert.throws(
      () => budget.serializeMessage({ code: "b".repeat(30) }, shared),
      (error) => error instanceof Error && /JSON transport budget/.test(error.message),
    );
    assert.throws(
      () => budget.assertIncomingFrames([{ byteLength: 512 * 1024 * 1024 }]),
      (error) => error instanceof Error && /Incoming Jupyter JSON/.test(error.message),
    );
  });

  it("captures only executed traceback rows in a much larger document", (testContext) => {
    const { TextBuffer } = require("lumine");
    const buffer = new TextBuffer({ text: "x".repeat(2 * 1024 * 1024) + "\nwork()" });
    const editor = {
      getBuffer: () => buffer,
      getText: testContext.mock.fn(() => {
        throw new Error("must not read");
      }),
      getGrammar: () => ({ scopeName: "source.python" }),
    };
    try {
      const { captureSource, rangeFor } = require("../../lib/traceback/traceback-context");
      const snapshot = captureSource(editor, "work()", 1);
      assert.deepEqual(snapshot.lines, ["work()"]);
      assert.deepEqual(rangeFor(snapshot, { line: 1, column: 0 }), [
        [1, 0],
        [1, 0],
      ]);
      assert.equal(editor.getText.mock.callCount(), 0);
      buffer.insert([1, 0], "changed ");
      assert.equal(rangeFor(snapshot, { line: 1 }), null);
    } finally {
      buffer.destroy();
    }
  });
});
