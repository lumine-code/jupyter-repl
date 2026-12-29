const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const manifest = require("../../package.json");
let main = require("../../lib/main");
let commands = require("../../lib/commands");
let result = require("../../lib/output/result");
let store = require("../../lib/store");
let OutputPane = require("../../lib/panes/output-area");

const DESERIALIZER = "jupyter-repl/OutputPane";

// The visible output area is the output-mode switch, and hiding it retains the
// singleton. Kernel output remains runtime-only.
describe("restoring the Output Area pane", () => {
  let loadedPackage = null;

  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    main = require("../../lib/main");
    commands = require("../../lib/commands");
    result = require("../../lib/output/result");
    store = require("../../lib/store");
    OutputPane = require("../../lib/panes/output-area");
  });

  afterEach(async () => {
    if (loadedPackage && lumine.packages.isPackageActive(loadedPackage.name)) {
      await lumine.packages.deactivatePackage(loadedPackage.name);
    } else {
      main.deactivate();
    }
    if (loadedPackage && lumine.packages.isPackageLoaded(loadedPackage.name)) {
      await lumine.packages.unloadPackage(loadedPackage.name);
    }
    loadedPackage = null;
  });

  it("declares the deserializer method named by its serialized state", () => {
    assert.equal(manifest.deserializers[DESERIALIZER], "deserializeOutputPane");
    assert.equal(typeof main.deserializeOutputPane, "function");
  });

  it("serializes only the pane's identity", () => {
    const item = main.deserializeOutputPane();
    item.component.setScrollList();

    assert.deepEqual(item.serialize(), { deserializer: DESERIALIZER });
    assert.equal(item.getDefaultLocation(), "right");
    assert.deepEqual(item.getAllowedLocations(), ["right", "left"]);
  });

  it("round-trips through the manifest-registered proxy during bootstrap", (t) => {
    const source = new OutputPane(store);
    const state = source.serialize();
    source.destroy();

    t.mock.method(lumine.packages, "hasActivatedInitialPackages", () => false);
    loadedPackage = lumine.packages.loadPackage(path.resolve(__dirname, "../.."));

    const restored = lumine.deserializers.deserialize(state);

    assert.ok(restored);
    assert.deepEqual(restored.serialize(), state);
    assert.equal(loadedPackage.mainInitialized, true);
    // Workspace restoration happens before the initial package batch finishes.
    // The deserializer may build the singleton from the loaded facade, but its
    // live activate hook waits for the normal bootstrap.
    assert.equal(loadedPackage.mainActivated, false);
  });

  it("keeps the startup-restored item when activation and URI opening follow", async () => {
    const restored = main.deserializeOutputPane();

    main.activate();
    const opened = await lumine.workspace.open(restored.getURI(), { searchAllPanes: true });

    assert.equal(opened, restored);
    assert.equal(main.deserializeOutputPane(), restored);
  });

  it("adopts a mounted output by URI and retires it without scanning or reclosing the pane", (t) => {
    const workspace = lumine.workspace;
    const item = new OutputPane(store);
    const pane = workspace.getRightDock().getActivePane();
    pane.addItem(item);
    main.activate();
    const scan = t.mock.method(workspace, "getPaneItems");
    const lookup = t.mock.method(workspace, "getPaneItemForURI");
    const close = t.mock.method(pane, "destroyItem");
    assert.equal(main.deserializeOutputPane(), item);
    assert.equal(main.getOutputPane(), item);
    assert.deepEqual(globalThis.callArgs(lookup), [[item.getURI()]]);
    const all = t.mock.method(workspace, "getPaneItemsForURI");
    main.deactivate();
    assert.deepEqual(globalThis.callArgs(all), [[item.getURI()]]);
    assert.equal(scan.mock.callCount(), 0);
    assert.equal(close.mock.callCount(), 0);
    assert.equal(item.isDestroyed(), true);
    assert.equal(pane.hasItem(item), false);
  });

  it("does not revive a pane through a retained opener or a close listener during teardown", (t) => {
    const register = t.mock.method(lumine.workspace, "addOpener");
    main.activate();
    const open = register.mock.calls.at(-1).arguments[0];
    const item = main.getOutputPane();
    const replacement = t.mock.fn();
    item.onDidDestroy(() => replacement(main.getOutputPane()));
    main.deactivate();
    assert.deepEqual(globalThis.callArgs(replacement), [[undefined]]);
    assert.equal(open(item.getURI()), undefined);
    assert.equal(item.isDestroyed(), true);
  });

  it("retains the replacement kernel subscription when hiding reenters the output area", (t) => {
    const { Emitter } = require("lumine");
    const OutputStore = require("../../lib/store/output");
    const events = new Emitter();
    const session = {
      kernel: { outputStore: new OutputStore() },
      onDidChangeCurrentKernel: (callback) => events.on("changed", callback),
    };
    const old = session.kernel;
    const next = { outputStore: new OutputStore() };
    const item = new OutputPane(session);
    const setting = "jupyter-repl.outputAreaDock";
    const previous = lumine.config.get(setting);
    try {
      lumine.config.set(setting, false);
      lumine.workspace.getRightDock().getActivePane().addItem(item);
      const hide = t.mock.method(lumine.workspace, "hide", () => {
        session.kernel = next;
        events.emit("changed");
      });
      session.kernel = null;
      events.emit("changed");
      assert.deepEqual(globalThis.callArgs(hide), [[item]]);
      assert.equal(old.outputStore.emitter.listenerCountForEventName("did-update"), 0);
      assert.equal(next.outputStore.emitter.listenerCountForEventName("did-update"), 1);
      item.destroy();
      assert.equal(next.outputStore.emitter.listenerCountForEventName("did-update"), 0);
    } finally {
      item.destroy();
      events.dispose();
      lumine.config.set(setting, previous);
    }
  });

  it("toggles the same restored item without destroying it", () => {
    const restored = main.deserializeOutputPane();
    const dock = lumine.workspace.getRightDock();
    dock.getActivePane().addItem(restored);

    commands.toggleOutputMode();
    assert.equal(dock.isContentVisible(), true);
    assert.equal(dock.getActivePaneItem(), restored);

    commands.toggleOutputMode();
    assert.equal(dock.isContentVisible(), false);
    assert.ok(dock.getPaneItems().includes(restored));
    assert.equal(main.deserializeOutputPane(), restored);
    assert.equal(restored.destroyed, false);
  });

  it("keeps streaming history current without rendering hidden output or showing stale results", async (t) => {
    const { Emitter } = require("lumine");
    const OutputStore = require("../../lib/store/output");
    const events = new Emitter();
    const session = {
      kernel: { outputStore: OutputStore.forDock() },
      onDidChangeCurrentKernel: (callback) => events.on("changed", callback),
    };
    const append = (text) =>
      session.kernel.outputStore.appendOutput({
        output_type: "stream",
        name: "stdout",
        text,
      });
    globalThis.attachToDOM(lumine.workspace.getElement());
    const item = new OutputPane(session);
    t.after(() => {
      item.destroy();
      events.dispose();
    });
    append("first");
    lumine.workspace.showDockItem(item);
    const result = () => item.element.querySelector(".output-stream");
    await globalThis.waitForFrames(() => result()?.textContent === "first");
    const node = result();
    const render = t.mock.method(item.component, "render");
    lumine.workspace.hide(item);
    for (const text of [" and", " next"]) {
      append(text);
      await new Promise(requestAnimationFrame);
    }
    assert.equal(render.mock.callCount(), 0);
    assert.equal(result(), node);
    lumine.workspace.showDockItem(item);
    assert.equal(result().textContent, "first and next");
    assert.equal(render.mock.callCount(), 1);
    lumine.workspace.hide(item);
    session.kernel = { outputStore: OutputStore.forDock() };
    events.emit("changed");
    await globalThis.waitForFrames(() => !result());
    append("replacement");
    await new Promise(requestAnimationFrame);
    assert.equal(result(), null);
    lumine.workspace.showDockItem(item);
    assert.equal(result().textContent, "replacement");
  });

  it("routes a real result into the output store selected by the restored pane", async (t) => {
    const previousEditor = store.editor;
    const previousActivePaneItem = store.activePaneItem;
    const previousOutputAreaDefault = lumine.config.get("jupyter-repl.outputAreaDefault");
    const previousResizeObserver = global.ResizeObserver;
    let editor = null;
    let markers = null;
    let restored = null;

    global.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    lumine.config.set("jupyter-repl.outputAreaDefault", false);

    try {
      restored = main.deserializeOutputPane();
      lumine.workspace.showDockItem(restored);
      main.activate();

      editor = await lumine.workspace.open();
      editor.setText("value()");
      store.updateEditor(editor);
      store.updateActivePaneItem(editor);
      markers = store.markers;

      const globalOutputStore = {
        setLastCode: t.mock.fn(),
        startNewRun: t.mock.fn(),
        trackPendingRun: t.mock.fn(),
        appendOutput: t.mock.fn(),
      };
      const kernel = {
        outputStore: globalOutputStore,
        setLastOutputStore: t.mock.fn(),
        execute: t.mock.fn(),
      };

      require("../helpers/session").wrapSession(kernel);
      result.createResult(
        { editor, kernel, markers },
        { code: "value()", row: 0, cellType: "code" },
      );
      await Promise.resolve();

      globalThis.assertCalledWith(globalOutputStore.setLastCode, "value()");
      assert.equal(globalOutputStore.startNewRun.mock.callCount(), 1);
      globalThis.assertCalledWith(kernel.setLastOutputStore, globalOutputStore);
      assert.ok(kernel.execute.mock.callCount() > 0);
    } finally {
      restored?.destroy();
      markers?.clear();
      if (editor) {
        store.markersMapping.delete(editor.id);
      }
      store.updateEditor(previousEditor);
      store.updateActivePaneItem(previousActivePaneItem);
      lumine.config.set("jupyter-repl.outputAreaDefault", previousOutputAreaDefault);
      global.ResizeObserver = previousResizeObserver;
      editor?.destroy();
    }
  });

  it("destroys the restored component once when active teardown also runs", (t) => {
    const item = main.deserializeOutputPane();
    t.mock.method(item.component, "destroy");
    main.activate();

    main.deactivate();

    assert.equal(item.component.destroy.mock.callCount(), 1);
  });
});
