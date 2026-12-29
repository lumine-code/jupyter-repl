const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const PACKAGE_NAME = "jupyter-repl";
const PACKAGE_PATH = path.join(__dirname, "../..");

describe("jupyter-repl bootstrap", () => {
  let pack, previousDebug;

  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
    if (lumine.packages.isPackageLoaded(PACKAGE_NAME)) {
      await lumine.packages.unloadPackage(PACKAGE_NAME);
    }
    previousDebug = lumine.config.get("jupyter-repl.debug");
    pack = await lumine.packages.startPackage(PACKAGE_PATH);
  });

  afterEach(async () => {
    if (lumine.packages.isPackageLoaded(PACKAGE_NAME)) {
      await lumine.packages.unloadPackage(PACKAGE_NAME);
    }
    lumine.config.set("jupyter-repl.debug", previousDebug);
  });

  it("starts with its synchronous facade and publishes services", () => {
    assert.equal(lumine.packages.getPackageLifecycleState(PACKAGE_NAME), "active");
    assert.ok(pack.mainModule);
    assert.equal(pack.mainActivated, true);
  });

  it("rebinds the current pane and its kernel notifications on reactivation", async () => {
    const { Emitter } = require("lumine");
    const events = new Emitter();
    let declared = null;
    const item = {
      getTitle: () => "Kernel client",
      element: document.createElement("div"),
      getJupyterKernel: () => declared,
      onDidChangeJupyterKernel: (callback) => events.on("binding", callback),
    };
    await lumine.workspace.open(item);
    await lumine.packages.deactivatePackage(PACKAGE_NAME);
    pack = await lumine.packages.activatePackage(PACKAGE_NAME);
    const service = pack.mainModule.provideJupyterKernel();
    const store = require("../../lib/store");
    assert.ok(store.activePaneItem === item, "The existing center item should be active");
    const kernel = {
      pluginWrapper: {},
      getPluginWrapper: () => kernel.pluginWrapper,
      onDidChangeStatus: (callback) => events.on("status", callback),
      destroy() {},
    };
    store.runningKernels = [kernel];
    const changes = [];
    const subscription = service.onDidChangeKernel((session) => changes.push(session));
    try {
      declared = kernel.pluginWrapper;
      events.emit("binding");
      assert.equal(service.getActiveKernel(), declared);
      declared = null;
      events.emit("binding");
      assert.deepEqual(changes, [kernel.pluginWrapper, null]);
    } finally {
      subscription.dispose();
      events.dispose();
      store.runningKernels = [];
    }
  });

  it("keeps the dock cold for regular files and opens the first output URI synchronously", async (t) => {
    await lumine.packages.unloadPackage(PACKAGE_NAME);
    const load = t.mock.method(require("node:module"), "_load");
    const requests = () =>
      load.mock.calls.filter(({ arguments: args }) => args[0] === "./output/output-dock").length;
    const register = t.mock.method(lumine.workspace, "addOpener");
    pack = await lumine.packages.startPackage(PACKAGE_PATH);
    const open = register.mock.calls.at(-1).arguments[0];
    assert.equal(open("ordinary.py"), undefined);
    await lumine.packages.unloadPackage(PACKAGE_NAME);
    assert.equal(open("lumine://jupyter-repl/output-area"), undefined);
    assert.equal(requests(), 0);

    pack = await lumine.packages.startPackage(PACKAGE_PATH);
    const current = register.mock.calls.at(-1).arguments[0];
    const item = current("lumine://jupyter-repl/output-area");
    assert.ok(item && item === pack.mainModule.deserializeOutputPane());
    assert.equal(requests(), 1);
    await lumine.packages.unloadPackage(PACKAGE_NAME);
    assert.ok(item.isDestroyed());
  });

  it("runs the workspace command from the eager facade", async () => {
    await lumine.commands.dispatch(
      lumine.views.getView(lumine.workspace),
      "jupyter-repl:debug-toggle",
    );

    assert.equal(lumine.packages.getPackageLifecycleState(PACKAGE_NAME), "active");
    assert.equal(lumine.config.get("jupyter-repl.debug"), !previousDebug);
  });

  it("does not activate another package when a service is requested", async () => {
    assert.equal(await lumine.packages.requestService("jupyter.kernel", "^1.0.0"), true);
    assert.equal(lumine.packages.getPackageLifecycleState(PACKAGE_NAME), "active");
  });

  it("publishes an advertised service to a passive consumer", async () => {
    let outputService = null;
    const subscription = lumine.packages.serviceHub.consume(
      "jupyter.output",
      "^1.0.0",
      (service) => {
        outputService = service;
      },
    );
    await lumine.packages.activatePackage(PACKAGE_NAME);

    assert.ok(outputService);
    subscription.dispose();
  });

  it("configures its Etch copy once across a status tile and output pane", async (t) => {
    const etch = require("@lumine-code/etch");
    const configure = t.mock.method(etch, "setScheduler");
    const store = require("../../lib/store");
    const kernel = {
      displayName: "Test kernel",
      executionState: "idle",
      executionCount: 0,
      lastExecutionTime: "No execution",
      onDidChangeStatus: () => ({ dispose() {} }),
      destroy() {},
    };
    store.runningKernels = [kernel];
    await lumine.workspace.open({
      getTitle: () => "Kernel client",
      getJupyterKernel: () => kernel,
      canCopy: () => false,
      element: document.createElement("div"),
    });
    const currentKernel = t.mock.getter(store, "kernel", () => kernel);
    const container = document.createElement("div");
    const statusBar = {
      addLeftTile({ item }) {
        container.appendChild(item);
        return { destroy: () => item.remove() };
      },
    };
    const edge = pack.mainModule.consumeStatusBar({
      observeWindows: (create) => create(statusBar, { window: lumine.workspace.getMainWindow() }),
    });
    await Promise.resolve();
    assert.notEqual(container.querySelector(".jupyter-repl"), null);
    store.runningKernels = [];
    currentKernel.mock.restore();
    const output = pack.mainModule.deserializeOutputPane();
    assert.deepEqual(globalThis.callArgs(configure), [[lumine.views]]);
    output.destroy();
    edge.dispose();
  });

  it("keeps Etch cold when a consumed status bar has no kernel to display", async (t) => {
    const etch = require("@lumine-code/etch");
    const configure = t.mock.method(etch, "setScheduler");
    const store = require("../../lib/store");
    t.mock.getter(store, "kernel", () => null);
    const statusBar = { addLeftTile: t.mock.fn() };
    const edge = pack.mainModule.consumeStatusBar({
      observeWindows: (create) => create(statusBar, { window: lumine.workspace.getMainWindow() }),
    });
    await Promise.resolve();
    assert.equal(statusBar.addLeftTile.mock.callCount(), 0);
    assert.equal(configure.mock.callCount(), 0);
    edge.dispose();
  });

  for (const [serviceName, getter] of [
    ["jupyter.cells", "getJupyterCellsService"],
    ["image-editor", "getImageEditorService"],
  ]) {
    it(`uses the latest connected ${serviceName} provider across either withdrawal order`, () => {
      const { serviceHub } = lumine.packages;
      const first = {};
      const second = {};
      const original = serviceHub.provide(serviceName, "1.0.0", first);
      let replacement = serviceHub.provide(serviceName, "1.0.0", second);
      const get = pack.mainModule[getter];
      const readCells = require("../../lib/code-manager-state").getCellsService;
      const expectProvider = (service) => {
        assert.equal(get(), service);
        if (serviceName === "jupyter.cells") assert.equal(readCells(), service);
      };
      try {
        expectProvider(second);
        replacement.dispose();
        expectProvider(first);

        replacement = serviceHub.provide(serviceName, "1.0.0", second);
        original.dispose();
        expectProvider(second);
        replacement.dispose();
        expectProvider(null);
      } finally {
        original.dispose();
        replacement.dispose();
      }
    });
  }

  it("retires the hyperclick facade when the package unloads", async () => {
    const provider = pack.mainModule.provideHyperclick();
    assert.equal(provider.providerName, "jupyter-repl");
    assert.equal(provider.priority, 5);
    await lumine.packages.unloadPackage(PACKAGE_NAME);
    assert.equal(
      provider.getSuggestionForWord(
        { getGrammar: () => ({ scopeName: "source.python" }) },
        "name",
        null,
      ),
      undefined,
    );
  });
});
