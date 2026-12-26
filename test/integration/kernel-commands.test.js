const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
let services = require("../../lib/services");
let store = require("../../lib/store");

const PACKAGE_PATH = path.join(__dirname, "../..");
/* global conditionPromise */

describe("kernel commands picker command", () => {
  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
    await lumine.packages.activatePackage(PACKAGE_PATH);
    services = require("../../lib/services");
    store = require("../../lib/store");
  });

  afterEach(async () => {
    await lumine.packages.deactivatePackage("jupyter-repl");
  });

  it("disables kernel controls without blocking kernel setup when no kernel is running", (t) => {
    const warning = t.mock.method(lumine.notifications, "addWarning", () => {});

    const result = lumine.commands.dispatch(
      lumine.views.getView(lumine.workspace),
      "jupyter-repl:toggle-kernel-commands",
    );

    assert.equal(result, null);
    assert.equal(warning.mock.callCount(), 0);
    const target = lumine.workspace.getElement();
    for (const command of [
      "interrupt-kernel",
      "restart-kernel",
      "shutdown-kernel",
      "rename-remote-session",
      "copy-console-command",
    ])
      assert.equal(lumine.commands.canDispatch(target, `jupyter-repl:${command}`), false);
    assert.equal(lumine.commands.canDispatch(target, "jupyter-repl:start-local-kernel"), true);
  });

  it("opens the same kernel command picker used by the status bar", async (t) => {
    const kernel = { destroy: t.mock.fn() };
    store.runningKernels = [kernel];
    const item = {
      getTitle: () => "Kernel client",
      getJupyterKernel: () => kernel,
      canCopy: () => false,
      element: document.createElement("div"),
    };
    await lumine.workspace.open(item);
    store.updateActivePaneItem(item);
    const showKernelCommands = t.mock.method(
      services.consumed.statusBar,
      "showKernelCommands",
      () => {},
    );

    lumine.commands.dispatch(
      lumine.views.getView(lumine.workspace),
      "jupyter-repl:toggle-kernel-commands",
    );

    assert.ok(showKernelCommands.mock.callCount() > 0);
    const [commandStore, handleKernelCommand] = showKernelCommands.mock.calls.at(-1).arguments;
    assert.equal(commandStore.kernel, kernel);
    assert.equal(typeof handleKernelCommand, "function");
  });

  it("does not attach another console to a quarantined kernel", async (t) => {
    const kernel = {
      executionState: "busy",
      transport: { lifecycle: "recovering", connectionFile: "kernel.json" },
      destroy: t.mock.fn(),
    };
    store.runningKernels = [kernel];
    const item = {
      getJupyterKernel: () => kernel,
      getTitle: () => "Kernel Client",
      element: document.createElement("div"),
    };
    await lumine.workspace.open(item);
    store.updateActivePaneItem(item);
    const launcher = require("../../lib/launch-jupyter");
    const open = t.mock.method(launcher, "openJupyterConsole", () => {});
    const warning = t.mock.method(lumine.notifications, "addWarning", () => {});

    lumine.commands.dispatch(lumine.views.getView(lumine.workspace), "jupyter-repl:open-terminal");

    assert.equal(open.mock.callCount(), 0);
    assert.equal(warning.mock.callCount(), 0);
    assert.equal(
      lumine.commands.canDispatch(lumine.workspace.getElement(), "jupyter-repl:open-terminal"),
      false,
    );
    assert.equal(
      lumine.commands.canDispatch(lumine.workspace.getElement(), "jupyter-repl:restart-kernel"),
      true,
    );
    kernel.transport.lifecycle = "ready";
    assert.equal(
      lumine.commands.canDispatch(lumine.workspace.getElement(), "jupyter-repl:open-terminal"),
      true,
    );
  });

  it("keeps pending terminal work with its provider and uses the surviving provider for later dispatches", async (t) => {
    const kernel = {
      executionState: "idle",
      transport: { lifecycle: "ready", connectionFile: "first-kernel.json" },
      destroy: t.mock.fn(),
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
    const run = t.mock.fn(
      (
        (value) => () =>
          value
      )(work.promise),
    );
    const originalRun = t.mock.fn(async () => {});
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
      assert.equal(run.mock.callCount(), 1);
      const [commands] = run.mock.calls[0].arguments;
      assert.equal(commands?.length, 1);
      assert.ok(commands?.[0].includes('"first-kernel.json"'));
      assert.equal(originalRun.mock.callCount(), 0);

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
      assert.equal(originalRun.mock.callCount(), 1);
      const [fallbackCommands] = originalRun.mock.calls[0].arguments;
      assert.ok(fallbackCommands?.[0].includes('"other-kernel.json"'));
      assert.equal(completed, false);
      work.resolve();
      await dispatched;
      assert.equal(completed, true);
    } finally {
      work.resolve();
      replacement.dispose();
      original.dispose();
    }

    const notify = t.mock.method(lumine.notifications, "addError", () => {});
    await lumine.commands.dispatch(target, "jupyter-repl:open-terminal");
    assert.equal(notify.mock.callCount(), 1);
    const [title, options] = notify.mock.calls[0].arguments;
    assert.equal(title, "jupyter-repl");
    assert.ok(options?.description.includes("No terminal service available"));
    assert.equal(run.mock.callCount(), 1);
    assert.equal(originalRun.mock.callCount(), 1);
  });

  for (const [command, method] of [
    ["restart-kernel", "restart"],
    ["shutdown-kernel", "shutdownAndDestroy"],
    ["disconnect-kernel", "disconnect"],
  ]) {
    it(`keeps the picker callback pending until ${command} finishes`, async (t) => {
      let finish;
      const operation = t.mock.fn(
        (
          (value) => () =>
            value
        )(new Promise((resolve) => (finish = resolve))),
      );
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
        assert.equal(
          lumine.commands.canDispatch(
            lumine.workspace.getElement(),
            "jupyter-repl:disconnect-remote-session",
          ),
          true,
        );
      }
      const show = t.mock.method(services.consumed.statusBar, "showKernelCommands", () => {});
      await lumine.commands.dispatch(
        lumine.workspace.getElement(),
        "jupyter-repl:toggle-kernel-commands",
      );
      const [context, handle] = show.mock.calls.at(-1).arguments;
      let settled = false;
      const pending = handle({ command }, context).then((result) => {
        settled = true;
        return result;
      });
      await conditionPromise(() => operation.mock.callCount() === 1);
      assert.equal(settled, false);
      finish("completed");
      assert.equal(await pending, "completed");
    });
  }
});
