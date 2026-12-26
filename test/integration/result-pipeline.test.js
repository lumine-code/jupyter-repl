const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
describe("the shared result pipeline", () => {
  let result, editor, markers, kernel, session, previousDefault, previousResizeObserver;

  beforeEach(async (t) => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    result = require("../../lib/result");
    const OutputStore = require("../../lib/store/output");
    const MarkerStore = require("../../lib/store/markers");
    previousDefault = lumine.config.get("jupyter-repl.outputAreaDefault");
    previousResizeObserver = global.ResizeObserver;
    global.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    lumine.config.set("jupyter-repl.outputAreaDefault", true);
    editor = await lumine.workspace.open();
    editor.setText("value()");
    markers = new MarkerStore();
    kernel = {
      outputStore: new OutputStore(),
      setLastOutputStore: t.mock.fn(),
      onDidChangeExecutionState: () => new (require("lumine").Disposable)(),
      execute: t.mock.fn((_code, receive) => {
        kernel.receive = receive;
      }),
    };
    session = require("../helpers/session").wrapSession(kernel);
    // Dock opening is independent of delivery; this spec owns no dock item.
    t.mock.method(lumine.workspace, "showDockItem", () => {});
  });

  afterEach(() => {
    try {
      markers.clear();
    } finally {
      try {
        editor.destroy();
      } finally {
        lumine.config.set("jupyter-repl.outputAreaDefault", previousDefault);
        global.ResizeObserver = previousResizeObserver;
      }
    }
  });

  it("shows loading for an empty dock until all pending runs finish or cancel", async () => {
    const etch = require("@lumine-code/etch");
    const OutputArea = require("../../lib/components/output-area");
    const component = new OutputArea({
      store: {
        kernel,
        onDidChangeCurrentKernel: () => ({ dispose() {} }),
      },
    });
    const pendingStatus = () => component.element.querySelector(".dock-loading[role=status]");
    const controller = new AbortController();
    try {
      assert.equal(component.element.textContent, "No output to display");
      const first = result.createKernelResultAsync(kernel, "first()", null, {
        signal: controller.signal,
      });
      const second = result.createKernelResultAsync(kernel, "second()");
      etch.updateSync(component);
      assert.equal(pendingStatus().textContent, "Waiting for output…");

      controller.abort();
      assert.equal((await first).status, "cancelled");
      etch.updateSync(component);
      assert.ok(pendingStatus());

      kernel.receive({ data: "ok", stream: "status" });
      kernel.receive({ output_type: "status", execution_state: "idle" });
      assert.equal((await second).status, "ok");
      etch.updateSync(component);
      assert.equal(pendingStatus(), null);
      assert.equal(component.element.textContent, "No output to display");
    } finally {
      component.destroy();
    }
  });

  it("shows the first output before a run settles and keeps that output during the next run", async () => {
    const etch = require("@lumine-code/etch");
    const OutputArea = require("../../lib/components/output-area");
    const component = new OutputArea({
      store: {
        kernel,
        onDidChangeCurrentKernel: () => ({ dispose() {} }),
      },
    });
    const controller = new AbortController();
    try {
      const first = result.createKernelResultAsync(kernel, "first()", null, {
        signal: controller.signal,
      });
      await Promise.resolve();
      kernel.receive({ output_type: "stream", name: "stdout", text: "Result already here" });
      etch.updateSync(component);
      assert.ok(component.element.textContent.includes("Result already here"));
      assert.equal(component.element.querySelector(".dock-loading"), null);
      controller.abort();
      await first;

      const closing = new AbortController();
      const next = result.createKernelResultAsync(kernel, "next()", null, {
        signal: closing.signal,
      });
      etch.updateSync(component);
      assert.ok(component.element.textContent.includes("Result already here"));
      assert.equal(component.element.querySelector(".dock-loading"), null);
      closing.abort();
      await next;
    } finally {
      component.destroy();
    }
  });

  it("does not enter a pending state for blank code, Markdown, or a request that throws", async (t) => {
    const context = { editor, markers, kernel };
    for (const [code, cellType] of [
      [" ", "code"],
      ["# Heading", "markdown"],
    ]) {
      assert.equal(
        (await result.createResultAsync(context, { code, cellType, row: 0 })).status,
        "ok",
      );
      assert.equal(kernel.outputStore.hasPendingRuns, false);
    }
    assert.equal(kernel.execute.mock.callCount(), 0);

    t.mock.method(session, "request", () => {
      throw new Error("request failed");
    });
    await assert.rejects(
      result.createResultAsync(context, { code: "value()", cellType: "code", row: 0 }),
      (error) => error instanceof Error && error.message === "request failed",
    );
    assert.equal(kernel.outputStore.hasPendingRuns, false);
  });

  for (const method of ["createResult", "createResultAsync"]) {
    it(`${method} reads retained dock output from the inline status bubble`, async () => {
      const completion = result[method](
        { editor, markers, kernel },
        { code: "value()", row: 0, cellType: "code" },
      );
      const messages = ["one ", "two ", "three"].map((text) =>
        Object.freeze({ output_type: "stream", name: "stdout", text }),
      );
      await Promise.resolve();
      for (const message of messages) kernel.receive(message);
      kernel.receive({ data: "ok", stream: "status" });
      kernel.receive({ output_type: "status", execution_state: "idle" });
      await Promise.resolve();
      const [view] = markers.markers.values();

      assert.deepEqual(view.outputStore.outputs, []);
      assert.equal(kernel.outputStore.outputs[0].text, "one two three");
      assert.equal(view.getActionOutputs()[0], kernel.outputStore.outputs[0]);
      assert.equal(view.component.props.showResult, false);
      assert.ok(
        ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
          kernel.setLastOutputStore.mock.calls,
          [kernel.outputStore],
        ),
      );
      assert.deepEqual(
        messages.map((message) => message.text),
        ["one ", "two ", "three"],
      );
      if (completion)
        assert.partialDeepStrictEqual(await completion, {
          status: "ok",
          success: true,
          durationMs: null,
        });
    });

    it(`${method} renders markdown inline without sending code to the kernel`, async () => {
      const completion = result[method](
        { editor, markers, kernel },
        { code: "# Heading", row: 0, cellType: "markdown" },
      );
      const [view] = markers.markers.values();
      assert.deepEqual(view.outputStore.outputs[0].data, { "text/markdown": "# Heading" });
      assert.equal(view.outputStore.status, "ok");
      assert.equal(view.component.props.showResult, true);
      assert.ok(kernel.outputStore.outputs.length === 0);
      assert.equal(kernel.execute.mock.callCount(), 0);
      if (completion)
        assert.partialDeepStrictEqual(await completion, {
          status: "ok",
          success: true,
          durationMs: null,
        });
    });

    it(`${method} preserves the producing kernel and traceback source on copied outputs`, async () => {
      const { renderOptionsForOutput } = require("../../lib/traceback-context");
      const completion = result[method](
        { editor, markers, kernel },
        { code: "value()", row: 0, cellType: "code" },
      );
      const output = {
        output_type: "error",
        ename: "ValueError",
        evalue: "failed",
        traceback: [],
      };
      await Promise.resolve();
      kernel.receive(output);
      kernel.receive({ data: "error", stream: "status" });
      kernel.receive({ output_type: "status", execution_state: "idle" });
      await Promise.resolve();
      const [view] = markers.markers.values();
      for (const outputs of [view.getActionOutputs(), kernel.outputStore.outputs]) {
        const options = renderOptionsForOutput(outputs[0]);
        assert.equal(options.kernel, session);
        assert.ok(
          options.resolveTracebackFrame({ filename: "<string>", line: 1, sourceLine: "value()" }),
        );
      }
      assert.equal(output._id, undefined);
      if (completion) assert.equal((await completion).success, false);
    });
  }

  it("uses inline output when the retained output area is hidden", () => {
    const pane = require("../../lib/main").getOutputPane();
    const dock = lumine.workspace.getRightDock();
    dock.getActivePane().addItem(pane);
    dock.hide();
    lumine.config.set("jupyter-repl.outputAreaDefault", false);

    try {
      result.createResult(
        { editor, markers, kernel },
        { code: "value()", row: 0, cellType: "code" },
      );
      assert.ok(
        !((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
          kernel.setLastOutputStore.mock.calls,
          [kernel.outputStore],
        ),
      );
      assert.equal(lumine.workspace.showDockItem.mock.callCount(), 0);
      assert.ok(dock.getPaneItems().includes(pane));
    } finally {
      pane.destroy();
    }
  });

  it("leaves a dock hidden between cells while retaining the batch output store", async (t) => {
    const workspace = lumine.workspace;
    const pane = require("../../lib/main").getOutputPane();
    const dock = workspace.getRightDock();
    workspace.showDockItem.mock.restore();
    t.mock.method(workspace, "showDockItem");
    editor.setText("first()\nsecond()");
    kernel.execute.mock.mockImplementation((code, receive) => {
      if (code === "first()") dock.hide();
      receive({ output_type: "stream", name: "stdout", text: code });
      receive({ data: "ok", stream: "status" });
      receive({ output_type: "status", execution_state: "idle" });
    });
    try {
      const outcome = await result.createResultBatch({ editor, kernel, markers }, [
        { code: "first()", cellType: "code", row: 0 },
        { code: "second()", cellType: "code", row: 1 },
      ]);
      assert.equal(outcome.success, true);
      assert.deepEqual(
        workspace.showDockItem.mock.calls.map((call) => call.arguments),
        [[pane]],
      );
      assert.equal(dock.isContentVisible(), false);
      assert.deepEqual(
        kernel.outputStore.outputs.map((output) => output.text),
        ["first()", "second()"],
      );
    } finally {
      pane.destroy();
    }
  });

  it("retains duration when both terminal messages arrive before execute returns", async (t) => {
    let now = 100;
    t.mock.method(Date, "now", () => now);
    kernel.execute.mock.mockImplementation((_code, receive) => {
      receive({ stream: "execution_count", data: 1 });
      now = 125;
      receive({ data: "ok", stream: "status" });
      receive({ output_type: "status", execution_state: "idle" });
    });
    const completion = result.createResultAsync(
      { editor, markers, kernel },
      { code: "value()", row: 0, cellType: "code" },
    );
    assert.partialDeepStrictEqual(await completion, {
      status: "ok",
      success: true,
      durationMs: 25,
    });
  });

  it("settles send failures and renders the error through every result sink", async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });

    kernel.execute.mock.mockImplementation(() => {
      throw new Error("send failed");
    });
    const context = { editor, markers, kernel };
    const block = { code: "value()", row: 0, cellType: "code" };
    assert.doesNotThrow(() => result.createResult(context, block));
    const outcome = await result.createResultAsync(context, block);
    assert.equal(outcome.success, false);
    assert.equal(kernel.outputStore.hasPendingRuns, false);
    assert.equal(
      kernel.outputStore.outputs.some(
        (output) => output.output_type === "error" && output.evalue === "send failed",
      ),
      true,
    );
    t.mock.timers.tick(25);
  });

  it("preserves an unknown session outcome and its request identity", async () => {
    const pending = result.createResultAsync(
      { editor, markers, kernel },
      { code: "value()", row: 0, cellType: "code" },
    );
    await Promise.resolve();
    kernel.receive({
      output_type: "error",
      ename: "ExecutionOutcomeUnknown",
      evalue: "Execution may have run.",
      traceback: [],
    });
    kernel.receive({ data: "error", stream: "status" });
    kernel.receive({ output_type: "status", execution_state: "idle" });
    const outcome = await pending;
    assert.equal(outcome.status, "unknown");
    assert.equal(outcome.success, false);
    assert.equal(outcome.error.ename, "ExecutionOutcomeUnknown");
    assert.match(outcome.requestId, /^request-/);
    assert.equal(outcome.generation, session.generation);
  });
});
