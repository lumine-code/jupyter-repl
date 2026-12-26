const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

describe("KernelManager kernel selection", () => {
  let manager;

  beforeEach(async (t) => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    // Bootstrap specs unload the package and its module graph. Pair the
    // manager with the same current store generation this case observes.
    const { KernelManager } = require("../../lib/kernel-manager");
    manager = new KernelManager();
    t.mock.method(
      manager,
      "getAllKernelSpecsForGrammar",
      (
        (value) => () =>
          value
      )(
        Promise.resolve([
          { name: "python3", display_name: "Python 3" },
          { name: "ir", display_name: "R" },
        ]),
      ),
    );
  });

  afterEach(() => manager.dispose());

  it("reads a complete kernel header once and matches its exact display name", async (t) => {
    const editor = lumine.workspace.buildTextEditor();
    try {
      editor.setText("//::  Python 3  \r\nrun()");
      t.mock.method(
        editor,
        "getCommentDelimitersForBufferPosition",
        (
          (value) => () =>
            Promise.resolve(value)
        )({ line: "// " }),
      );
      t.mock.method(editor, "lineTextForBufferRow");
      const selected = await manager.getKernelSpecForGrammar(editor.getGrammar(), editor);
      assert.equal(selected.name, "python3");
      assert.deepEqual(
        editor.lineTextForBufferRow.mock.calls.map((call) => call.arguments),
        [[0]],
      );
    } finally {
      editor.destroy();
    }
  });

  it("does not read an oversized header or match a truncated kernel name", async (t) => {
    const editor = lumine.workspace.buildTextEditor();
    const fallback = { name: "ir", display_name: "R" };
    const previous = lumine.config.get("jupyter-repl.autoKernelPicker");
    try {
      lumine.config.set("jupyter-repl.autoKernelPicker", true);
      manager.getAllKernelSpecsForGrammar.mock.mockImplementation(
        (
          (value) => () =>
            Promise.resolve(value)
        )([fallback]),
      );
      editor.setText("#:: ir".padEnd(4096, " ") + "another name");
      t.mock.method(editor, "getCommentDelimitersForBufferPosition", () => {});
      t.mock.method(editor, "lineTextForBufferRow", () => {
        throw new Error("unexpected full line");
      });
      t.mock.method(editor.getBuffer(), "getTextInRange", () => {
        throw new Error("unexpected prefix");
      });
      assert.equal(await manager.getKernelSpecForGrammar(editor.getGrammar(), editor), fallback);
      assert.equal(editor.getCommentDelimitersForBufferPosition.mock.callCount(), 0);
    } finally {
      lumine.config.set("jupyter-repl.autoKernelPicker", previous);
      editor.destroy();
    }
  });

  it("rejects a header that grew during syntax lookup without reading its replacement", async (t) => {
    const editor = lumine.workspace.buildTextEditor();
    const delimiters = Promise.withResolvers();
    try {
      editor.setText("#:: python3");
      t.mock.method(
        editor,
        "getCommentDelimitersForBufferPosition",
        (
          (value) => () =>
            value
        )(delimiters.promise),
      );
      const pending = manager.getKernelSpecForGrammar(editor.getGrammar(), editor);
      await Promise.resolve();
      assert.ok(editor.getCommentDelimitersForBufferPosition.mock.callCount() > 0);
      editor.setText("x".repeat(8192));
      t.mock.method(editor, "lineTextForBufferRow", () => {
        throw new Error("stale header read");
      });
      delimiters.resolve({ line: "#" });
      assert.equal(await pending, null);
      assert.equal(manager.kernelPicker, undefined);
    } finally {
      editor.destroy();
    }
  });

  it("resolves a pending selection as null when the picker is cancelled", async () => {
    const pending = manager.getKernelSpecForGrammar({ name: "Python" }, null);
    await Promise.resolve();
    await Promise.resolve();

    assert.notEqual(manager.kernelPicker, undefined);
    manager.kernelPicker.selectListHost.cancel();

    await assert.deepEqual(await pending, null);
    assert.equal(manager.kernelPicker.onConfirmed, null);
    assert.equal(manager.kernelPicker.onCancelled, null);
  });

  it("rejects manual confirmation after the source path changes in the picker", async (t) => {
    const editor = lumine.workspace.buildTextEditor();
    try {
      t.mock.method(editor, "getPath", () => "initial.py");
      const pending = manager.getKernelSpecForGrammar(editor.getGrammar(), editor);
      await globalThis.flushMicrotasks();
      const picker = manager.kernelPicker;
      assert.equal(picker.selectListHost.isVisible(), true);
      editor.getPath.mock.mockImplementation(() => "renamed.py");
      picker.selectKernel(picker.kernelSpecs[0]);
      assert.equal(await pending, null);
      assert.equal(picker.onConfirmed, null);
    } finally {
      editor.destroy();
    }
  });

  it("derives an adapter kernel's working directory from the notebook owner", (t) => {
    const notebookDirectory = path.join(path.parse(process.cwd()).root, "work", "notebooks");
    const notebook = { getPath: () => path.join(notebookDirectory, "analysis.ipynb") };
    t.mock.method(lumine.config, "get", (key) =>
      key === "jupyter-repl.startDir" ? "dirOfFile" : undefined,
    );

    assert.equal(manager.getKernelStartDirectory(notebook), notebookDirectory);
  });

  it("settles a replaced picker request before opening the next request", async () => {
    const first = manager.getKernelSpecForGrammar({ name: "Python" }, null);
    await Promise.resolve();
    await Promise.resolve();
    const second = manager.getKernelSpecForGrammar({ name: "R" }, null);
    await Promise.resolve();
    await Promise.resolve();

    await assert.deepEqual(await first, null);
    const spec = { name: "ir", display_name: "R" };
    manager.kernelPicker.selectKernel(spec);
    await assert.deepEqual(await second, spec);
  });

  it("settles an open picker request when the manager is disposed", async () => {
    const pending = manager.getKernelSpecForGrammar({ name: "Python" }, null);
    await Promise.resolve();
    await Promise.resolve();
    const picker = manager.kernelPicker;
    manager.dispose();
    await assert.deepEqual(await pending, null);
    assert.equal(picker.destroyed, true);
    assert.equal(manager.kernelPicker, null);
  });

  it("does not open a picker when discovery completes after disposal", async () => {
    let finishDiscovery;
    manager.getAllKernelSpecsForGrammar.mock.mockImplementation(
      (
        (value) => () =>
          value
      )(new Promise((resolve) => (finishDiscovery = resolve))),
    );
    const pending = manager.getKernelSpecForGrammar({ name: "Python" }, null);
    manager.dispose();
    finishDiscovery([{ name: "python3", display_name: "Python 3" }]);
    await assert.deepEqual(await pending, null);
    assert.equal(manager.kernelPicker, null);
  });

  it("coalesces concurrent discovery scans", async (t) => {
    const fs = require("fs");
    let finishScan;
    t.mock.method(
      fs.promises,
      "readdir",
      (
        (value) => () =>
          value
      )(new Promise((resolve) => (finishScan = resolve))),
    );
    const first = manager.update();
    const scans = fs.promises.readdir.mock.callCount();
    const second = manager.update();
    assert.equal(fs.promises.readdir.mock.callCount(), scans);
    finishScan([]);
    assert.deepEqual(await first, []);
    assert.deepEqual(await second, []);
  });

  it("cancels an editor's pending launch and releases its launch marker", async (t) => {
    const ZMQKernel = require("../../lib/zmq-kernel");
    const store = require("../../lib/store");
    t.mock.method(
      ZMQKernel.prototype,
      "_launchInitialGeneration",
      (
        (value) => () =>
          value
      )(new Promise(() => {})),
    );
    const editor = await lumine.workspace.open();
    const transport = manager.startKernel(
      { display_name: "Python 3", language: "python", argv: ["python"] },
      { name: "Python", scopeName: "source.python" },
      editor,
      `Unsaved Editor ${editor.id}`,
    );
    assert.equal(manager._pendingStarts.has(transport), true);
    assert.equal(store.startingKernels.has(editor), true);
    editor.destroy();
    assert.equal(transport._destroyed, true);
    assert.equal(manager._pendingStarts.has(transport), false);
    assert.equal(store.startingKernels.has(editor), false);
  });

  it("allows different editors to start kernels sharing one display name", async (t) => {
    const ZMQKernel = require("../../lib/zmq-kernel");
    t.mock.method(
      ZMQKernel.prototype,
      "_launchInitialGeneration",
      (
        (value) => () =>
          value
      )(new Promise(() => {})),
    );
    const first = await lumine.workspace.open();
    const second = await lumine.workspace.open();
    const spec = { display_name: "Python 3", language: "python", argv: ["python"] };
    const grammar = { name: "Python", scopeName: "source.python" };
    const a = manager.startKernel(spec, grammar, first, `Unsaved Editor ${first.id}`);
    const b = manager.startKernel(spec, grammar, second, `Unsaved Editor ${second.id}`);
    assert.notEqual(a, undefined);
    assert.notEqual(b, undefined);
    assert.notEqual(a, b);
    manager.dispose();
    assert.equal(a._destroyed, true);
    assert.equal(b._destroyed, true);
    first.destroy();
    second.destroy();
  });

  it("deduplicates a shared global kernel's pending launch across editors", async (t) => {
    const ZMQKernel = require("../../lib/zmq-kernel");
    const store = require("../../lib/store");
    const previousGlobalMode = store.globalMode;
    t.mock.method(
      ZMQKernel.prototype,
      "_launchInitialGeneration",
      (
        (value) => () =>
          value
      )(new Promise(() => {})),
    );
    const first = await lumine.workspace.open();
    const second = await lumine.workspace.open();
    const spec = { display_name: "Python 3", language: "python", argv: ["python"] };
    const grammar = { name: "Python", scopeName: "source.python" };
    try {
      store.globalMode = true;
      const transport = manager.startKernel(spec, grammar, first, `Unsaved Editor ${first.id}`);
      assert.equal(transport.startingKernelKey, "Python 3");
      assert.equal(
        manager.startKernel(spec, grammar, second, `Unsaved Editor ${second.id}`),
        undefined,
      );
      assert.equal(manager._pendingStarts.size, 1);
      manager.dispose();
      assert.equal(store.startingKernels.has("Python 3"), false);
    } finally {
      store.globalMode = previousGlobalMode;
      first.destroy();
      second.destroy();
    }
  });
});
