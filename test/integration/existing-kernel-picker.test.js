const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
let ExistingKernelPicker = require("../../lib/existing-kernel-picker");
let adapterIntegration = require("../../lib/adapter-integration");
let store = require("../../lib/store");
/* global conditionPromise */

describe("existing kernel picker", () => {
  let picker;

  beforeEach((t) => {
    ExistingKernelPicker = require("../../lib/existing-kernel-picker");
    adapterIntegration = require("../../lib/adapter-integration");
    store = require("../../lib/store");
    store.runningKernels = [
      {
        id: "python",
        displayName: "Python 3",
        transport: {},
        kernelSpec: { name: "python3", language: "python" },
      },
      {
        id: "r",
        displayName: "R",
        transport: {},
        kernelSpec: { name: "ir", language: "R" },
      },
    ];
    t.mock.method(
      store,
      "getFilesForKernel",
      (
        (value) => () =>
          value
      )([]),
    );
    picker = new ExistingKernelPicker();
  });

  afterEach(() => {
    picker.destroy();
    store.runningKernels = [];
  });

  async function flushPromises() {
    for (let index = 0; index < 10; index++) await Promise.resolve();
  }

  it("offers every running kernel to a notebook adapter", async () => {
    picker.toggle({ adapter: {}, grammar: { name: "Python", scopeName: "source.python" } });
    await flushPromises();

    assert.deepEqual(picker.selectList.getItems(), store.runningKernels);
  });

  it("binds to the adapter context captured when the picker opened", (t) => {
    const context = { adapter: { name: "captured adapter" } };
    t.mock.method(adapterIntegration, "bindAdapterKernel", async () => true);

    picker.toggle(context);
    picker.selectKernel(store.runningKernels[1]);

    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        adapterIntegration.bindAdapterKernel.mock.calls,
        [context, store.runningKernels[1]],
      ),
    );
  });

  it("does not bind an ordinary file whose captured editor was destroyed", (t) => {
    const editor = { isDestroyed: () => true, getPath: () => "C:\\work\\gone.py" };
    t.mock.method(store, "newKernel", () => {});

    picker.toggle({
      filePath: editor.getPath(),
      editor,
      grammar: { name: "Python", scopeName: "source.python" },
    });
    picker.selectKernel(store.runningKernels[0]);

    assert.equal(store.newKernel.mock.callCount(), 0);
  });

  it("reuses the captured adapter for repeated selections until the picker closes", async (t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    const context = { adapter: { name: "captured adapter" } };
    t.mock.method(adapterIntegration, "bindAdapterKernel", async () => true);
    await picker.toggle(context);
    await picker.selectList.runAction("select-list:toggle-keep-open");

    for (const kernel of store.runningKernels) {
      await picker.selectList.selectItem(kernel);
      await picker.selectList.confirmSelection();
      assert.deepEqual(adapterIntegration.bindAdapterKernel.mock.calls.at(-1).arguments, [
        context,
        kernel,
      ]);
      assert.equal(picker.selectListHost.isVisible(), true);
    }

    picker.selectListHost.cancel();
    assert.equal(picker._context, null);
  });

  it("removes retired kernel rows after binding and rejects their former identities", async (t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    const [retired, current] = store.runningKernels;
    const binding = t.mock.method(adapterIntegration, "bindAdapterKernel", async () => {
      store.runningKernels = [current];
      return true;
    });
    await picker.toggle({ adapter: {} });
    const list = picker.selectList;
    await list.runAction("select-list:toggle-keep-open");
    await list.setQuery("R");
    await list.selectItem(current);
    await list.confirmSelection();

    assert.deepEqual(list.getItems(), [current]);
    assert.equal(list.getSelectedItem(), current);
    assert.equal(list.getQuery(), "R");
    assert.equal(picker.selectListHost.isVisible(), true);
    assert.equal(await picker.selectKernel(retired), false);
    assert.equal(binding.mock.callCount(), 1);
  });

  it("does not publish an older binding into a reopened picker", async (t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    let finish;
    const binding = t.mock.method(
      adapterIntegration,
      "bindAdapterKernel",
      (
        (value) => () =>
          value
      )(new Promise((resolve) => (finish = resolve))),
    );
    const context = { adapter: {} };
    await picker.toggle(context);
    const list = picker.selectList;
    await list.runAction("select-list:toggle-keep-open");
    const pending = list.confirmSelection();
    await conditionPromise(() => binding.mock.callCount() === 1);
    picker.selectListHost.hide();
    await picker.toggle(context);
    const update = t.mock.method(list, "setItems");
    finish(true);
    await pending;

    assert.equal(update.mock.callCount(), 0);
    assert.equal(picker.selectListHost.isVisible(), true);
  });

  it("disables a stale selected kernel before its obsolete row can dispatch", async (t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    const binding = t.mock.method(adapterIntegration, "bindAdapterKernel", async () => true);
    await picker.toggle({ adapter: {} });
    const list = picker.selectList;
    const retired = list.getSelectedItem();
    store.runningKernels = store.runningKernels.filter((kernel) => kernel !== retired);
    assert.equal(
      lumine.commands.canDispatch(
        list.getElement(),
        "jupyter-repl:connect-existing-kernel",
        list.getActionContext(),
      ),
      false,
    );
    assert.equal(
      lumine.commands.dispatch(list.getElement(), "jupyter-repl:connect-existing-kernel"),
      null,
    );
    assert.equal(await picker.selectKernel(retired), false);
    assert.equal(binding.mock.callCount(), 0);
  });
});
