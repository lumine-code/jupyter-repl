const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

describe("run command context", () => {
  let main, store, result, first, second, firstKernel, secondKernel, cells;

  beforeEach(async (t) => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
    const pack = await lumine.packages.activatePackage(path.resolve(__dirname, "../.."));
    main = pack.mainModule;
    store = require("../../lib/store");
    result = require("../../lib/result");
    first = await lumine.workspace.open();
    first.setText("first()\nnext()\nlast()");
    first.setCursorBufferPosition([0, 0]);
    second = await lumine.workspace.open();
    second.setText("other()");
    second.setCursorBufferPosition([0, 0]);
    firstKernel = kernel(t);
    secondKernel = kernel(t);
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

  function kernel(t) {
    return { outputStore: { clear: t.mock.fn() } };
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

  it("steps across complete statements and blank rows and keeps the failed target selected for retry", async (t) => {
    const text = "a = [\n  1,\n]\n\nb = [\n  2,\n]\nlast()\n\n";
    first.setText(text);
    first.setCursorBufferPosition([0, 0]);
    const single = t.mock.method(
      result,
      "createResultAsync",
      (
        (value) => () =>
          Promise.resolve(value)
      )({
        status: "error",
        success: false,
      }),
    );
    const [receipt] = await step();
    assert.equal((await receipt.done).status, "error");
    assert.deepEqual(first.getCursorBufferPosition().toArray(), [4, 0]);
    assert.equal(single.mock.calls.at(0).arguments[1].code, "b = [\n  2,\n]");
    await step();
    assert.deepEqual(first.getCursorBufferPosition().toArray(), [7, 0]);
    await step();
    assert.deepEqual(
      single.mock.calls.map((call) => call.arguments).map(([, block]) => block.code),
      ["b = [\n  2,\n]", "last()"],
    );
    assert.deepEqual(first.getCursorBufferPosition().toArray(), [7, 0]);
    assert.equal(first.getText(), text);
  });

  it("steps once after the bottom selection and never reruns the final line", async (t) => {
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
    const single = t.mock.method(
      result,
      "createResultAsync",
      (
        (value) => () =>
          Promise.resolve(value)
      )({
        status: "ok",
        success: true,
      }),
    );
    await step();
    assert.deepEqual(first.getCursorBufferPosition().toArray(), [2, 0]);
    await step();
    assert.equal(single.mock.callCount(), 1);
    assert.equal(single.mock.calls.at(0).arguments[1].code, "last()");
    assert.equal(first.getText(), "first()\nnext()\nlast()");
  });

  it("does not override a cursor change while resolving the destination", async (t) => {
    const held = Promise.withResolvers();
    const ready = Promise.withResolvers();
    const single = t.mock.method(result, "createResultAsync", () => {});
    t.mock.method(require("../../lib/code-manager"), "findCodeBlockAtRow", (_editor, row) => {
      if (row === 0) return { code: "first()", row: 0 };
      ready.resolve();
      return held.promise;
    });
    const pending = step();
    await ready.promise;
    first.setCursorBufferPosition([2, 2]);
    held.resolve({ code: "next()", row: 1 });
    await pending;
    assert.deepEqual(first.getCursorBufferPosition().toArray(), [2, 2]);
    assert.equal(single.mock.callCount(), 0);
  });

  it("runs the dispatch editor without switching the active editor", async (t) => {
    activate(second);
    const single = t.mock.method(
      result,
      "createResultAsync",
      (
        (value) => () =>
          Promise.resolve(value)
      )({
        status: "ok",
        success: true,
        durationMs: null,
      }),
    );
    const receipt = await main.run(false, { target: first.element });
    assert.equal((await receipt.done).status, "ok");
    const [context, block] = single.mock.calls.at(-1).arguments;
    assert.equal(context.editor, first);
    assert.equal(context.kernel, firstKernel);
    assert.equal(block.code, "first()");
    assert.equal(store.editor, second);
    assert.equal(store.activePaneItem, second);
  });

  it("retains the dispatch context while cell preparation waits", async (t) => {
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
    const single = t.mock.method(
      result,
      "createResultAsync",
      (
        (value) => () =>
          Promise.resolve(value)
      )({
        status: "ok",
        success: true,
        durationMs: null,
      }),
    );
    const pending = main.run(false, { target: first.element });
    for (let pass = 0; pass < 5 && !finish; pass++) await Promise.resolve();
    assert.notEqual(finish, undefined);
    activate(second);
    finish([{ code: "first()", row: 0, cellType: "code" }]);
    const receipt = await pending;
    assert.equal((await receipt.done).status, "ok");
    assert.equal(single.mock.calls.at(-1).arguments[0].editor, first);
    assert.equal(single.mock.calls.at(-1).arguments[0].kernel, firstKernel);
    assert.equal(store.editor, second);
  });

  it("keeps its editor and above range when a restart outlives a pane switch", async (t) => {
    first.setCursorBufferPosition([1, 0]);
    const resume = pendingRestart();
    const batch = t.mock.method(
      result,
      "createResultBatch",
      (
        (value) => () =>
          Promise.resolve(value)
      )({ status: "ok", success: true }),
    );
    const [receipt] = await lumine.commands.dispatch(
      first.element,
      "jupyter-repl:recalculate-all-above-inline",
    );
    assert.ok(firstKernel.outputStore.clear.mock.callCount() > 0);
    first.setCursorBufferPosition([2, 0]);
    activate(second);
    resume();
    assert.equal((await receipt.done).status, "ok");
    const [context, blocks] = batch.mock.calls.at(-1).arguments;
    assert.equal(context.editor, first);
    assert.equal(context.kernel, firstKernel);
    assert.deepEqual(
      blocks.map((block) => block.code),
      ["first()", "next()"],
    );
    assert.equal(secondKernel.outputStore.clear.mock.callCount(), 0);
  });

  it("abandons the whole batch when a secondary selection changes during preparation", async (t) => {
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
    const plan = t.mock.fn(() => {
      started.resolve();
      return prepared.promise;
    });
    cells = main.consumeJupyterCells({ getCellDescriptors: () => [], getExecutionBlocks: plan });
    const single = t.mock.method(result, "createResultAsync", () => {});
    const batch = t.mock.method(result, "createResultBatch", () => {});

    const pending = main.run(false, { target: first.element });
    await started.promise;
    first.getSelections()[0].setBufferRange([
      [0, 1],
      [0, 7],
    ]);
    assert.equal(first.getCursorBufferPosition().isEqual(cursor), true);
    prepared.resolve([{ code: "first()", row: 0, cellType: "code" }]);
    await pending;
    assert.equal(plan.mock.callCount(), 1);
    assert.equal(single.mock.callCount(), 0);
    assert.equal(batch.mock.callCount(), 0);
  });

  it("prepares ordered selections once and allows run-and-move-down to move the cursor", async (t) => {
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
    const capture = t.mock.method(first, "captureSelectionState");
    const batch = t.mock.method(
      result,
      "createResultBatch",
      (
        (value) => () =>
          Promise.resolve(value)
      )({ status: "ok", success: true }),
    );
    const receipt = await main.run(true, { target: first.element });
    assert.equal((await receipt.done).status, "ok");
    assert.deepEqual(
      batch.mock.calls.at(0).arguments[1].map(({ code }) => code),
      ["first()", "next()"],
    );
    assert.deepEqual(first.getCursorBufferPosition().toArray(), [2, 0]);
    assert.equal(capture.mock.callCount(), 1);
  });

  it("retires a prepared run if its editor changes kernel binding", async (t) => {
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
    const single = t.mock.method(
      result,
      "createResultAsync",
      (
        (value) => () =>
          Promise.resolve(value)
      )({
        status: "ok",
        success: true,
        durationMs: null,
      }),
    );
    const pending = main.run(false, { target: first.element });
    for (let pass = 0; pass < 5 && !finish; pass++) await Promise.resolve();
    store.kernelMapping.set(
      `Unsaved Editor ${first.id}`,
      new Map([[first.getGrammar().name, secondKernel]]),
    );
    finish([{ code: "first()", row: 0, cellType: "code" }]);
    await pending;
    assert.equal(single.mock.callCount(), 0);
  });

  it("keeps a kernel-less request and its saved path when preparation outlives a pane switch", async (t) => {
    let finish;
    store.kernelMapping.delete(`Unsaved Editor ${first.id}`);
    t.mock.getter(store, "kernel", () => undefined);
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
    const start = t.mock.method(
      require("../../lib/kernel-manager").KernelManager.prototype,
      "startKernelFor",
      () => {},
    );
    const pending = main.run(false, { target: first.element });
    for (let pass = 0; pass < 5 && !finish; pass++) await Promise.resolve();
    t.mock.method(
      first,
      "getPath",
      (
        (value) => () =>
          value
      )(path.join(process.cwd(), "saved-request.txt")),
    );
    activate(second);
    finish([{ code: "first()", row: 0, cellType: "code" }]);
    await pending;
    assert.ok(start.mock.callCount() > 0);
    assert.equal(start.mock.calls.at(-1).arguments[1], first);
    assert.equal(start.mock.calls.at(-1).arguments[2], first.getPath());
  });

  it("retires a renamed source even when the sticky kernel binding stays the same", async (t) => {
    const file = t.mock.method(
      first,
      "getPath",
      (
        (value) => () =>
          value
      )(path.join(process.cwd(), "original.txt")),
    );
    t.mock.getter(
      store,
      "kernel",
      (
        (value) => () =>
          value
      )(firstKernel),
    );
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
    const run = t.mock.method(result, "createResultAsync", () => {});
    const pending = main.run(false, { target: first.element });
    await started.promise;
    file.mock.mockImplementation(
      (
        (value) => () =>
          value
      )(path.join(process.cwd(), "renamed.txt")),
    );
    held.resolve([{ code: "first()", row: 0, cellType: "code" }]);
    await pending;
    assert.equal(run.mock.callCount(), 0);
  });

  it("retires a recalculation when its source changes during restart", async (t) => {
    const resume = pendingRestart();
    const batch = t.mock.method(result, "createResultBatch", () => {});
    const single = t.mock.method(
      result,
      "createResultAsync",
      (
        (value) => () =>
          Promise.resolve(value)
      )({
        status: "ok",
        success: true,
        durationMs: null,
      }),
    );
    const [receipt] = await lumine.commands.dispatch(
      first.element,
      "jupyter-repl:recalculate-all-inline",
    );
    first.setText("new_source()");
    resume();
    assert.equal((await receipt.done).status, "cancelled");
    assert.equal(batch.mock.callCount(), 0);
    assert.equal(single.mock.callCount(), 0);
  });

  it("does not resume a recalculation after package deactivation", async (t) => {
    const resume = pendingRestart();
    const batch = t.mock.method(result, "createResultBatch", () => {});
    const [receipt] = await lumine.commands.dispatch(
      first.element,
      "jupyter-repl:recalculate-all-inline",
    );
    await lumine.packages.deactivatePackage("jupyter-repl");
    resume();
    assert.equal((await receipt.done).status, "unavailable");
    assert.equal(batch.mock.callCount(), 0);
  });

  it("cancels a captured recalculation if its source editor changes kernel during restart", async (t) => {
    const resume = pendingRestart();
    const batch = t.mock.method(
      result,
      "createResultBatch",
      (
        (value) => () =>
          Promise.resolve(value)
      )({ status: "ok", success: true }),
    );
    const [receipt] = await lumine.commands.dispatch(
      first.element,
      "jupyter-repl:recalculate-all-inline",
    );
    store.kernelMapping.set(
      `Unsaved Editor ${first.id}`,
      new Map([[first.getGrammar().name, secondKernel]]),
    );
    resume();
    assert.equal((await receipt.done).status, "cancelled");
    assert.equal(batch.mock.callCount(), 0);
  });
});
