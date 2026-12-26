const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const KernelPicker = require("../../lib/kernel-picker");
/* global conditionPromise */

describe("KernelPicker capabilities", () => {
  let picker;

  afterEach(() => picker?.destroy());

  it("updates a long magic comment from its prefix and length alone", async (t) => {
    const editor = lumine.workspace.buildTextEditor();
    picker = new KernelPicker([]);
    picker._context = { editor };
    const buffer = editor.getBuffer();
    const length = 512 * 1024 * 1024;
    try {
      t.mock.method(
        editor,
        "getCommentDelimitersForBufferPosition",
        (
          (value) => () =>
            Promise.resolve(value)
        )({ line: "# " }),
      );
      t.mock.method(buffer, "lineLengthForRow", () => length);
      t.mock.method(buffer, "lineForRow", () => {
        throw new Error("unexpected full line");
      });
      t.mock.method(
        buffer,
        "getTextInRange",
        (
          (value) => () =>
            value
        )("#:: old".padEnd(4096, "x")),
      );
      t.mock.method(buffer, "setTextInRange", () => {});
      await picker.insertKernelComment({ name: "python3" });
      assert.deepEqual(
        buffer.getTextInRange.mock.calls.map((call) => call.arguments),
        [
          [
            [
              [0, 0],
              [0, 4096],
            ],
          ],
        ],
      );
      assert.deepEqual(
        buffer.setTextInRange.mock.calls.map((call) => call.arguments),
        [
          [
            [
              [0, 0],
              [0, length],
            ],
            "#:: python3",
          ],
        ],
      );
    } finally {
      editor.destroy();
    }
  });

  it("leaves a renamed editor alone if its comment syntax arrives late", async (t) => {
    const editor = lumine.workspace.buildTextEditor();
    picker = new KernelPicker([]);
    picker._context = { editor };
    const delimiters = Promise.withResolvers();
    try {
      editor.setText("#!/usr/bin/env python");
      t.mock.method(editor, "getPath", () => "old.py");
      t.mock.method(
        editor,
        "getCommentDelimitersForBufferPosition",
        (
          (value) => () =>
            value
        )(delimiters.promise),
      );
      const pending = picker.insertKernelComment({ name: "python3" });
      editor.getPath.mock.mockImplementation(() => "new.py");
      delimiters.resolve({ line: "#" });
      await pending;
      assert.equal(editor.getText(), "#!/usr/bin/env python");
    } finally {
      editor.destroy();
    }
  });

  it("retires the comment action while its delimiter lookup is still pending", async (t) => {
    const editor = lumine.workspace.buildTextEditor();
    picker = new KernelPicker([]);
    picker._context = { editor };
    const delimiters = Promise.withResolvers();
    const controller = new AbortController();
    try {
      t.mock.method(
        editor,
        "getCommentDelimitersForBufferPosition",
        (
          (value) => () =>
            value
        )(delimiters.promise),
      );
      const pending = picker.insertKernelComment({ name: "python3" }, controller.signal);
      controller.abort();
      await pending;
      delimiters.resolve({ line: "#" });
      await globalThis.flushMicrotasks();
      assert.equal(editor.getText(), "");
    } finally {
      editor.destroy();
    }
  });

  it("releases a comment lookup on cancellation and keeps the reopened picker independent", async (t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    const first = lumine.workspace.buildTextEditor();
    const second = lumine.workspace.buildTextEditor();
    const delimiters = Promise.withResolvers();
    picker = new KernelPicker([{ name: "python3", display_name: "Python 3" }]);
    const action = "jupyter-repl:insert-kernel-comment";
    try {
      const lookup = t.mock.method(
        first,
        "getCommentDelimitersForBufferPosition",
        (
          (value) => () =>
            value
        )(delimiters.promise),
      );
      t.mock.method(
        second,
        "getCommentDelimitersForBufferPosition",
        (
          (value) => () =>
            Promise.resolve(value)
        )({ line: "#" }),
      );
      await picker.toggle({ editor: first });
      await picker.selectList.selectIndex(0);
      const pending = picker.selectList.runAction(action);
      await conditionPromise(() => lookup.mock.callCount() > 0);
      picker.selectListHost.cancel();
      await picker.toggle({ editor: second });
      await pending;
      delimiters.resolve({ line: "#" });
      await globalThis.flushMicrotasks();
      assert.equal(first.getText(), "");
      assert.equal(second.getText(), "");
      assert.equal(picker.selectListHost.isVisible(), true);
      await picker.selectList.selectIndex(0);
      await picker.selectList.runAction(action);
      assert.equal(second.lineTextForBufferRow(0), "#:: python3");
    } finally {
      delimiters.resolve(null);
      first.destroy();
      second.destroy();
    }
  });

  it("omits the file-mutating kernel-comment action for notebook adapters", () => {
    picker = new KernelPicker([{ name: "python3", display_name: "Python 3", language: "python" }], {
      allowKernelComment: false,
    });

    assert.deepEqual(
      picker.selectList.props.actions.map((action) => action.command),
      ["jupyter-repl:select-kernel", "jupyter-repl:refresh-kernel-list"],
    );
    assert.equal(picker.selectList.supportsKeepOpen(), false);
    assert.ok(
      !picker.selectList
        .getAvailableActions()
        .map(({ command }) => command)
        .includes("select-list:toggle-keep-open"),
    );
  });

  it("does not render a refresh that finishes after the picker is destroyed", async (t) => {
    let finishRefresh;
    picker = new KernelPicker([]);
    picker.onUpdate = () => new Promise((resolve) => (finishRefresh = resolve));
    t.mock.method(
      picker.selectList,
      "setLoadingState",
      (
        (value) => () =>
          value
      )(Promise.resolve()),
    );
    t.mock.method(
      picker.selectList,
      "setItems",
      (
        (value) => () =>
          value
      )(Promise.resolve()),
    );
    t.mock.method(
      picker.selectList,
      "clearLoadingState",
      (
        (value) => () =>
          value
      )(Promise.resolve()),
    );
    const pending = picker.updateKernels();
    await Promise.resolve();
    picker.destroy();
    finishRefresh([{ name: "python3", display_name: "Python 3" }]);
    await pending;
    assert.equal(picker.selectList.setItems.mock.callCount(), 0);
    assert.equal(picker.selectList.clearLoadingState.mock.callCount(), 0);
  });

  it("cancels a visible request exactly once across hide, cancel and destruction", async (t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    picker = new KernelPicker([]);
    const cancelled = (picker.onCancelled = t.mock.fn());
    await picker.toggle();

    picker.selectListHost.hide();
    picker.selectListHost.cancel();
    picker.destroy();

    assert.equal(cancelled.mock.callCount(), 1);
  });

  it("ignores an older kernel refresh after hiding and reopening without another refresh", async () => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    const original = { name: "python3", display_name: "Python 3" };
    picker = new KernelPicker([original]);
    await picker.toggle();
    let finish;
    picker.onUpdate = () => new Promise((resolve) => (finish = resolve));
    const pending = picker.updateKernels();
    await conditionPromise(() => finish != null);
    assert.equal(typeof finish, "function");
    assert.equal(picker.selectList.getLoadingState().message, "Loading kernels…");

    picker.selectListHost.hide();
    await picker.toggle();
    assert.equal(picker.selectList.getLoadingState(), null);
    finish([{ name: "obsolete", display_name: "Obsolete" }]);
    await pending;

    assert.deepEqual(picker.kernelSpecs, [original]);
    assert.deepEqual(picker.selectList.getItems(), [original]);
    assert.equal(picker.selectList.getLoadingState(), null);
  });

  it("settles cancellation before the request ever becomes visible", (t) => {
    picker = new KernelPicker([]);
    const cancelled = (picker.onCancelled = t.mock.fn());

    picker.selectListHost.cancel();
    picker.destroy();

    assert.equal(cancelled.mock.callCount(), 1);
  });

  it("starts a new settlement on a fresh opening", async (t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    picker = new KernelPicker([]);
    const first = (picker.onCancelled = t.mock.fn());
    await picker.toggle();
    picker.selectListHost.hide();

    const second = (picker.onCancelled = t.mock.fn());
    await picker.toggle();
    picker.selectListHost.cancel();
    picker.destroy();

    assert.equal(first.mock.callCount(), 1);
    assert.equal(second.mock.callCount(), 1);
  });

  it("does not cancel a new request opened by the previous cancellation callback", async (t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    picker = new KernelPicker([]);
    const second = t.mock.fn();
    const first = t.mock.fn(() => {
      picker.onCancelled = second;
      picker.toggle();
    });
    picker.onCancelled = first;
    await picker.toggle();

    picker.selectListHost.cancel();
    assert.equal(picker.selectListHost.isVisible(), true);
    assert.equal(first.mock.callCount(), 1);
    assert.equal(second.mock.callCount(), 0);

    picker.selectListHost.cancel();
    picker.destroy();
    assert.equal(second.mock.callCount(), 1);
  });
});
