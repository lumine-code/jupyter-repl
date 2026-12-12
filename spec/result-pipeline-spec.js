describe("the shared result pipeline", () => {
  let result, editor, markers, kernel, session, previousDefault, previousResizeObserver;

  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    result = require("../lib/result");
    const OutputStore = require("../lib/store/output");
    const MarkerStore = require("../lib/store/markers");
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
      setLastOutputStore: jasmine.createSpy("setLastOutputStore"),
      onDidChangeExecutionState: () => new (require("lumine").Disposable)(),
      execute: jasmine.createSpy("execute").and.callFake((_code, receive) => {
        kernel.receive = receive;
      }),
    };
    session = require("./helpers/session").wrapSession(kernel);
    // Dock opening is independent of delivery; this spec owns no dock item.
    spyOn(lumine.workspace, "showDockItem");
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
    const OutputArea = require("../lib/components/output-area");
    const component = new OutputArea({
      store: {
        kernel,
        onDidChangeCurrentKernel: () => ({ dispose() {} }),
      },
    });
    const pendingStatus = () => component.element.querySelector(".dock-loading[role=status]");
    const controller = new AbortController();
    try {
      expect(component.element.textContent).toBe("No output to display");
      const first = result.createKernelResultAsync(kernel, "first()", null, {
        signal: controller.signal,
      });
      const second = result.createKernelResultAsync(kernel, "second()");
      etch.updateSync(component);
      expect(pendingStatus().textContent).toBe("Waiting for output…");

      controller.abort();
      expect((await first).status).toBe("cancelled");
      etch.updateSync(component);
      expect(pendingStatus()).toBeTruthy();

      kernel.receive({ data: "ok", stream: "status" });
      kernel.receive({ output_type: "status", execution_state: "idle" });
      expect((await second).status).toBe("ok");
      etch.updateSync(component);
      expect(pendingStatus()).toBeNull();
      expect(component.element.textContent).toBe("No output to display");
    } finally {
      component.destroy();
    }
  });

  it("shows the first output before a run settles and keeps that output during the next run", async () => {
    const etch = require("@lumine-code/etch");
    const OutputArea = require("../lib/components/output-area");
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
      expect(component.element.textContent).toContain("Result already here");
      expect(component.element.querySelector(".dock-loading")).toBeNull();
      controller.abort();
      await first;

      const closing = new AbortController();
      const next = result.createKernelResultAsync(kernel, "next()", null, {
        signal: closing.signal,
      });
      etch.updateSync(component);
      expect(component.element.textContent).toContain("Result already here");
      expect(component.element.querySelector(".dock-loading")).toBeNull();
      closing.abort();
      await next;
    } finally {
      component.destroy();
    }
  });

  it("does not enter a pending state for blank code, Markdown, or a request that throws", async () => {
    const context = { editor, markers, kernel };
    for (const [code, cellType] of [
      [" ", "code"],
      ["# Heading", "markdown"],
    ]) {
      expect((await result.createResultAsync(context, { code, cellType, row: 0 })).status).toBe(
        "ok",
      );
      expect(kernel.outputStore.hasPendingRuns).toBeFalse();
    }
    expect(kernel.execute).not.toHaveBeenCalled();

    spyOn(session, "request").and.throwError("request failed");
    await expectAsync(
      result.createResultAsync(context, { code: "value()", cellType: "code", row: 0 }),
    ).toBeRejectedWithError("request failed");
    expect(kernel.outputStore.hasPendingRuns).toBeFalse();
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

      expect(view.outputStore.outputs).toEqual([]);
      expect(kernel.outputStore.outputs[0].text).toBe("one two three");
      expect(view.getActionOutputs()[0]).toBe(kernel.outputStore.outputs[0]);
      expect(view.component.props.showResult).toBe(false);
      expect(kernel.setLastOutputStore).toHaveBeenCalledWith(kernel.outputStore);
      expect(messages.map((message) => message.text)).toEqual(["one ", "two ", "three"]);
      if (completion)
        expect(await completion).toEqual(
          jasmine.objectContaining({ status: "ok", success: true, durationMs: null }),
        );
    });

    it(`${method} renders markdown inline without sending code to the kernel`, async () => {
      const completion = result[method](
        { editor, markers, kernel },
        { code: "# Heading", row: 0, cellType: "markdown" },
      );
      const [view] = markers.markers.values();
      expect(view.outputStore.outputs[0].data).toEqual({ "text/markdown": "# Heading" });
      expect(view.outputStore.status).toBe("ok");
      expect(view.component.props.showResult).toBe(true);
      expect(kernel.outputStore.outputs.length).toBe(0);
      expect(kernel.execute).not.toHaveBeenCalled();
      if (completion)
        expect(await completion).toEqual(
          jasmine.objectContaining({ status: "ok", success: true, durationMs: null }),
        );
    });

    it(`${method} preserves the producing kernel and traceback source on copied outputs`, async () => {
      const { renderOptionsForOutput } = require("../lib/traceback-context");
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
        expect(options.kernel).toBe(session);
        expect(
          options.resolveTracebackFrame({ filename: "<string>", line: 1, sourceLine: "value()" }),
        ).toBeTruthy();
      }
      expect(output._id).toBeUndefined();
      if (completion) expect((await completion).success).toBe(false);
    });
  }

  it("uses inline output when the retained output area is hidden", () => {
    const pane = require("../lib/main").getOutputPane();
    const dock = lumine.workspace.getRightDock();
    dock.getActivePane().addItem(pane);
    dock.hide();
    lumine.config.set("jupyter-repl.outputAreaDefault", false);

    try {
      result.createResult(
        { editor, markers, kernel },
        { code: "value()", row: 0, cellType: "code" },
      );
      expect(kernel.setLastOutputStore).not.toHaveBeenCalledWith(kernel.outputStore);
      expect(lumine.workspace.showDockItem).not.toHaveBeenCalled();
      expect(dock.getPaneItems()).toContain(pane);
    } finally {
      pane.destroy();
    }
  });

  it("leaves a dock hidden between cells while retaining the batch output store", async () => {
    const workspace = lumine.workspace;
    const pane = require("../lib/main").getOutputPane();
    const dock = workspace.getRightDock();
    workspace.showDockItem.and.callThrough();
    editor.setText("first()\nsecond()");
    kernel.execute.and.callFake((code, receive) => {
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
      expect(outcome.success).toBeTrue();
      expect(workspace.showDockItem).toHaveBeenCalledOnceWith(pane);
      expect(dock.isContentVisible()).toBeFalse();
      expect(kernel.outputStore.outputs.map((output) => output.text)).toEqual([
        "first()",
        "second()",
      ]);
    } finally {
      pane.destroy();
    }
  });

  it("retains duration when both terminal messages arrive before execute returns", async () => {
    let now = 100;
    spyOn(Date, "now").and.callFake(() => now);
    kernel.execute.and.callFake((_code, receive) => {
      receive({ stream: "execution_count", data: 1 });
      now = 125;
      receive({ data: "ok", stream: "status" });
      receive({ output_type: "status", execution_state: "idle" });
    });
    const completion = result.createResultAsync(
      { editor, markers, kernel },
      { code: "value()", row: 0, cellType: "code" },
    );
    expect(await completion).toEqual(
      jasmine.objectContaining({ status: "ok", success: true, durationMs: 25 }),
    );
  });

  it("settles send failures and renders the error through every result sink", async () => {
    kernel.execute.and.throwError("send failed");
    const context = { editor, markers, kernel };
    const block = { code: "value()", row: 0, cellType: "code" };
    expect(() => result.createResult(context, block)).not.toThrow();
    const outcome = await result.createResultAsync(context, block);
    expect(outcome.success).toBe(false);
    expect(kernel.outputStore.hasPendingRuns).toBeFalse();
    expect(
      kernel.outputStore.outputs.some(
        (output) => output.output_type === "error" && output.evalue === "send failed",
      ),
    ).toBe(true);
    window.advanceClock(25);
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
    expect(outcome.status).toBe("unknown");
    expect(outcome.success).toBe(false);
    expect(outcome.error.ename).toBe("ExecutionOutcomeUnknown");
    expect(outcome.requestId).toMatch(/^request-/);
    expect(outcome.generation).toBe(session.generation);
  });
});
