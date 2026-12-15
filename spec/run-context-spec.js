const path = require("node:path");

describe("run command context", () => {
  let main, store, result, first, second, firstKernel, secondKernel, cells;

  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    jasmine.attachToDOM(lumine.views.getView(lumine.workspace));
    const pack = await lumine.packages.activatePackage(path.resolve(__dirname, ".."));
    main = pack.mainModule;
    store = require("../lib/store");
    result = require("../lib/result");
    first = await lumine.workspace.open();
    first.setText("first()\nnext()\nlast()");
    first.setCursorBufferPosition([0, 0]);
    second = await lumine.workspace.open();
    second.setText("other()");
    second.setCursorBufferPosition([0, 0]);
    firstKernel = kernel();
    secondKernel = kernel();
    store.kernelMapping.set(
      `Unsaved Editor ${first.id}`,
      new Map([[first.getGrammar().name, firstKernel]]),
    );
    store.kernelMapping.set(
      `Unsaved Editor ${second.id}`,
      new Map([[second.getGrammar().name, secondKernel]]),
    );
    activate(first);
  });

  afterEach(async () => {
    cells?.dispose();
    cells = null;
    await lumine.packages.deactivatePackage("jupyter-repl");
    first.destroy();
    second.destroy();
  });

  function kernel() {
    return { outputStore: { clear: jasmine.createSpy("clear output") } };
  }

  function activate(editor) {
    lumine.workspace.paneForItem(editor).activateItem(editor);
    editor.element.focus();
    store.updateEditor(editor);
    store.updateActivePaneItem(editor);
  }

  function pendingRestart() {
    let resume;
    firstKernel.restart = () =>
      new Promise((resolve) => {
        resume = () => {
          resolve(true);
        };
      });
    return () => resume();
  }

  const step = () => lumine.commands.dispatch(first.element, "jupyter-repl:move-down-and-run");

  it("steps across complete statements and blank rows and keeps the failed target selected for retry", async () => {
    const text = "a = [\n  1,\n]\n\nb = [\n  2,\n]\nlast()\n\n";
    first.setText(text);
    first.setCursorBufferPosition([0, 0]);
    const single = spyOn(result, "createResultAsync").and.resolveTo({
      status: "error",
      success: false,
    });
    const [receipt] = await step();
    expect((await receipt.done).status).toBe("error");
    expect(first.getCursorBufferPosition().toArray()).toEqual([4, 0]);
    expect(single.calls.first().args[1].code).toBe("b = [\n  2,\n]");
    await step();
    expect(first.getCursorBufferPosition().toArray()).toEqual([7, 0]);
    await step();
    expect(single.calls.allArgs().map(([, block]) => block.code)).toEqual([
      "b = [\n  2,\n]",
      "last()",
    ]);
    expect(first.getCursorBufferPosition().toArray()).toEqual([7, 0]);
    expect(first.getText()).toBe(text);
  });

  it("steps once after the bottom selection and never reruns the final line", async () => {
    first.setSelectedBufferRanges([
      [
        [1, 0],
        [2, 0],
      ],
      [
        [0, 0],
        [0, 3],
      ],
    ]);
    const single = spyOn(result, "createResultAsync").and.resolveTo({
      status: "ok",
      success: true,
    });
    await step();
    expect(first.getCursorBufferPosition().toArray()).toEqual([2, 0]);
    await step();
    expect(single.calls.count()).toBe(1);
    expect(single.calls.first().args[1].code).toBe("last()");
    expect(first.getText()).toBe("first()\nnext()\nlast()");
  });

  it("does not override a cursor change while resolving the destination", async () => {
    const held = Promise.withResolvers();
    const ready = Promise.withResolvers();
    const single = spyOn(result, "createResultAsync");
    spyOn(require("../lib/code-manager"), "findCodeBlockAtRow").and.callFake((_editor, row) => {
      if (row === 0) return { code: "first()", row: 0 };
      ready.resolve();
      return held.promise;
    });
    const pending = step();
    await ready.promise;
    first.setCursorBufferPosition([2, 2]);
    held.resolve({ code: "next()", row: 1 });
    await pending;
    expect(first.getCursorBufferPosition().toArray()).toEqual([2, 2]);
    expect(single).not.toHaveBeenCalled();
  });

  it("runs the dispatch editor without switching the active editor", async () => {
    activate(second);
    const single = spyOn(result, "createResultAsync").and.resolveTo({
      status: "ok",
      success: true,
      durationMs: null,
    });
    const receipt = await main.run(false, { target: first.element });
    expect((await receipt.done).status).toBe("ok");
    const [context, block] = single.calls.mostRecent().args;
    expect(context.editor).toBe(first);
    expect(context.kernel).toBe(firstKernel);
    expect(block.code).toBe("first()");
    expect(store.editor).toBe(second);
    expect(store.activePaneItem).toBe(second);
  });

  it("retains the dispatch context while cell preparation waits", async () => {
    let finish;
    first.setSelectedBufferRange([
      [0, 0],
      [0, 7],
    ]);
    cells = main.consumeJupyterCells({
      getCellDescriptors: () => [],
      getExecutionBlocks: () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    });
    const single = spyOn(result, "createResultAsync").and.resolveTo({
      status: "ok",
      success: true,
      durationMs: null,
    });
    const pending = main.run(false, { target: first.element });
    for (let pass = 0; pass < 5 && !finish; pass++) await Promise.resolve();
    expect(finish).toBeDefined();
    activate(second);
    finish([{ code: "first()", row: 0, cellType: "code" }]);
    const receipt = await pending;
    expect((await receipt.done).status).toBe("ok");
    expect(single.calls.mostRecent().args[0].editor).toBe(first);
    expect(single.calls.mostRecent().args[0].kernel).toBe(firstKernel);
    expect(store.editor).toBe(second);
  });

  it("keeps its editor and above range when a restart outlives a pane switch", async () => {
    first.setCursorBufferPosition([1, 0]);
    const resume = pendingRestart();
    const batch = spyOn(result, "createResultBatch").and.resolveTo({ status: "ok", success: true });
    const [receipt] = await lumine.commands.dispatch(
      first.element,
      "jupyter-repl:recalculate-all-above-inline",
    );
    expect(firstKernel.outputStore.clear).toHaveBeenCalled();
    first.setCursorBufferPosition([2, 0]);
    activate(second);
    resume();
    expect((await receipt.done).status).toBe("ok");
    const [context, blocks] = batch.calls.mostRecent().args;
    expect(context.editor).toBe(first);
    expect(context.kernel).toBe(firstKernel);
    expect(blocks.map((block) => block.code)).toEqual(["first()", "next()"]);
    expect(secondKernel.outputStore.clear).not.toHaveBeenCalled();
  });

  it("abandons the whole batch when a secondary selection changes during preparation", async () => {
    first.setSelectedBufferRanges([
      [
        [0, 0],
        [0, 7],
      ],
      [
        [1, 0],
        [1, 6],
      ],
    ]);
    const cursor = first.getCursorBufferPosition();
    const prepared = Promise.withResolvers();
    const started = Promise.withResolvers();
    const plan = jasmine.createSpy("prepare selection").and.callFake(() => {
      started.resolve();
      return prepared.promise;
    });
    cells = main.consumeJupyterCells({ getCellDescriptors: () => [], getExecutionBlocks: plan });
    const single = spyOn(result, "createResultAsync");
    const batch = spyOn(result, "createResultBatch");

    const pending = main.run(false, { target: first.element });
    await started.promise;
    first.getSelections()[0].setBufferRange([
      [0, 1],
      [0, 7],
    ]);
    expect(first.getCursorBufferPosition().isEqual(cursor)).toBeTrue();
    prepared.resolve([{ code: "first()", row: 0, cellType: "code" }]);
    await pending;
    expect(plan).toHaveBeenCalledTimes(1);
    expect(single).not.toHaveBeenCalled();
    expect(batch).not.toHaveBeenCalled();
  });

  it("prepares ordered selections once and allows run-and-move-down to move the cursor", async () => {
    first.setSelectedBufferRanges([
      [
        [0, 0],
        [0, 7],
      ],
      [
        [1, 0],
        [1, 6],
      ],
    ]);
    const capture = spyOn(first, "captureSelectionState").and.callThrough();
    const batch = spyOn(result, "createResultBatch").and.resolveTo({ status: "ok", success: true });
    const receipt = await main.run(true, { target: first.element });
    expect((await receipt.done).status).toBe("ok");
    expect(batch.calls.first().args[1].map(({ code }) => code)).toEqual(["first()", "next()"]);
    expect(first.getCursorBufferPosition().toArray()).toEqual([2, 0]);
    expect(capture).toHaveBeenCalledTimes(1);
  });

  it("retires a prepared run if its editor changes kernel binding", async () => {
    let finish;
    first.setSelectedBufferRange([
      [0, 0],
      [0, 7],
    ]);
    cells = main.consumeJupyterCells({
      getCellDescriptors: () => [],
      getExecutionBlocks: () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    });
    const single = spyOn(result, "createResultAsync").and.resolveTo({
      status: "ok",
      success: true,
      durationMs: null,
    });
    const pending = main.run(false, { target: first.element });
    for (let pass = 0; pass < 5 && !finish; pass++) await Promise.resolve();
    store.kernelMapping.set(
      `Unsaved Editor ${first.id}`,
      new Map([[first.getGrammar().name, secondKernel]]),
    );
    finish([{ code: "first()", row: 0, cellType: "code" }]);
    await pending;
    expect(single).not.toHaveBeenCalled();
  });

  it("keeps a kernel-less request and its saved path when preparation outlives a pane switch", async () => {
    let finish;
    store.kernelMapping.delete(`Unsaved Editor ${first.id}`);
    spyOnProperty(store, "kernel", "get").and.returnValue(undefined);
    first.setSelectedBufferRange([
      [0, 0],
      [0, 7],
    ]);
    cells = main.consumeJupyterCells({
      getCellDescriptors: () => [],
      getExecutionBlocks: () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    });
    const start = spyOn(require("../lib/kernel-manager").KernelManager.prototype, "startKernelFor");
    const pending = main.run(false, { target: first.element });
    for (let pass = 0; pass < 5 && !finish; pass++) await Promise.resolve();
    spyOn(first, "getPath").and.returnValue(path.join(process.cwd(), "saved-request.txt"));
    activate(second);
    finish([{ code: "first()", row: 0, cellType: "code" }]);
    await pending;
    expect(start).toHaveBeenCalled();
    expect(start.calls.mostRecent().args[1]).toBe(first);
    expect(start.calls.mostRecent().args[2]).toBe(first.getPath());
  });

  it("retires a renamed source even when the sticky kernel binding stays the same", async () => {
    const file = spyOn(first, "getPath").and.returnValue(path.join(process.cwd(), "original.txt"));
    spyOnProperty(store, "kernel", "get").and.returnValue(firstKernel);
    first.setSelectedBufferRange([
      [0, 0],
      [0, 7],
    ]);
    const started = Promise.withResolvers();
    const held = Promise.withResolvers();
    cells = main.consumeJupyterCells({
      getCellDescriptors: () => [],
      getExecutionBlocks: () => {
        started.resolve();
        return held.promise;
      },
    });
    const run = spyOn(result, "createResultAsync");
    const pending = main.run(false, { target: first.element });
    await started.promise;
    file.and.returnValue(path.join(process.cwd(), "renamed.txt"));
    held.resolve([{ code: "first()", row: 0, cellType: "code" }]);
    await pending;
    expect(run).not.toHaveBeenCalled();
  });

  it("retires a recalculation when its source changes during restart", async () => {
    const resume = pendingRestart();
    const batch = spyOn(result, "createResultBatch");
    const single = spyOn(result, "createResultAsync").and.resolveTo({
      status: "ok",
      success: true,
      durationMs: null,
    });
    const [receipt] = await lumine.commands.dispatch(
      first.element,
      "jupyter-repl:recalculate-all-inline",
    );
    first.setText("new_source()");
    resume();
    expect((await receipt.done).status).toBe("cancelled");
    expect(batch).not.toHaveBeenCalled();
    expect(single).not.toHaveBeenCalled();
  });

  it("does not resume a recalculation after package deactivation", async () => {
    const resume = pendingRestart();
    const batch = spyOn(result, "createResultBatch");
    const [receipt] = await lumine.commands.dispatch(
      first.element,
      "jupyter-repl:recalculate-all-inline",
    );
    await lumine.packages.deactivatePackage("jupyter-repl");
    resume();
    expect((await receipt.done).status).toBe("unavailable");
    expect(batch).not.toHaveBeenCalled();
  });

  it("cancels a captured recalculation if its source editor changes kernel during restart", async () => {
    const resume = pendingRestart();
    const batch = spyOn(result, "createResultBatch").and.resolveTo({ status: "ok", success: true });
    const [receipt] = await lumine.commands.dispatch(
      first.element,
      "jupyter-repl:recalculate-all-inline",
    );
    store.kernelMapping.set(
      `Unsaved Editor ${first.id}`,
      new Map([[first.getGrammar().name, secondKernel]]),
    );
    resume();
    expect((await receipt.done).status).toBe("cancelled");
    expect(batch).not.toHaveBeenCalled();
  });
});
