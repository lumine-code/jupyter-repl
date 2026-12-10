const path = require("path");

const PACKAGE_NAME = "jupyter-repl";
const PACKAGE_PATH = path.join(__dirname, "..");

describe("jupyter-repl bootstrap", () => {
  let pack, previousDebug;

  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    jasmine.attachToDOM(lumine.views.getView(lumine.workspace));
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
    expect(lumine.packages.getPackageLifecycleState(PACKAGE_NAME)).toBe("active");
    expect(pack.mainModule).toBeTruthy();
    expect(pack.mainActivated).toBe(true);
  });

  it("runs the workspace command from the eager facade", async () => {
    await lumine.commands.dispatch(
      lumine.views.getView(lumine.workspace),
      "jupyter-repl:debug-toggle",
    );

    expect(lumine.packages.getPackageLifecycleState(PACKAGE_NAME)).toBe("active");
    expect(lumine.config.get("jupyter-repl.debug")).toBe(!previousDebug);
  });

  it("does not activate another package when a service is requested", async () => {
    expect(await lumine.packages.requestService("jupyter.kernel", "^1.0.0")).toBe(true);
    expect(lumine.packages.getPackageLifecycleState(PACKAGE_NAME)).toBe("active");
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

    expect(outputService).toBeTruthy();
    subscription.dispose();
  });

  it("configures its Etch copy once across a status tile and output pane", async () => {
    const etch = require("@lumine-code/etch");
    const configure = spyOn(etch, "setScheduler").and.callThrough();
    const store = require("../lib/store");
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
    const currentKernel = spyOnProperty(store, "kernel", "get").and.returnValue(kernel);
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
    expect(container.querySelector(".jupyter-repl")).not.toBeNull();
    store.runningKernels = [];
    currentKernel.and.callThrough();
    const output = pack.mainModule.deserializeOutputPane();
    expect(configure).toHaveBeenCalledOnceWith(lumine.views);
    output.destroy();
    edge.dispose();
  });

  it("keeps Etch cold when a consumed status bar has no kernel to display", async () => {
    const etch = require("@lumine-code/etch");
    const configure = spyOn(etch, "setScheduler").and.callThrough();
    const store = require("../lib/store");
    spyOnProperty(store, "kernel", "get").and.returnValue(null);
    const statusBar = { addLeftTile: jasmine.createSpy("addLeftTile") };
    const edge = pack.mainModule.consumeStatusBar({
      observeWindows: (create) => create(statusBar, { window: lumine.workspace.getMainWindow() }),
    });
    await Promise.resolve();
    expect(statusBar.addLeftTile).not.toHaveBeenCalled();
    expect(configure).not.toHaveBeenCalled();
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
      const readCells = require("../lib/code-manager-state").getCellsService;
      const expectProvider = (service) => {
        expect(get()).toBe(service);
        if (serviceName === "jupyter.cells") expect(readCells()).toBe(service);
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
    expect(provider.providerName).toBe("jupyter-repl");
    expect(provider.priority).toBe(5);
    await lumine.packages.unloadPackage(PACKAGE_NAME);
    expect(
      provider.getSuggestionForWord(
        { getGrammar: () => ({ scopeName: "source.python" }) },
        "name",
        null,
      ),
    ).toBeUndefined();
  });
});
