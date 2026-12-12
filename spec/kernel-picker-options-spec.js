const KernelPicker = require("../lib/kernel-picker");
/* global conditionPromise */

describe("KernelPicker capabilities", () => {
  let picker;

  afterEach(() => picker?.destroy());

  it("updates a long magic comment from its prefix and length alone", async () => {
    const editor = lumine.workspace.buildTextEditor();
    picker = new KernelPicker([]);
    picker._context = { editor };
    const buffer = editor.getBuffer();
    const length = 512 * 1024 * 1024;
    try {
      spyOn(editor, "getCommentDelimitersForBufferPosition").and.resolveTo({ line: "# " });
      spyOn(buffer, "lineLengthForRow").and.returnValue(length);
      spyOn(buffer, "lineForRow").and.throwError("unexpected full line");
      spyOn(buffer, "getTextInRange").and.returnValue("#:: old".padEnd(4096, "x"));
      spyOn(buffer, "setTextInRange");
      await picker.insertKernelComment({ name: "python3" });
      expect(buffer.getTextInRange).toHaveBeenCalledOnceWith([
        [0, 0],
        [0, 4096],
      ]);
      expect(buffer.setTextInRange).toHaveBeenCalledOnceWith(
        [
          [0, 0],
          [0, length],
        ],
        "#:: python3",
      );
    } finally {
      editor.destroy();
    }
  });

  it("leaves a renamed editor alone if its comment syntax arrives late", async () => {
    const editor = lumine.workspace.buildTextEditor();
    picker = new KernelPicker([]);
    picker._context = { editor };
    const delimiters = Promise.withResolvers();
    try {
      editor.setText("#!/usr/bin/env python");
      spyOn(editor, "getPath").and.returnValue("old.py");
      spyOn(editor, "getCommentDelimitersForBufferPosition").and.returnValue(delimiters.promise);
      const pending = picker.insertKernelComment({ name: "python3" });
      editor.getPath.and.returnValue("new.py");
      delimiters.resolve({ line: "#" });
      await pending;
      expect(editor.getText()).toBe("#!/usr/bin/env python");
    } finally {
      editor.destroy();
    }
  });

  it("retires the comment action while its delimiter lookup is still pending", async () => {
    const editor = lumine.workspace.buildTextEditor();
    picker = new KernelPicker([]);
    picker._context = { editor };
    const delimiters = Promise.withResolvers();
    const controller = new AbortController();
    try {
      spyOn(editor, "getCommentDelimitersForBufferPosition").and.returnValue(delimiters.promise);
      const pending = picker.insertKernelComment({ name: "python3" }, controller.signal);
      controller.abort();
      await pending;
      delimiters.resolve({ line: "#" });
      await globalThis.flushMicrotasks();
      expect(editor.getText()).toBe("");
    } finally {
      editor.destroy();
    }
  });

  it("releases a comment lookup on cancellation and keeps the reopened picker independent", async () => {
    jasmine.attachToDOM(lumine.workspace.getElement());
    const first = lumine.workspace.buildTextEditor();
    const second = lumine.workspace.buildTextEditor();
    const delimiters = Promise.withResolvers();
    picker = new KernelPicker([{ name: "python3", display_name: "Python 3" }]);
    const action = "jupyter-repl:insert-kernel-comment";
    try {
      const lookup = spyOn(first, "getCommentDelimitersForBufferPosition").and.returnValue(
        delimiters.promise,
      );
      spyOn(second, "getCommentDelimitersForBufferPosition").and.resolveTo({ line: "#" });
      await picker.toggle({ editor: first });
      await picker.selectList.selectIndex(0);
      const pending = picker.selectList.runAction(action);
      await conditionPromise(() => lookup.calls.any());
      picker.selectListHost.cancel();
      await picker.toggle({ editor: second });
      await pending;
      delimiters.resolve({ line: "#" });
      await globalThis.flushMicrotasks();
      expect(first.getText()).toBe("");
      expect(second.getText()).toBe("");
      expect(picker.selectListHost.isVisible()).toBeTrue();
      await picker.selectList.selectIndex(0);
      await picker.selectList.runAction(action);
      expect(second.lineTextForBufferRow(0)).toBe("#:: python3");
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

    expect(picker.selectList.props.actions.map((action) => action.command)).toEqual([
      "jupyter-repl:select-kernel",
      "jupyter-repl:refresh-kernel-list",
    ]);
    expect(picker.selectList.supportsKeepOpen()).toBe(false);
    expect(picker.selectList.getAvailableActions().map(({ command }) => command)).not.toContain(
      "select-list:toggle-keep-open",
    );
  });

  it("does not render a refresh that finishes after the picker is destroyed", async () => {
    let finishRefresh;
    picker = new KernelPicker([]);
    picker.onUpdate = () => new Promise((resolve) => (finishRefresh = resolve));
    spyOn(picker.selectList, "setLoadingState").and.returnValue(Promise.resolve());
    spyOn(picker.selectList, "setItems").and.returnValue(Promise.resolve());
    spyOn(picker.selectList, "clearLoadingState").and.returnValue(Promise.resolve());
    const pending = picker.updateKernels();
    await Promise.resolve();
    picker.destroy();
    finishRefresh([{ name: "python3", display_name: "Python 3" }]);
    await pending;
    expect(picker.selectList.setItems).not.toHaveBeenCalled();
    expect(picker.selectList.clearLoadingState).not.toHaveBeenCalled();
  });

  it("cancels a visible request exactly once across hide, cancel and destruction", async () => {
    jasmine.attachToDOM(lumine.workspace.getElement());
    picker = new KernelPicker([]);
    const cancelled = (picker.onCancelled = jasmine.createSpy("onCancelled"));
    await picker.toggle();

    picker.selectListHost.hide();
    picker.selectListHost.cancel();
    picker.destroy();

    expect(cancelled).toHaveBeenCalledTimes(1);
  });

  it("ignores an older kernel refresh after hiding and reopening without another refresh", async () => {
    jasmine.attachToDOM(lumine.workspace.getElement());
    const original = { name: "python3", display_name: "Python 3" };
    picker = new KernelPicker([original]);
    await picker.toggle();
    let finish;
    picker.onUpdate = () => new Promise((resolve) => (finish = resolve));
    const pending = picker.updateKernels();
    await conditionPromise(() => finish != null);
    expect(finish).toEqual(jasmine.any(Function));
    expect(picker.selectList.getLoadingState().message).toBe("Loading kernels…");

    picker.selectListHost.hide();
    await picker.toggle();
    expect(picker.selectList.getLoadingState()).toBeNull();
    finish([{ name: "obsolete", display_name: "Obsolete" }]);
    await pending;

    expect(picker.kernelSpecs).toEqual([original]);
    expect(picker.selectList.getItems()).toEqual([original]);
    expect(picker.selectList.getLoadingState()).toBeNull();
  });

  it("settles cancellation before the request ever becomes visible", () => {
    picker = new KernelPicker([]);
    const cancelled = (picker.onCancelled = jasmine.createSpy("onCancelled"));

    picker.selectListHost.cancel();
    picker.destroy();

    expect(cancelled).toHaveBeenCalledTimes(1);
  });

  it("starts a new settlement on a fresh opening", async () => {
    jasmine.attachToDOM(lumine.workspace.getElement());
    picker = new KernelPicker([]);
    const first = (picker.onCancelled = jasmine.createSpy("first cancellation"));
    await picker.toggle();
    picker.selectListHost.hide();

    const second = (picker.onCancelled = jasmine.createSpy("second cancellation"));
    await picker.toggle();
    picker.selectListHost.cancel();
    picker.destroy();

    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
  });

  it("does not cancel a new request opened by the previous cancellation callback", async () => {
    jasmine.attachToDOM(lumine.workspace.getElement());
    picker = new KernelPicker([]);
    const second = jasmine.createSpy("second cancellation");
    const first = jasmine.createSpy("first cancellation").and.callFake(() => {
      picker.onCancelled = second;
      picker.toggle();
    });
    picker.onCancelled = first;
    await picker.toggle();

    picker.selectListHost.cancel();
    expect(picker.selectListHost.isVisible()).toBe(true);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();

    picker.selectListHost.cancel();
    picker.destroy();
    expect(second).toHaveBeenCalledTimes(1);
  });
});
