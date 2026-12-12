describe("Jupyter source budgets", () => {
  let budget;
  beforeEach(() => {
    budget = require("../lib/source-budget");
  });

  it("checks adapter snapshot length before requesting its legacy string", () => {
    const source = {
      length: 512 * 1024 * 1024,
      toString: jasmine.createSpy("large source").and.throwError("must not read"),
    };
    const target = { sourceSnapshot: source };
    Object.defineProperty(target, "source", {
      get() {
        throw new Error("legacy getter");
      },
    });
    expect(() => budget.readTargetSource(target)).toThrowError(/Execution source exceeds/);
    expect(source.toString).not.toHaveBeenCalled();
    const text = "a😀\r\ne\u0301";
    expect(
      budget.readTargetSource({ sourceSnapshot: { length: text.length, toString: () => text } }),
    ).toBe(text);
  });

  it("checks selected-range metadata before reading an oversized source", () => {
    const editor = {
      getBuffer: () => ({
        clipPosition: (point) => ({ row: point[0], column: point[1] }),
        characterIndexForPosition: (point) => point.column,
      }),
      getTextInBufferRange: jasmine.createSpy("full range").and.throwError("must not read"),
    };
    expect(() =>
      budget.readRange(editor, [
        [0, 0],
        [0, 512 * 1024 * 1024],
      ]),
    ).toThrowError(/Execution source exceeds/);
    expect(() =>
      budget.readRange(editor, [
        [0, 512 * 1024 * 1024],
        [0, 0],
      ]),
    ).toThrowError(/Execution source exceeds/);
    expect(editor.getTextInBufferRange).not.toHaveBeenCalled();
  });

  it("finds the comment syntax column beyond a chunk without reading the whole row", () => {
    const { TextBuffer } = require("lumine");
    const parts = [" ".repeat(4096), "\t\u00a0code".padEnd(4096, "x")];
    const buffer = new TextBuffer({ text: "\n\n\n" + parts.join("") });
    const editor = {
      getBuffer: () => buffer,
      lineTextForBufferRow: jasmine.createSpy("full line").and.throwError("must not read"),
    };
    try {
      const read = spyOn(buffer, "getTextInRange").and.callThrough();
      expect(budget.readLineStart(editor, 3).column).toBe(4098);
      expect(read).toHaveBeenCalledOnceWith([
        [3, 0],
        [3, 4096],
      ]);
    } finally {
      buffer.destroy();
    }
  });

  it("skips giant blank lines and leading indentation through the snapshot index", () => {
    const { TextBuffer } = require("lumine");
    let blank = TextBuffer.createTextSnapshot(" \t".repeat(16384));
    while (blank.canMaterialize()) blank = blank.replace(blank.length, blank.length, blank);
    let document = blank.replace(blank.length, blank.length, "\r\n");
    document = document.replace(document.length, document.length, blank);
    document = document.replace(document.length, document.length, "\u00a0print()");
    const buffer = new TextBuffer({ text: document });
    const editor = { getBuffer: () => buffer };
    try {
      const read = spyOn(buffer, "getTextInRange").and.callThrough();
      const probe = spyOn(
        Object.getPrototypeOf(document),
        "trailingHorizontalWhitespace",
      ).and.callThrough();
      expect(budget.readLineStart(editor, 0).column).toBe(-1);
      expect(budget.readLineStart(editor, 1).column).toBe(blank.length + 1);
      expect(read.calls.count()).toBe(2);
      expect(probe.calls.count()).toBeLessThan(100);
    } finally {
      buffer.destroy();
    }
  });

  it("rejects oversized direct kernel requests before registering or sending work", () => {
    const Kernel = require("../lib/kernel");
    const receiver = { _nextExecutionToken: 0, firstMiddlewareAdapter: {} };
    for (const operation of ["execute", "complete", "inspect"])
      expect(() =>
        Kernel.prototype[operation].call(receiver, { length: 512 * 1024 * 1024 }),
      ).toThrowError(/Execution source exceeds/);
    expect(receiver._nextExecutionToken).toBe(0);
  });

  it("bounds escaped JSON and the aggregate multipart frame before serialization", () => {
    expect(() =>
      budget.serializeMessage({ code: "\u0000".repeat(1000) }, { units: 0, limit: 100 }),
    ).toThrowError(/JSON transport budget/);
    const shared = { units: 0, limit: 400 };
    expect(JSON.parse(budget.serializeMessage({ code: "a".repeat(30) }, shared)).code).toBe(
      "a".repeat(30),
    );
    expect(() => budget.serializeMessage({ code: "b".repeat(30) }, shared)).toThrowError(
      /JSON transport budget/,
    );
    expect(() => budget.assertIncomingFrames([{ byteLength: 512 * 1024 * 1024 }])).toThrowError(
      /Incoming Jupyter JSON/,
    );
  });

  it("captures only executed traceback rows in a much larger document", () => {
    const { TextBuffer } = require("lumine");
    const buffer = new TextBuffer({ text: "x".repeat(2 * 1024 * 1024) + "\nwork()" });
    const editor = {
      getBuffer: () => buffer,
      getText: jasmine.createSpy("full source").and.throwError("must not read"),
      getGrammar: () => ({ scopeName: "source.python" }),
    };
    try {
      const { captureSource, rangeFor } = require("../lib/traceback-context");
      const snapshot = captureSource(editor, "work()", 1);
      expect(snapshot.lines).toEqual(["work()"]);
      expect(rangeFor(snapshot, { line: 1, column: 0 })).toEqual([
        [1, 0],
        [1, 0],
      ]);
      expect(editor.getText).not.toHaveBeenCalled();
      buffer.insert([1, 0], "changed ");
      expect(rangeFor(snapshot, { line: 1 })).toBeNull();
    } finally {
      buffer.destroy();
    }
  });
});
