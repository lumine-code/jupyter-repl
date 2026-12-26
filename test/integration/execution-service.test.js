const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { Emitter } = require("lumine");
const manifest = require(path.join(__dirname, "../..", "package.json"));
let main, result, store;

const block = (code = "first()", row = 0, cellType = "code") => ({ code, row, cellType });
const flush = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
};

describe("the explicit jupyter.execution service", () => {
  let editor,
    execution,
    fakeKernel,
    filePath,
    previousEditor,
    previousActivePaneItem,
    manager,
    adapters;

  beforeEach(async (t) => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    main = require(path.join(__dirname, "../..", manifest.main));
    result = require("../../lib/result");
    store = require("../../lib/store");
    previousEditor = store.editor;
    previousActivePaneItem = store.activePaneItem;
    editor = await lumine.workspace.open();
    editor.setText("first()\nsecond()\nthird()");
    store.updateEditor(editor);
    store.updateActivePaneItem(editor);
    filePath = store.filePath;
    fakeKernel = {};
    store.kernelMapping.set(filePath, new Map([[store.grammar.name, fakeKernel]]));
    manager = { startKernelFor: t.mock.fn(async () => null) };
    adapters = [];
    execution = require("../../lib/services/provided/execution").provideJupyterExecution({
      store,
      kernelManager: manager,
      getAdapterServices: () => adapters,
    });
  });

  afterEach(() => {
    execution.dispose();
    store.markers?.clear();
    store.markersMapping.delete(editor.id);
    store.kernelMapping.delete(filePath);
    store.updateEditor(previousEditor);
    store.updateActivePaneItem(previousActivePaneItem);
    if (!editor.isDestroyed()) editor.destroy();
  });

  it("accepts a single block before its execution completes", async (t) => {
    let complete;
    const single = t.mock.method(
      result,
      "createResultAsync",
      (
        (value) => () =>
          value
      )(
        new Promise((resolve) => {
          complete = resolve;
        }),
      ),
    );
    const batch = t.mock.method(result, "createResultBatch", () => {});
    const receipt = await execution.execute({ item: editor, editor, blocks: [block()] });
    assert.equal(receipt.accepted, true);
    let settled = false;
    receipt.done.then(() => {
      settled = true;
    });
    await flush();
    assert.equal(settled, false);
    assert.equal(single.mock.calls.at(-1).arguments[0].editor, editor);
    assert.equal(single.mock.calls.at(-1).arguments[1].code, "first()");
    assert.equal(batch.mock.callCount(), 0);
    complete({ status: "ok", success: true });
    assert.equal((await receipt.done).status, "ok");
  });

  it("reports batch completion independently from acceptance", async (t) => {
    const batch = t.mock.method(
      result,
      "createResultBatch",
      (
        (value) => () =>
          Promise.resolve(value)
      )({
        status: "error",
        success: false,
      }),
    );
    const receipt = await execution.execute({ editor, blocks: [block(), block("second()", 1)] });
    assert.equal(receipt.accepted, true);
    assert.equal((await receipt.done).status, "error");
    assert.equal(batch.mock.calls.at(-1).arguments[1].length, 2);
  });

  it("refuses an edit before acceptance even when the same text is restored", async (t) => {
    const dispatch = t.mock.method(result, "createResultAsync", () => {});
    const pending = execution.execute({ editor, blocks: [block()] });
    const original = editor.getText();
    editor.setText("replacement()");
    editor.setText(original);
    const receipt = await pending;
    assert.equal(receipt.accepted, false);
    assert.equal((await receipt.done).status, "unavailable");
    assert.equal(dispatch.mock.callCount(), 0);
  });

  it("allows run-and-move to append its own newline without invalidating the source", async (t) => {
    t.mock.method(
      result,
      "createResultAsync",
      (
        (value) => () =>
          Promise.resolve(value)
      )({ status: "ok", success: true }),
    );
    const receipt = await execution.execute({
      editor,
      blocks: [block("third()", 2)],
      moveDown: true,
    });
    assert.equal((await receipt.done).status, "ok");
    assert.equal(editor.getLastBufferRow(), 3);
  });

  it("stops a batch when the first reply arrives after the source changed", async (t) => {
    const sent = [];
    fakeKernel.setLastOutputStore = t.mock.fn();
    fakeKernel.execute = (code, reply) => {
      sent.push(code);
      editor.setText("replacement()");
      reply({ data: "ok", stream: "status" });
      reply({ output_type: "status", execution_state: "idle" });
    };
    require("../helpers/session").wrapSession(fakeKernel);
    const receipt = await execution.execute({ editor, blocks: [block(), block("second()", 1)] });
    const outcome = await receipt.done;
    assert.equal(fakeKernel.setLastOutputStore.mock.callCount(), 1);
    assert.equal(outcome.status, "cancelled");
    assert.deepEqual(sent, ["first()"]);
    assert.deepEqual(
      outcome.results.map((entry) => entry.status),
      ["ok"],
    );
    assert.equal(store.markersMapping.get(editor.id).markers.size, 0);
  });

  it("preserves unknown execution outcome metadata through the facade receipt", async (t) => {
    const terminal = {
      status: "unknown",
      success: false,
      requestId: "request-unknown",
      generation: 4,
      executionCount: 18,
      durationMs: 25,
      error: { ename: "ExecutionOutcomeUnknown", evalue: "Execution may have run.", traceback: [] },
    };
    t.mock.method(
      result,
      "createResultAsync",
      (
        (value) => () =>
          Promise.resolve(value)
      )(terminal),
    );
    const receipt = await execution.execute({ editor, blocks: [block()] });
    assert.equal(receipt.accepted, true);
    assert.deepEqual(await receipt.done, terminal);
  });

  it("refuses incomplete invocations without redirecting to the active editor", async (t) => {
    const single = t.mock.method(result, "createResultAsync", () => {});
    for (const request of [
      { editor, blocks: [] },
      { blocks: [block()] },
      { item: {}, editor, blocks: [block()] },
    ]) {
      const receipt = await execution.execute(request);
      assert.equal(receipt.accepted, false);
      assert.equal((await receipt.done).status, "unavailable");
    }
    assert.equal(single.mock.callCount(), 0);
  });

  it("renders Markdown without selecting a kernel", async (t) => {
    store.kernelMapping.delete(filePath);
    const render = t.mock.method(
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
    const receipt = await execution.execute({
      editor,
      blocks: [block("# Heading", 0, "markdown")],
    });
    assert.equal(receipt.accepted, true);
    assert.equal((await receipt.done).status, "ok");
    assert.equal(manager.startKernelFor.mock.callCount(), 0);
    assert.equal(render.mock.calls.at(-1).arguments[0].kernel, null);
    assert.equal(render.mock.calls.at(-1).arguments[1].code, "# Heading");
  });

  it("skips raw source before allocating output or choosing a kernel", async (t) => {
    store.kernelMapping.delete(filePath);
    const markerCount = store.markersMapping.size;
    const render = t.mock.method(result, "createResultAsync", () => {});
    const batch = t.mock.method(result, "createResultBatch", () => {});
    const receipt = await execution.execute({ editor, blocks: [block("dangerous()", 0, "raw")] });
    assert.equal(receipt.accepted, true);
    assert.equal((await receipt.done).status, "ok");
    assert.equal(manager.startKernelFor.mock.callCount(), 0);
    assert.equal(render.mock.callCount(), 0);
    assert.equal(batch.mock.callCount(), 0);
    assert.equal(store.markersMapping.size, markerCount);
  });

  it("renders leading Markdown before the picker and retains the captured remaining order", async (t) => {
    store.kernelMapping.delete(filePath);
    let select;
    manager.startKernelFor.mock.mockImplementation(
      (
        (value) => () =>
          value
      )(
        new Promise((resolve) => {
          select = resolve;
        }),
      ),
    );
    const render = t.mock.method(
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
    const batch = t.mock.method(
      result,
      "createResultBatch",
      (
        (value) => () =>
          Promise.resolve(value)
      )({ status: "ok", success: true }),
    );
    const receipt = await execution.execute({
      editor,
      blocks: [
        block("# Before", 0, "markdown"),
        block("ignored()", 1, "raw"),
        block("run()", 2),
        block("# After", 3, "markdown"),
      ],
    });
    await flush();
    assert.equal(receipt.accepted, true);
    assert.equal(render.mock.callCount(), 1);
    assert.equal(render.mock.calls.at(-1).arguments[1].code, "# Before");
    assert.ok(manager.startKernelFor.mock.callCount() > 0);
    assert.equal(batch.mock.callCount(), 0);
    store.kernelMapping.set(filePath, new Map([[editor.getGrammar().name, fakeKernel]]));
    select(fakeKernel);
    assert.equal((await receipt.done).status, "ok");
    assert.deepEqual(
      batch.mock.calls.at(-1).arguments[1].map((entry) => entry.code),
      ["run()", "# After"],
    );
  });

  it("settles a canceled picker even though the invocation was accepted", async () => {
    store.kernelMapping.delete(filePath);
    const receipt = await execution.execute({ editor, blocks: [block()] });
    assert.equal(receipt.accepted, true);
    assert.equal((await receipt.done).status, "cancelled");
  });

  it("settles owner closure before a pending picker answers and suppresses late dispatch", async (t) => {
    store.kernelMapping.delete(filePath);
    let select;
    manager.startKernelFor.mock.mockImplementation(
      (
        (value) => () =>
          value
      )(
        new Promise((resolve) => {
          select = resolve;
        }),
      ),
    );
    const render = t.mock.method(result, "createResultAsync", () => {});
    const receipt = await execution.execute({ editor, blocks: [block()] });
    editor.destroy();
    assert.equal((await receipt.done).status, "cancelled");
    select(fakeKernel);
    await flush();
    assert.equal(render.mock.callCount(), 0);
  });

  it("settles aborted observation and ignores a delayed kernel", async (t) => {
    store.kernelMapping.delete(filePath);
    let select;
    manager.startKernelFor.mock.mockImplementation(
      (
        (value) => () =>
          value
      )(
        new Promise((resolve) => {
          select = resolve;
        }),
      ),
    );
    const render = t.mock.method(result, "createResultAsync", () => {});
    const controller = new AbortController();
    const receipt = await execution.execute({
      editor,
      blocks: [block()],
      signal: controller.signal,
    });
    controller.abort();
    assert.equal((await receipt.done).status, "cancelled");
    select(fakeKernel);
    await flush();
    assert.equal(render.mock.callCount(), 0);
  });

  it("retires pending receipts and refuses work after provider teardown", async () => {
    store.kernelMapping.delete(filePath);
    manager.startKernelFor.mock.mockImplementation(
      (
        (value) => () =>
          value
      )(new Promise(() => {})),
    );
    const receipt = await execution.execute({ editor, blocks: [block()] });
    execution.dispose();
    assert.equal((await receipt.done).status, "unavailable");
    const next = await execution.execute({ editor, blocks: [block()] });
    assert.equal(next.accepted, false);
    assert.equal((await next.done).status, "unavailable");
  });

  it("restarts and clears the explicit editor before running its captured blocks", async (t) => {
    const order = [];
    fakeKernel.restart = t.mock.fn(async () => {
      order.push("restart");
      return true;
    });
    t.mock.method(result, "clearResults", (context) => {
      assert.equal(context.kernel, fakeKernel);
      order.push("clear");
    });
    t.mock.method(result, "createResultAsync", async () => {
      order.push("run");
      return { status: "ok", success: true };
    });
    const receipt = await execution.execute({
      editor,
      blocks: [block()],
      restart: true,
      clear: true,
    });
    assert.equal((await receipt.done).status, "ok");
    assert.deepEqual(order, ["clear", "restart", "run"]);
  });

  it("routes an inactive notebook item and its snapshots without asking for the active adapter", async (t) => {
    const events = new Emitter();
    const item = { isDestroyed: () => false };
    const owner = {
      isDestroyed: () => false,
      onDidDestroy: (callback) => events.on("destroy", callback),
    };
    const current = { getKernelOwner: () => owner };
    const resolver = {
      getAdapterForItem: (candidate) => (candidate === item ? current : null),
      getActiveAdapter: t.mock.fn(),
    };
    adapters.push(resolver);
    const targets = [{ id: "original", source: "original()" }];
    const integration = require("../../lib/adapter-integration");
    t.mock.method(integration, "getKernelForAdapter", () => null);
    const run = t.mock.method(integration, "runAdapterTargets", (_services, _manager, request) => {
      request.onComplete({ status: "ok" });
      return true;
    });
    try {
      const receipt = await execution.execute({ item, owner, targets, scope: "active" });
      assert.equal(receipt.accepted, true);
      assert.equal((await receipt.done).status, "ok");
      assert.equal(resolver.getActiveAdapter.mock.callCount(), 0);
      assert.partialDeepStrictEqual(run.mock.calls.at(-1).arguments[2], {
        adapter: current,
        targets,
      });
    } finally {
      events.dispose();
    }
  });

  it("imports saved outputs through the output service and the explicit editor's marker store", (t) => {
    const imported = t.mock.method(result, "importResult", () => {});
    require("../../lib/output-service").outputService.importOutputs(editor, {
      outputs: [{ output_type: "stream" }],
      row: 1,
    });
    const [context, bundle] = imported.mock.calls.at(-1).arguments;
    assert.equal(context.editor, editor);
    assert.equal(context.markers, store.markersMapping.get(editor.id));
    assert.equal(bundle.row, 1);
  });

  it("settles a notebook receipt when a provider fails while resolving a captured target", async () => {
    const item = { isDestroyed: () => false };
    const notebookPath = "C:/work/failing-target-provider.ipynb";
    const owner = {
      id: "failing-target",
      getPath: () => notebookPath,
      isDestroyed: () => false,
      onDidDestroy: () => ({ dispose() {} }),
      onDidChangePath: () => ({ dispose() {} }),
    };
    const target = { id: "target", editor, source: "first()", type: "code", executable: true };
    const adapter = {
      getPaneItem: () => item,
      getKernelOwner: () => owner,
      getPath: () => notebookPath,
      getTitle: () => "Failing target provider",
      getMetadata: () => ({}),
      getKernelLanguage: () => "python",
      getKernelGrammar: () => editor.getGrammar(),
      getActiveTargetId: () => target.id,
      getKernelTarget: () => target,
      getRunTarget() {
        throw new Error("target resolution failed");
      },
    };
    adapters.push({ getAdapterForItem: (candidate) => (candidate === item ? adapter : null) });
    const integration = require("../../lib/adapter-integration");
    integration.activateAdapterIntegration();
    store.kernelMapping.set(notebookPath, fakeKernel);
    try {
      const receipt = await execution.execute({ item, owner, targets: [target] });
      let outcome = null;
      receipt.done.then((value) => {
        outcome = value;
      });
      await flush();
      assert.partialDeepStrictEqual(outcome, { status: "error" });
    } finally {
      store.kernelMapping.delete(notebookPath);
      integration.disposeAdapterIntegration();
    }
  });
});

describe("the optional jupyter.cells consumption", () => {
  let codeManager;

  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    main = require(path.join(__dirname, "../..", manifest.main));
    store = require("../../lib/store");
    codeManager = require("../../lib/code-manager");
  });

  it("clips a block at a cell boundary only while the service is present", async () => {
    const editor = await lumine.workspace.open();
    editor.setText("a = 1\nb = 2\n");

    // Without the service there is no marker model, so nothing clips and the
    // row answers as a plain single-line block.
    assert.equal(codeManager.findCodeBlockAtRow(editor, 1).code, "b = 2");

    // A service claiming the row belongs to a later cell turns the block empty.
    const disposable = main.consumeJupyterCells({
      getCell: () => ({ start: { row: 2 }, end: { row: 3 } }),
      getCurrentCell: () => null,
      getCellDescriptors: async () => [],
      getExecutionBlocks: async () => [],
    });
    assert.equal(codeManager.findCodeBlockAtRow(editor, 1).code, "");

    disposable.dispose();
    assert.equal(codeManager.findCodeBlockAtRow(editor, 1).code, "b = 2");
    editor.destroy();
  });

  it("answers null from getCellRange without the cell model", () => {
    const provider = main.provideJupyterContext();
    assert.equal(main.getJupyterCellsService(), null);
    assert.equal(provider.getCellRange(), null);
  });
});
