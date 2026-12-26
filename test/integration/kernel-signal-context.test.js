const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
describe("public kernel signal command context", () => {
  let store, AdapterKernelBinding, mainModule, requireCurrent, inputController;
  beforeEach(async (t) => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;

    globalThis.attachToDOM(lumine.workspace.getElement());
    const pack = lumine.packages.loadPackage("jupyter-repl");
    pack.requireMainModule();
    mainModule = pack.mainModule;
    requireCurrent = require("node:module").createRequire(
      require("node:path").join(pack.path, "package.json"),
    );
    const createInput = t.mock.method(
      requireCurrent("./lib/ui/input-controller"),
      "createInputController",
    );
    await lumine.packages.activatePackage("jupyter-repl");
    inputController = createInput.mock.calls.at(-1).result;
    store = requireCurrent("./lib/store");
    AdapterKernelBinding = requireCurrent("./lib/adapter-kernel-binding");
  });
  afterEach(async () => {
    await lumine.workspace.discardEditorWindows();
    await lumine.packages.deactivatePackage("jupyter-repl");
  });

  it("uses the invoking notebook adapter and retains its execution cancellation", (t) => {
    const adapter = {};
    const context = { owner: {} };
    const kernel = { interrupt: t.mock.fn() };
    const documents = {
      getActiveAdapter: t.mock.fn(),
      getAdapterKey: t.mock.fn(() => "own-notebook"),
      getMappedKernel: t.mock.fn(() => kernel),
      getAdapterContext: () => context,
    };
    const cancelTargets = t.mock.fn();
    const external = { setExternalKernel: t.mock.fn() };
    const binding = new AdapterKernelBinding({
      store: external,
      documents,
      cancelTargets,
    });
    assert.equal(binding.handleAdapterKernelCommand([], "interrupt-kernel", adapter), true);
    assert.equal(documents.getActiveAdapter.mock.callCount(), 0);
    assert.ok(
      documents.getAdapterKey.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [adapter]),
      ),
    );
    assert.ok(
      cancelTargets.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [adapter, kernel, "interrupted"]),
      ),
    );
    assert.ok(
      external.setExternalKernel.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [kernel, context]),
      ),
    );
    assert.equal(kernel.interrupt.mock.callCount(), 1);
  });

  for (const [command, method] of [
    ["interrupt-kernel", "interrupt"],
    ["restart-kernel", "restart"],
    ["shutdown-kernel", "shutdownAndDestroy"],
  ]) {
    it(`routes ${command} to the invoking window instead of the shared kernel`, async (t) => {
      const kernel = () => ({
        interrupt: t.mock.fn(),
        restart: t.mock.fn(),
        shutdownAndDestroy: t.mock.fn(),
        destroy() {},
        executionState: "idle",
      });
      const first = kernel();
      const second = kernel();
      store.runningKernels = [first, second];
      const item = (value) => ({
        getTitle: () => "Kernel Client",
        getJupyterKernel: () => value,
        canCopy: () => false,
        element: document.createElement("div"),
      });
      await lumine.workspace.open(item(first));
      const main = lumine.workspace.getMainWindow();
      const otherItem = item(second);
      await lumine.workspace.open(otherItem, { split: "right" });
      const other = await lumine.workspace.detachPane(lumine.workspace.paneForItem(otherItem));
      store.updateActivePaneItem(otherItem);
      await lumine.commands.dispatch(main.getElement(), `jupyter-repl:${command}`);
      assert.equal(first[method].mock.callCount(), 1);
      assert.equal(second[method].mock.callCount(), 0);
      await lumine.commands.dispatch(other.getElement(), `jupyter-repl:${command}`);
      assert.equal(first[method].mock.callCount(), 1);
      assert.equal(second[method].mock.callCount(), 1);
    });
  }

  for (const command of ["rename-remote-session", "disconnect-remote-session"]) {
    it(`routes ${command} to the invoking window's remote session`, async (t) => {
      const rename = t.mock.method(inputController, "renameSession", () => {});
      const session = () => ({
        capabilities: { rename: true, disconnect: true },
        disconnect: t.mock.fn(),
      });
      const firstSession = session();
      const otherSession = session();
      const first = {
        executionState: "idle",
        transport: { rename() {}, ownsKernelProcess: false },
        getPluginWrapper: () => firstSession,
        destroy() {},
      };
      const second = {
        executionState: "idle",
        transport: { rename() {}, ownsKernelProcess: false },
        getPluginWrapper: () => otherSession,
        destroy() {},
      };
      store.runningKernels = [first, second];
      const item = (kernel) => ({
        getTitle: () => "Kernel Client",
        getJupyterKernel: () => kernel,
        element: document.createElement("div"),
      });
      await lumine.workspace.open(item(first));
      const main = lumine.workspace.getMainWindow();
      const otherItem = item(second);
      await lumine.workspace.open(otherItem, { split: "right" });
      await lumine.workspace.detachPane(lumine.workspace.paneForItem(otherItem));
      store.updateActivePaneItem(otherItem);

      await lumine.commands.dispatch(main.getElement(), `jupyter-repl:${command}`);

      if (command === "rename-remote-session") {
        assert.ok(
          rename.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [firstSession])),
        );
        assert.equal(rename.mock.callCount(), 1);
      } else {
        assert.equal(firstSession.disconnect.mock.callCount(), 1);
        assert.equal(otherSession.disconnect.mock.callCount(), 0);
      }
    });
  }

  for (const [command, method] of [
    ["open-terminal", "openJupyterConsole"],
    ["spawn-terminal", "spawnJupyterConsole"],
    ["copy-console-command", "copyJupyterConsoleCommand"],
  ]) {
    it(`captures the invoking window's kernel for ${command}`, async (t) => {
      const kernel = () => ({
        executionState: "idle",
        transport: { connectionFile: "kernel.json" },
        destroy() {},
      });
      const first = kernel();
      const second = kernel();
      store.runningKernels = [first, second];
      const item = (value) => ({
        getTitle: () => "Kernel Client",
        getJupyterKernel: () => value,
        element: document.createElement("div"),
      });
      await lumine.workspace.open(item(first));
      const main = lumine.workspace.getMainWindow();
      const otherItem = item(second);
      await lumine.workspace.open(otherItem, { split: "right" });
      await lumine.workspace.detachPane(lumine.workspace.paneForItem(otherItem));
      store.updateActivePaneItem(otherItem);
      const terminal = mainModule.consumeTerminal({});
      const spawn = mainModule.consumeTerminalSpawn({});
      const launch = t.mock.method(requireCurrent("./lib/launch-jupyter"), method, async () => {});
      try {
        await lumine.commands.dispatch(main.getElement(), `jupyter-repl:${command}`);
        const args = launch.mock.calls.at(-1).arguments;
        const context = args[args.length - 1];
        assert.equal(context.kernel, first);
      } finally {
        terminal.dispose();
        spawn.dispose();
      }
    });
  }
});
