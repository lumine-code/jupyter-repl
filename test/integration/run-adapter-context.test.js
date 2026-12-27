const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { Disposable } = require("lumine");

describe("run commands capture notebook adapter controls", () => {
  let main, store, integration, registration, activeAdapter, kernel, textEditor;
  let clear, run, single, batch, knownAdapters;

  function adapter(id) {
    const filePath = `C:/work/run-adapter-${id}.ipynb`;
    const owner = {
      id,
      getPath: () => filePath,
      isDestroyed: () => false,
      onDidDestroy: () => new Disposable(),
      onDidChangePath: () => new Disposable(),
    };
    const paneItem = { getTitle: () => `notebook-${id}`, isDestroyed: () => false };
    const instance = {
      getTitle: () => `notebook-${id}`,
      getActiveTargetId: () => null,
      getRunTarget: () => null,
      getPaneItem: () => paneItem,
      getKernelOwner: () => owner,
      getPath: () => filePath,
      getKernelLanguage: () => "python",
      getKernelGrammar: () => ({ name: "Python", scopeName: "source.python" }),
      getKernelTarget: () => null,
      getRunTargets: () => [],
    };
    knownAdapters.add(instance);
    return instance;
  }

  beforeEach(async (t) => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
    const pack = await lumine.packages.activatePackage(path.resolve(__dirname, "../.."));
    main = pack.mainModule;
    store = require("../../lib/store");
    integration = require("../../lib/adapters/adapter-integration");
    knownAdapters = new Set();
    activeAdapter = adapter("first");
    registration = main.consumeJupyterAdapter({
      handlesItem: (item) =>
        [...knownAdapters].some((candidate) => candidate.getPaneItem() === item),
      getActiveAdapter: () => activeAdapter,
      getAdapterForItem: (item) =>
        [...knownAdapters].find((candidate) => candidate.getPaneItem() === item) || null,
    });
    integration.activateAdapterIntegration();
    t.mock.method(lumine.workspace, "getFocusedTextEditor", () => null);
    store.updateEditor(null);
    store.updateActivePaneItem(activeAdapter.getPaneItem());
    const resolveContext = lumine.commands.resolveContext;
    t.mock.method(lumine.commands, "resolveContext", (event) => ({
      ...resolveContext(event),
      documentItem: activeAdapter.getPaneItem(),
      editor: null,
      embeddedEditor: null,
    }));
    kernel = {
      restart: t.mock.fn(async () => true),
    };
    store.kernelMapping.set(activeAdapter.getPath(), kernel);
    clear = t.mock.method(integration, "clearAdapterResults");
    run = t.mock.method(integration, "runAdapterTargets", (_services, _manager, request) => {
      request.onComplete({ status: "ok" });
      return true;
    });
    single = t.mock.method(
      require("../../lib/output/result"),
      "createResultAsync",
      globalThis.mockResult.resolve({
        status: "ok",
        success: true,
        durationMs: null,
      }),
    );
    batch = t.mock.method(require("../../lib/output/result"), "createResultBatch", () => {});
  });

  afterEach(async () => {
    registration.dispose();
    await lumine.packages.deactivatePackage("jupyter-repl");
    textEditor?.destroy();
    textEditor = null;
  });

  function dispatch(command) {
    return lumine.commands.dispatch(lumine.views.getView(lumine.workspace), command);
  }

  it("steps inside the notebook editor without sending the full cell snapshot or appending a line", async () => {
    textEditor = await lumine.workspace.open();
    textEditor.setText("first()\nnext()");
    textEditor.setCursorBufferPosition([0, 0]);
    const target = {
      id: "inline",
      editor: textEditor,
      type: "code",
      executable: true,
      sourceSnapshot: textEditor.getBuffer().getTextSnapshot(),
    };
    activeAdapter.getActiveTargetId = () => target.id;
    activeAdapter.getKernelTarget = () => target;
    activeAdapter.getRunTarget = () => target;
    for (const command of ["run", "run-and-move-down"]) {
      await dispatch("jupyter-repl:" + command);
      const { targets } = run.mock.calls.at(-1).arguments[2];
      assert.deepEqual(targets.map(require("../../lib/execution/source-budget").readTargetSource), [
        "first()",
      ]);
    }
    run.mock.resetCalls();
    textEditor.setCursorBufferPosition([0, 0]);
    await dispatch("jupyter-repl:move-down-and-run");
    const request = run.mock.calls.at(0).arguments[2];
    assert.equal(request.scope, "editor");
    assert.deepEqual(
      request.targets.map(require("../../lib/execution/source-budget").readTargetSource),
      ["next()"],
    );
    assert.deepEqual(textEditor.getCursorBufferPosition().toArray(), [1, 0]);
    await dispatch("jupyter-repl:move-down-and-run");
    assert.equal(textEditor.getText(), "first()\nnext()");
    assert.equal(run.mock.callCount(), 1);
  });

  function pendingRestart() {
    let resume;
    kernel.restart.mock.mockImplementation(
      () =>
        new Promise((resolve) => {
          resume = () => {
            resolve(true);
          };
        }),
    );
    return () => resume();
  }

  it("recalculates using the notebook kernel with no sticky text editor", async () => {
    assert.equal(store.editor, null);

    const [receipt] = await dispatch("jupyter-repl:recalculate-all-inline");
    assert.equal((await receipt.done).status, "ok");

    assert.equal(kernel.restart.mock.callCount(), 1);
    assert.ok(clear.mock.callCount() > 0);
    assert.equal(run.mock.calls.at(-1).arguments[2].scope, "all");
    assert.equal(single.mock.callCount(), 0);
    assert.equal(batch.mock.callCount(), 0);
  });

  it("clears and restarts the notebook without needing a text editor", async () => {
    await dispatch("jupyter-repl:clear-and-restart");

    assert.equal(kernel.restart.mock.callCount(), 1);
    assert.ok(clear.mock.callCount() > 0);
    assert.equal(run.mock.callCount(), 0);
    assert.equal(single.mock.callCount(), 0);
    assert.equal(batch.mock.callCount(), 0);
  });

  for (const [command, method] of [
    ["restart-kernel", "restart"],
    ["shutdown-kernel", "shutdownAndDestroy"],
  ]) {
    it(`awaits the notebook ${command} operation`, async (t) => {
      const { promise, resolve } = Promise.withResolvers();
      const paneItem = activeAdapter.getPaneItem();
      paneItem.getPath = activeAdapter.getPath;
      const container = lumine.workspace.getMainWindow().getEditorContainer();
      t.mock.method(container, "getActivePaneItem", () => paneItem);
      kernel.destroy = () => {};
      kernel.kernelSpec = { display_name: "Python" };
      const session = { id: "notebook-kernel" };
      kernel.getPluginWrapper = () => session;
      kernel[method] = t.mock.fn(globalThis.mockResult.value(promise));
      // Commit the binding so command availability receives the same change
      // event as it does when a notebook starts its first kernel.
      const binding = store.prepareNotebookKernel(kernel, activeAdapter.getPath());
      assert.equal(store.commitNotebookKernel(binding), true);
      assert.equal(
        lumine.commands.canDispatch(lumine.workspace.getElement(), `jupyter-repl:${command}`),
        true,
      );
      let finished = false;
      const operation = dispatch(`jupyter-repl:${command}`).then((results) => {
        finished = true;
        return results;
      });

      for (let turn = 0; turn < 5; turn++) await Promise.resolve();
      assert.equal(kernel[method].mock.callCount(), 1);
      assert.equal(finished, false);

      resolve(true);
      assert.deepEqual(await operation, [true]);
    });
  }

  it("runs the captured notebook document when a different notebook is globally active", async () => {
    const captured = adapter("captured-window");
    store.kernelMapping.set(captured.getPath(), kernel);
    const receipt = await main.run(false, {
      target: lumine.workspace.getElement(),
      context: { documentItem: captured.getPaneItem(), window: lumine.workspace.getMainWindow() },
    });
    assert.equal((await receipt.done).status, "ok");
    assert.equal(
      run.mock.calls.at(-1).arguments[2].adapter.getKernelOwner(),
      captured.getKernelOwner(),
    );
  });

  it("runs the captured notebook after focus changes without falling back to text", async () => {
    textEditor = await lumine.workspace.open();
    textEditor.setText("unrelated_text()");
    store.updateEditor(textEditor);
    store.updateActivePaneItem(activeAdapter.getPaneItem());
    const resume = pendingRestart();
    const invoked = activeAdapter;
    const [receipt] = await dispatch("jupyter-repl:recalculate-all-above-inline");
    assert.equal(kernel.restart.mock.callCount(), 1);
    activeAdapter = adapter("replacement");
    store.updateActivePaneItem(activeAdapter.getPaneItem());
    resume();
    assert.equal((await receipt.done).status, "ok");
    assert.equal(run.mock.callCount(), 1);
    assert.equal(
      run.mock.calls.at(-1).arguments[2].adapter.getKernelOwner(),
      invoked.getKernelOwner(),
    );
    assert.equal(single.mock.callCount(), 0);
    assert.equal(batch.mock.callCount(), 0);
  });

  it("does not resume notebook runs after the package is deactivated", async () => {
    const resume = pendingRestart();
    const [receipt] = await dispatch("jupyter-repl:recalculate-all-inline");
    await lumine.packages.deactivatePackage("jupyter-repl");
    resume();
    assert.equal((await receipt.done).status, "unavailable");

    assert.equal(run.mock.callCount(), 0);
    assert.equal(single.mock.callCount(), 0);
    assert.equal(batch.mock.callCount(), 0);
  });

  it("does not dispatch into a changed kernel binding on the same notebook", async (t) => {
    const resume = pendingRestart();
    const [receipt] = await dispatch("jupyter-repl:recalculate-all-inline");
    assert.equal(kernel.restart.mock.callCount(), 1);
    store.kernelMapping.set(activeAdapter.getPath(), { restart: t.mock.fn() });
    resume();
    assert.equal((await receipt.done).status, "cancelled");

    assert.equal(run.mock.callCount(), 0);
    assert.equal(single.mock.callCount(), 0);
    assert.equal(batch.mock.callCount(), 0);
  });

  it("routes a dispatch from an inactive notebook cell to its own adapter", async (t) => {
    textEditor = await lumine.workspace.open();
    textEditor.setText("own_notebook()");
    textEditor.isJupyterNotebookSourceEditor = true;
    const inactive = adapter("inactive");
    const target = {
      id: "own-cell",
      editor: textEditor,
      type: "code",
      executable: true,
      source: textEditor.getText(),
      row: 0,
      grammar: textEditor.getGrammar(),
    };
    inactive.getActiveTargetId = () => target.id;
    inactive.getKernelTarget = () => target;
    inactive.getRunTarget = () => target;
    inactive.getRunTargets = () => [target];
    const ownProvider = main.consumeJupyterAdapter({
      getAdapterForItem: (item) => (item === inactive.getPaneItem() ? inactive : null),
    });
    t.mock.method(
      lumine.workspace,
      "getPaneItems",
      globalThis.mockResult.value([inactive.getPaneItem(), activeAdapter.getPaneItem()]),
    );
    store.updateActivePaneItem(activeAdapter.getPaneItem());
    try {
      const receipt = await main.run(false, { target: textEditor.element });
      assert.equal((await receipt.done).status, "ok");
      const invoked = run.mock.calls.at(-1).arguments[2].adapter;
      assert.equal(invoked.getKernelOwner(), inactive.getKernelOwner());
      assert.equal(invoked.getActiveTargetId(), target.id);
      assert.equal(single.mock.callCount(), 0);
      assert.equal(batch.mock.callCount(), 0);
    } finally {
      ownProvider.dispose();
    }
  });
});
