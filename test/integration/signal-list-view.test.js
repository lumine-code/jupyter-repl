const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const SignalListView = require("../../lib/services/consumed/status-bar/signal-list-view");
/* global conditionPromise */

describe("SignalListView", () => {
  let handler, store, view;

  beforeEach((t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    handler = t.mock.fn();
    store = { kernel: { transport: {} } };
    view = new SignalListView(store, handler);
  });

  afterEach(() => {
    view.destroy();
  });

  it("loads a stable snapshot and runs its explicit primary action", async () => {
    await view.selectListHost.show();

    assert.deepEqual(
      view.selectList.getItems().map((item) => item.command),
      [
        "interrupt-kernel",
        "restart-kernel",
        "shutdown-kernel",
        "open-jupyter-console",
        "spawn-jupyter-console",
      ],
    );

    await view.selectList.selectItemById("restart-kernel");
    await view.selectList.confirmSelection();

    assert.equal(handler.mock.callCount(), 1);
    const [item, receivedStore] = handler.mock.calls.at(-1).arguments;
    assert.equal(item.command, "restart-kernel");
    assert.equal(receivedStore, store);
    assert.equal(view.selectListHost.isVisible(), false);
  });

  for (const executionState of ["recovering", "unresponsive"]) {
    it(`only offers recovery commands while the kernel is ${executionState}`, async () => {
      store.kernel.executionState = executionState;

      await view.selectListHost.show();

      assert.deepEqual(
        view.selectList.getItems().map((item) => item.command),
        ["restart-kernel", "shutdown-kernel"],
      );
    });
  }

  it("offers a safe disconnect even while a remote attachment is unresponsive", async () => {
    store.kernel.transport = { lifecycle: "unresponsive", ownsKernelProcess: false };
    await view.selectListHost.show();

    assert.deepEqual(
      view.selectList.getItems().map((item) => item.command),
      ["restart-kernel", "shutdown-kernel", "disconnect-kernel"],
    );
  });

  it("offers recovery for a stopped local process that can be replaced", async () => {
    store.kernel.transport = { lifecycle: "dead", canRestart: true };
    await view.selectListHost.show();

    assert.deepEqual(
      view.selectList.getItems().map((item) => item.command),
      ["restart-kernel", "shutdown-kernel"],
    );
  });

  it("runs repeated kernel actions in keep-open mode", async () => {
    await view.selectListHost.show();
    await view.selectList.runAction("select-list:toggle-keep-open");

    for (const command of ["interrupt-kernel", "restart-kernel"]) {
      await view.selectList.selectItemById(command);
      await view.selectList.confirmSelection();
      assert.equal(handler.mock.calls.at(-1).arguments[0].command, command);
      assert.equal(view.selectListHost.isVisible(), true);
    }
    assert.equal(handler.mock.callCount(), 2);
  });

  it("waits for a command once and refreshes lifecycle choices without losing its query", async () => {
    let finish;
    handler.mock.mockImplementation(
      (
        (value) => () =>
          value
      )(new Promise((resolve) => (finish = resolve))),
    );
    await view.selectListHost.show();
    const list = view.selectList;
    await list.runAction("select-list:toggle-keep-open");
    await list.setQuery("kernel");
    await list.selectItemById("restart-kernel");
    const first = list.confirmSelection();
    const second = list.confirmSelection();
    await conditionPromise(() => handler.mock.callCount() === 1);
    assert.equal(list.isActionPending(), true);
    store.kernel.transport.lifecycle = "recovering";
    finish();
    await Promise.all([first, second]);

    assert.equal(handler.mock.callCount(), 1);
    assert.equal(list.getQuery(), "kernel");
    assert.equal(list.getSelectedItem().command, "restart-kernel");
    assert.deepEqual(
      list.getItems().map((item) => item.command),
      ["restart-kernel", "shutdown-kernel"],
    );
    assert.equal(view.selectListHost.isVisible(), true);
  });

  it("leaves a newer session alone when an older command finishes", async (t) => {
    let finish;
    handler.mock.mockImplementation(
      (
        (value) => () =>
          value
      )(new Promise((resolve) => (finish = resolve))),
    );
    await view.selectListHost.show();
    const list = view.selectList;
    await list.runAction("select-list:toggle-keep-open");
    const pending = list.confirmSelection();
    await conditionPromise(() => handler.mock.callCount() === 1);
    view.selectListHost.hide();
    store.kernel.transport.lifecycle = "recovering";
    await view.selectListHost.show();
    await list.setQuery("restart");
    const publish = t.mock.method(list, "setItems");
    finish();
    await pending;

    assert.equal(publish.mock.callCount(), 0);
    assert.equal(list.getQuery(), "restart");
    assert.equal(view.selectListHost.isVisible(), true);
  });

  it("reports asynchronous command failures through the retained list", async () => {
    const error = new Error("Kernel command failed");
    handler.mock.mockImplementation(
      (
        (error) => () =>
          Promise.reject(error)
      )(error),
    );
    await view.selectListHost.show();
    await view.selectList.runAction("select-list:toggle-keep-open");
    await assert.rejects(
      view.selectList.confirmSelection(),
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(error),
    );
    assert.equal(view.selectList.getStatus().message, error.message);
    assert.equal(view.selectListHost.isVisible(), true);
  });

  it("removes commands after the selected kernel has shut down", async () => {
    handler.mock.mockImplementation(() => {
      store.kernel.transport.lifecycle = "dead";
    });
    await view.selectListHost.show();
    await view.selectList.runAction("select-list:toggle-keep-open");
    await view.selectList.selectItemById("shutdown-kernel");
    await view.selectList.confirmSelection();
    assert.deepEqual(view.selectList.getItems(), []);
    assert.equal(view.selectListHost.isVisible(), true);
  });

  it("disables commands that become unavailable after the opening snapshot", async () => {
    await view.selectListHost.show();
    const list = view.selectList;
    await list.selectItemById("interrupt-kernel");
    store.kernel.transport.lifecycle = "recovering";
    const command = "jupyter-repl:run-selected-kernel-command";
    assert.equal(
      lumine.commands.canDispatch(list.getElement(), command, list.getActionContext()),
      false,
    );
    assert.equal(lumine.commands.dispatch(list.getElement(), command), null);
    assert.equal(await view.runCommand(list.getSelectedItem()), false);
    assert.equal(handler.mock.callCount(), 0);
  });
});
