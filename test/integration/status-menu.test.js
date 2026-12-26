const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("kernel status action menu", () => {
  let consumer, lease, element, store;
  beforeEach(async () => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    lumine.workspace.getElement().focus();
    const pack = await lumine.packages.activatePackage("jupyter-repl");
    const requireCurrent = require("node:module").createRequire(
      require("node:path").join(pack.path, "package.json"),
    );
    const { StatusBarConsumer } = requireCurrent("./lib/services/consumed/status-bar/status-bar");
    consumer = new StatusBarConsumer();
    store = {
      kernel: {
        displayName: "Test",
        executionState: "idle",
        onDidChangeStatus: () => ({ dispose() {} }),
      },
      subscriptions: { add() {}, remove() {} },
      onDidChangeCurrentKernel: () => ({ dispose() {} }),
    };
    lease = consumer.addStatusBar(store, {
      addLeftTile({ item }) {
        element = item;
        lumine.workspace.getElement().appendChild(item);
        return { destroy: () => item.remove() };
      },
    });
  });
  afterEach(async () => {
    lease.dispose();
    consumer.dispose();
    await lumine.packages.deactivatePackage("jupyter-repl");
  });
  it("offers only the command picker with its shortcut", () => {
    const items = lumine.contextMenu.templateForElement(element);
    const keys = process.platform === "darwin" ? "⌥J K M" : "Alt+J K M";
    assert.deepEqual(
      items.map((item) => item.command),
      ["jupyter-repl:toggle-kernel-commands"],
    );
    assert.equal(items[0].keyBindingLabel, keys);
    const popup = lumine.contextMenu.show(element, items);
    try {
      assert.equal(popup.rootList.items[0].keystrokeElement.textContent, keys);
    } finally {
      popup.close();
    }
  });
  it("keeps recovery actions inside the picker", () => {
    store.kernel.transport = { lifecycle: "recovering" };
    assert.deepEqual(
      lumine.contextMenu.templateForElement(element).map((item) => item.command),
      ["jupyter-repl:toggle-kernel-commands"],
    );
  });
  it("keeps right click inert, exposes middle interrupt and removes its menu", (t) => {
    const dispatch = t.mock.method(lumine.commands, "dispatch", () => {});
    element.dispatchEvent(new MouseEvent("click", { button: 2 }));
    assert.equal(dispatch.mock.callCount(), 0);
    element.dispatchEvent(new MouseEvent("auxclick", { button: 1 }));
    assert.equal(dispatch.mock.calls.at(-1).arguments[1], "jupyter-repl:run-kernel-command");
    assert.equal(dispatch.mock.calls.at(-1).arguments[2].command, "interrupt-kernel");
    lease.dispose();
    assert.deepEqual(lumine.contextMenu.templateForElement(element), []);
  });
});

describe("kernel menu execution context", () => {
  let store;
  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    globalThis.attachToDOM(lumine.workspace.getElement());
    const pack = await lumine.packages.activatePackage("jupyter-repl");
    const requireCurrent = require("node:module").createRequire(
      require("node:path").join(pack.path, "package.json"),
    );
    store = requireCurrent("./lib/store");
  });
  afterEach(async () => {
    await lumine.packages.deactivatePackage("jupyter-repl");
  });
  it("acts on the window's captured kernel instead of the shared session selection", async (t) => {
    const first = {
      interrupt: t.mock.fn(),
      destroy() {},
      executionState: "idle",
    };
    const second = {
      interrupt: t.mock.fn(),
      destroy() {},
      executionState: "idle",
    };
    store.runningKernels = [first, second];
    const item = (kernel) => ({
      getTitle: () => "Kernel Client",
      getJupyterKernel: () => kernel,
      canCopy: () => false,
      element: document.createElement("div"),
    });
    await lumine.workspace.open(item(first));
    store.updateActivePaneItem(item(second));
    const detail = { command: "interrupt-kernel", kernelContext: { kernel: first } };
    await lumine.commands.dispatch(
      lumine.workspace.getElement(),
      "jupyter-repl:run-kernel-command",
      detail,
    );
    assert.equal(first.interrupt.mock.callCount(), 1);
    assert.equal(second.interrupt.mock.callCount(), 0);
    await lumine.workspace.open(item(second));
    const warning = t.mock.method(lumine.notifications, "addWarning", () => {});
    await lumine.commands.dispatch(
      lumine.workspace.getElement(),
      "jupyter-repl:run-kernel-command",
      detail,
    );
    assert.equal(first.interrupt.mock.callCount(), 1);
    assert.equal(second.interrupt.mock.callCount(), 0);
    assert.ok(warning.mock.callCount() > 0);
  });
});
