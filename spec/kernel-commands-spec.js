const path = require("path");
let services = require("../lib/services");
let store = require("../lib/store");

const PACKAGE_PATH = path.join(__dirname, "..");
/* global conditionPromise */

describe("kernel commands picker command", () => {
  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    jasmine.attachToDOM(lumine.views.getView(lumine.workspace));
    await lumine.packages.activatePackage(PACKAGE_PATH);
    services = require("../lib/services");
    store = require("../lib/store");
  });

  afterEach(async () => {
    await lumine.packages.deactivatePackage("jupyter-repl");
  });

  it("disables kernel controls without blocking kernel setup when no kernel is running", () => {
    const warning = spyOn(lumine.notifications, "addWarning");

    const result = lumine.commands.dispatch(
      lumine.views.getView(lumine.workspace),
      "jupyter-repl:toggle-kernel-commands",
    );

    expect(result).toBeNull();
    expect(warning).not.toHaveBeenCalled();
    const target = lumine.workspace.getElement();
    for (const command of [
      "interrupt-kernel",
      "restart-kernel",
      "shutdown-kernel",
      "rename-remote-session",
      "copy-console-command",
    ])
      expect(lumine.commands.canDispatch(target, `jupyter-repl:${command}`)).toBe(false);
    expect(lumine.commands.canDispatch(target, "jupyter-repl:start-local-kernel")).toBe(true);
  });

  it("opens the same kernel command picker used by the status bar", async () => {
    const kernel = { destroy: jasmine.createSpy("destroy") };
    store.runningKernels = [kernel];
    const item = {
      getTitle: () => "Kernel client",
      getJupyterKernel: () => kernel,
      canCopy: () => false,
      element: document.createElement("div"),
    };
    await lumine.workspace.open(item);
    store.updateActivePaneItem(item);
    const showKernelCommands = spyOn(services.consumed.statusBar, "showKernelCommands");

    lumine.commands.dispatch(
      lumine.views.getView(lumine.workspace),
      "jupyter-repl:toggle-kernel-commands",
    );

    expect(showKernelCommands).toHaveBeenCalled();
    const [commandStore, handleKernelCommand] = showKernelCommands.calls.mostRecent().args;
    expect(commandStore.kernel).toBe(kernel);
    expect(typeof handleKernelCommand).toBe("function");
  });

  it("does not attach another console to a quarantined kernel", async () => {
    const kernel = {
      executionState: "busy",
      transport: { lifecycle: "recovering", connectionFile: "kernel.json" },
      destroy: jasmine.createSpy("destroy"),
    };
    store.runningKernels = [kernel];
    const item = {
      getJupyterKernel: () => kernel,
      getTitle: () => "Kernel Client",
      element: document.createElement("div"),
    };
    await lumine.workspace.open(item);
    store.updateActivePaneItem(item);
    const launcher = require("../lib/launch-jupyter");
    const open = spyOn(launcher, "openJupyterConsole");
    const warning = spyOn(lumine.notifications, "addWarning");

    lumine.commands.dispatch(lumine.views.getView(lumine.workspace), "jupyter-repl:open-terminal");

    expect(open).not.toHaveBeenCalled();
    expect(warning).not.toHaveBeenCalled();
    expect(
      lumine.commands.canDispatch(lumine.workspace.getElement(), "jupyter-repl:open-terminal"),
    ).toBe(false);
    expect(
      lumine.commands.canDispatch(lumine.workspace.getElement(), "jupyter-repl:restart-kernel"),
    ).toBe(true);
    kernel.transport.lifecycle = "ready";
    expect(
      lumine.commands.canDispatch(lumine.workspace.getElement(), "jupyter-repl:open-terminal"),
    ).toBe(true);
  });

  it("keeps pending terminal work with its provider and uses the surviving provider for later dispatches", async () => {
    const kernel = {
      executionState: "idle",
      transport: { lifecycle: "ready", connectionFile: "first-kernel.json" },
      destroy: jasmine.createSpy("destroy"),
    };
    store.runningKernels = [kernel];
    const item = {
      getJupyterKernel: () => kernel,
      getTitle: () => "Kernel Client",
      element: document.createElement("div"),
    };
    await lumine.workspace.open(item);
    store.updateActivePaneItem(item);
    const work = Promise.withResolvers();
    const run = jasmine.createSpy("replacement run").and.returnValue(work.promise);
    const originalRun = jasmine.createSpy("original run").and.resolveTo();
    const { serviceHub } = lumine.packages;
    const original = serviceHub.provide("terminal", "1.0.0", { run: originalRun });
    const replacement = serviceHub.provide("terminal", "1.0.0", { run });

    const target = lumine.workspace.getElement();
    try {
      let completed = false;
      const dispatched = lumine.commands.dispatch(target, "jupyter-repl:open-terminal").then(() => {
        completed = true;
      });
      await Promise.resolve();
      expect(run).toHaveBeenCalledTimes(1);
      const [commands] = run.calls.argsFor(0);
      expect(commands?.length).toBe(1);
      expect(commands?.[0]).toContain('"first-kernel.json"');
      expect(originalRun).not.toHaveBeenCalled();

      const otherKernel = {
        executionState: "idle",
        transport: { lifecycle: "ready", connectionFile: "other-kernel.json" },
        destroy() {},
      };
      store.runningKernels = [kernel, otherKernel];
      await lumine.workspace.open({
        getJupyterKernel: () => otherKernel,
        getTitle: () => "Other Kernel Client",
        element: document.createElement("div"),
      });
      replacement.dispose();
      await lumine.commands.dispatch(target, "jupyter-repl:open-terminal");
      expect(originalRun).toHaveBeenCalledTimes(1);
      const [fallbackCommands] = originalRun.calls.argsFor(0);
      expect(fallbackCommands?.[0]).toContain('"other-kernel.json"');
      expect(completed).toBeFalse();
      work.resolve();
      await dispatched;
      expect(completed).toBeTrue();
    } finally {
      work.resolve();
      replacement.dispose();
      original.dispose();
    }

    const notify = spyOn(lumine.notifications, "addError");
    await lumine.commands.dispatch(target, "jupyter-repl:open-terminal");
    expect(notify).toHaveBeenCalledTimes(1);
    const [title, options] = notify.calls.argsFor(0);
    expect(title).toBe("jupyter-repl");
    expect(options?.description).toContain("No terminal service available");
    expect(run).toHaveBeenCalledTimes(1);
    expect(originalRun).toHaveBeenCalledTimes(1);
  });

  for (const [command, method] of [
    ["restart-kernel", "restart"],
    ["shutdown-kernel", "shutdownAndDestroy"],
    ["disconnect-kernel", "disconnect"],
  ]) {
    it(`keeps the picker callback pending until ${command} finishes`, async () => {
      let finish;
      const operation = jasmine
        .createSpy(method)
        .and.returnValue(new Promise((resolve) => (finish = resolve)));
      const session = { capabilities: { disconnect: true }, disconnect: operation };
      const kernel = {
        executionState: "idle",
        transport:
          method === "disconnect"
            ? { lifecycle: "unresponsive", ownsKernelProcess: false }
            : { lifecycle: "ready" },
        [method]: operation,
        getPluginWrapper: () => session,
        destroy() {},
      };
      store.runningKernels = [kernel];
      await lumine.workspace.open({
        getJupyterKernel: () => kernel,
        getTitle: () => "Kernel Client",
        element: document.createElement("div"),
      });
      if (method === "disconnect") {
        expect(
          lumine.commands.canDispatch(
            lumine.workspace.getElement(),
            "jupyter-repl:disconnect-remote-session",
          ),
        ).toBe(true);
      }
      const show = spyOn(services.consumed.statusBar, "showKernelCommands");
      await lumine.commands.dispatch(
        lumine.workspace.getElement(),
        "jupyter-repl:toggle-kernel-commands",
      );
      const [context, handle] = show.calls.mostRecent().args;
      let settled = false;
      const pending = handle({ command }, context).then((result) => {
        settled = true;
        return result;
      });
      await conditionPromise(() => operation.calls.count() === 1);
      expect(settled).toBe(false);
      finish("completed");
      expect(await pending).toBe("completed");
    });
  }
});
