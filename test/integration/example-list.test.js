const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("fs");
const os = require("os");
const path = require("path");

const PACKAGE_PATH = path.join(__dirname, "../..");
const EXAMPLES_DIRECTORY = path.join(PACKAGE_PATH, "examples");

describe("jupyter-repl example picker", () => {
  let ExampleList, pickers, launcherProviders;

  function provideLauncher(open) {
    const edge = lumine.packages.serviceHub.provide("launcher", "1.0.0", { open });
    launcherProviders.push(edge);
    return edge;
  }

  beforeEach(async (t) => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;

    globalThis.attachToDOM(lumine.workspace.getElement());
    await lumine.packages.activatePackage(PACKAGE_PATH);
    ExampleList = require("../../lib/example-list");
    pickers = [];
    launcherProviders = [];
    const show = ExampleList.prototype.show;
    t.mock.method(ExampleList.prototype, "show", function () {
      if (!pickers.includes(this)) pickers.push(this);
      return show.call(this);
    });
  });

  afterEach(async () => {
    await lumine.packages.deactivatePackage("jupyter-repl");
    for (const edge of launcherProviders) edge.dispose();
    for (const picker of pickers) picker.destroy();
    await lumine.workspace.discardEditorWindows();
  });

  it("lists only files from the package examples in natural filename order", async (t) => {
    const files = ["example-10.py", "example-2.py", "example-1.py"].map((name) => ({
      name,
      isFile: () => true,
    }));
    files.splice(1, 0, { name: "subdirectory", isFile: () => false });
    const read = t.mock.method(fs.promises, "readdir", () => Promise.resolve(files));
    const picker = new ExampleList();

    await picker.show();

    assert.equal(read.mock.calls.at(-1).arguments[0], EXAMPLES_DIRECTORY);
    assert.deepEqual(
      picker.selectList.getItems(),
      ["example-1.py", "example-2.py", "example-10.py"].map((fileName) => ({
        fileName,
        filePath: path.join(EXAMPLES_DIRECTORY, fileName),
      })),
    );
  });

  it("filters filenames and opens the confirmed file in the initiating window", async () => {
    const workspace = lumine.workspace;
    const first = await workspace.open();
    const mainPane = workspace.paneForItem(first);
    const extra = await workspace.openEditorWindow({ show: false });
    const second = workspace.buildTextEditor();
    const targetPane = extra.getEditorContainer().getActivePane();
    targetPane.activateItem(second, { activatePane: true });

    await lumine.commands.dispatch(extra.getElement(), "jupyter-repl:show-examples");
    const picker = pickers[0];
    await picker.selectList.setQuery("matplotlib-2");
    assert.deepEqual(
      picker.selectList.getFilteredItems().map((item) => item.fileName),
      ["ex-matplotlib-2.py"],
    );
    assert.deepEqual(
      picker.selectList.getAvailableActions().map((action) => action.command),
      [
        "jupyter-repl:open-example",
        "jupyter-repl:open-example-with",
        "jupyter-repl:open-example-external",
        "jupyter-repl:show-example-in-folder",
        "select-list:toggle-keep-open",
      ],
    );
    mainPane.activateItem(first, { activatePane: true });

    await picker.selectList.confirmSelection();

    const opened = targetPane.getActiveItem();
    const filePath = path.join(EXAMPLES_DIRECTORY, "ex-matplotlib-2.py");
    assert.equal(opened.getPath(), filePath);
    assert.equal(opened.getText(), fs.readFileSync(filePath, "utf8"));
    assert.deepEqual(opened.getSaveConfirmation(), {
      message: "Save changes to the Jupyter example?",
      detail: `Path: ${filePath}\n\nSaving will overwrite the original Jupyter example shipped with the package. Use Save As to keep a separate copy.`,
    });
    assert.equal(workspace.paneForItem(opened), targetPane);
    assert.equal(mainPane.getActiveItem(), first);
    assert.equal(picker.selectListHost.isVisible(), false);
  });

  it("shows the picker from a noneditor target without opening an application window", async (t) => {
    const workspace = lumine.workspace;
    const target = workspace.getElement().ownerDocument.createElement("button");
    workspace.getElement().appendChild(target);
    const openApplication = t.mock.method(lumine.application, "openWindow", () => {});
    const openWindow = t.mock.method(workspace, "openEditorWindow", () => {});

    try {
      await lumine.commands.dispatch(target, "jupyter-repl:show-examples");

      assert.equal(pickers.length, 1);
      assert.equal(pickers[0].selectListHost.isVisible(), true);
      assert.ok(pickers[0].selectList.getItems().length > 0);
      assert.equal(openApplication.mock.callCount(), 0);
      assert.equal(openWindow.mock.callCount(), 0);
      const commands = lumine.commands.findCommands({ target }).map((command) => command.name);
      assert.ok(commands.includes("jupyter-repl:show-examples"));
      assert.ok(!commands.includes("jupyter-repl:open-examples"));
      assert.ok(!commands.includes("jupyter-repl:open-example"));
    } finally {
      target.remove();
    }
  });

  it("reuses the window picker and destroys it when the package deactivates", async () => {
    const target = lumine.workspace.getElement();
    await lumine.commands.dispatch(target, "jupyter-repl:show-examples");
    const picker = pickers[0];
    await picker.selectListHost.cancel();

    await lumine.commands.dispatch(target, "jupyter-repl:show-examples");

    assert.deepEqual(pickers, [picker]);
    assert.equal(picker.selectListHost.isVisible(), true);
    const element = picker.selectList.getElement();
    await lumine.packages.deactivatePackage("jupyter-repl");
    assert.equal(picker.destroyed, true);
    assert.equal(element.isConnected, false);
  });

  it("does not recreate a picker from a command handler copied before deactivation", async (t) => {
    const main = lumine.packages.getActivePackage("jupyter-repl").mainModule;
    const create = t.mock.method(lumine.workspace, "addSelectList");
    const retirement = lumine.commands.add("lumine-workspace", "jupyter-repl:show-examples", () =>
      main.deactivate(),
    );

    try {
      await lumine.commands.dispatch(lumine.workspace.getElement(), "jupyter-repl:show-examples");

      assert.equal(create.mock.callCount(), 0);
      assert.equal(pickers.length, 0);
    } finally {
      retirement.dispose();
    }
  });

  it("keeps window searches independent and releases the closed window picker", async () => {
    const workspace = lumine.workspace;
    const main = workspace.getMainWindow();
    const extra = await workspace.openEditorWindow({ show: false });

    await lumine.commands.dispatch(main.getElement(), "jupyter-repl:show-examples");
    await lumine.commands.dispatch(extra.getElement(), "jupyter-repl:show-examples");
    const [local, remote] = pickers;
    assert.equal(pickers.length, 2);
    assert.equal(local.selectListHost.isVisible(), true);
    assert.equal(remote.selectListHost.isVisible(), true);
    assert.equal(local.selectList.getElement().ownerDocument, main.getDocument());
    assert.equal(remote.selectList.getElement().ownerDocument, extra.getDocument());
    await local.selectList.setQuery("matplotlib");
    await remote.selectList.setQuery("print");
    assert.equal(local.selectList.getQuery(), "matplotlib");
    assert.equal(remote.selectList.getQuery(), "print");

    await workspace.attachWindow(extra);

    assert.equal(extra.isDestroyed(), true);
    assert.equal(remote.destroyed, true);
    assert.equal(local.destroyed, false);
    assert.equal(local.selectListHost.isVisible(), true);
  });

  for (const pending of [false, true]) {
    it(`uses the configured ${pending ? "pending" : "permanent"} default opening`, async (t) => {
      const picker = new ExampleList();
      await picker.show();
      lumine.config.set("core.allowPendingPaneItems", pending);
      const open = t.mock.method(lumine.workspace, "open", async () => {});
      const item = picker.selectList.getSelectedItem();

      await picker.selectList.confirmSelection();

      assert.equal(open.mock.callCount(), 1);
      const [filePath, options] = open.mock.calls.at(-1).arguments;
      assert.equal(filePath, item.filePath);
      assert.equal(options.pane, picker.openingPane);
      assert.equal(options.pending, pending);
      assert.equal(options.opener, undefined);
    });
  }

  it("uses the registered default opener", async (t) => {
    const picker = new ExampleList();
    await picker.show();
    const item = picker.selectList.getSelectedItem();
    const viewer = t.mock.fn(() => {
      const editor = lumine.workspace.buildTextEditor();
      editor.setText("Opened by the example viewer");
      return editor;
    });
    const registration = lumine.workspace.addPathOpener({
      id: "jupyter-example-viewer",
      label: "Example Viewer",
      pathKinds: ["file"],
      destinations: ["current"],
      canOpen: (uri) => uri === item.filePath,
      open: viewer,
    });
    try {
      await picker.selectList.confirmSelection();

      assert.equal(viewer.mock.callCount(), 1);
      assert.equal(picker.openingPane.getActiveItem().getText(), "Opened by the example viewer");
    } finally {
      registration.dispose();
    }
  });

  it("opens Launcher with the selected example and the initiating window's captured pane", async (t) => {
    const open = t.mock.fn(async () => {});
    provideLauncher(open);
    const window = await lumine.workspace.openEditorWindow({ show: false });
    const pane = window.getEditorContainer().getActivePane();
    await lumine.commands.dispatch(window.getElement(), "jupyter-repl:show-examples");
    const picker = pickers[0];
    const item = picker.selectList.getSelectedItem();
    pane.splitRight().activate();

    await picker.selectList.runAction("jupyter-repl:open-example-with");

    assert.deepEqual(globalThis.callArgs(open), [[{ path: item.filePath, pane }]]);
    assert.equal(picker.selectListHost.isVisible(), false);
  });

  it("keeps the picker open and reports a missing launcher service", async (t) => {
    const request = t.mock.method(lumine.packages, "requestService");
    await lumine.commands.dispatch(lumine.workspace.getElement(), "jupyter-repl:show-examples");
    const picker = pickers[0];

    await assert.rejects(
      picker.selectList.runAction("jupyter-repl:open-example-with"),
      (error) =>
        error instanceof Error && error.message === "The Launcher package is not available.",
    );

    assert.equal(request.mock.callCount(), 0);
    assert.equal(picker.selectListHost.isVisible(), true);
    assert.deepEqual(picker.selectList.getStatus(), {
      type: "error",
      message: "The Launcher package is not available.",
    });
  });

  it("keeps the active launcher in the original window during provider withdrawal", async () => {
    await lumine.commands.dispatch(lumine.workspace.getElement(), "jupyter-repl:show-examples");
    const picker = pickers[0];
    const main = lumine.packages.getActivePackage("jupyter-repl").mainModule;
    const hub = new lumine.packages.serviceHub.constructor();
    const earlier = {};
    const latest = {};
    let selected;
    try {
      hub.consume("launcher", "^1", (service) => ({
        dispose() {
          if (service === latest) selected = picker.getLauncher();
        },
      }));
      hub.consume("launcher", "^1", main.consumeLauncher.bind(main));
      hub.provide("launcher", "1.0.0", earlier);
      hub.provide("launcher", "1.0.0", latest).dispose();
      assert.equal(selected, earlier);
    } finally {
      hub.clear();
    }
  });

  it("uses the current launcher provider in an already open picker", async (t) => {
    await lumine.commands.dispatch(lumine.workspace.getElement(), "jupyter-repl:show-examples");
    const picker = pickers[0];
    picker.selectList.setKeepOpen(true);
    const item = picker.selectList.getSelectedItem();
    const options = { path: item.filePath, pane: picker.openingPane };
    const originalOpen = t.mock.fn(async () => {});
    const replacementOpen = t.mock.fn(async () => {});
    const original = provideLauncher(originalOpen);
    const replacement = provideLauncher(replacementOpen);

    await picker.selectList.runAction("jupyter-repl:open-example-with");
    assert.deepEqual(globalThis.callArgs(replacementOpen), [[options]]);
    assert.equal(originalOpen.mock.callCount(), 0);

    replacement.dispose();
    await picker.selectList.runAction("jupyter-repl:open-example-with");
    assert.deepEqual(globalThis.callArgs(originalOpen), [[options]]);

    const renewed = provideLauncher(replacementOpen);
    original.dispose();
    await picker.selectList.runAction("jupyter-repl:open-example-with");
    assert.equal(picker.selectListHost.isVisible(), true);

    renewed.dispose();
    await assert.rejects(
      picker.selectList.runAction("jupyter-repl:open-example-with"),
      (error) =>
        error instanceof Error && error.message === "The Launcher package is not available.",
    );
    assert.deepEqual(globalThis.callArgs(replacementOpen), [[options], [options]]);
    assert.deepEqual(globalThis.callArgs(originalOpen), [[options]]);
  });

  it("does not call Launcher after the action signal or examples picker retires", async (t) => {
    const open = t.mock.fn(async () => {});
    provideLauncher(open);
    await lumine.commands.dispatch(lumine.workspace.getElement(), "jupyter-repl:show-examples");
    const picker = pickers[0];
    const item = picker.selectList.getSelectedItem();
    const controller = new AbortController();
    controller.abort();

    await assert.rejects(
      picker.openExample(item, "choose-opener", controller.signal),
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(controller.signal.reason),
    );
    picker.destroy();
    await picker.openExample(item, "choose-opener");

    assert.equal(open.mock.callCount(), 0);
  });

  it("keeps the captured pane when another pane takes focus", async (t) => {
    const picker = new ExampleList();
    await picker.show();
    const pane = picker.openingPane;
    pane.splitRight().activate();
    const open = t.mock.method(lumine.workspace, "open", async () => {});

    await picker.selectList.runAction("jupyter-repl:open-example");

    assert.equal(open.mock.calls.at(-1).arguments[1].pane, pane);
    assert.equal(
      open.mock.calls.at(-1).arguments[1].pending,
      lumine.config.get("core.allowPendingPaneItems"),
    );
  });

  for (const [command, modifiers] of [
    ["jupyter-repl:open-example-with", { altKey: true }],
    ["jupyter-repl:open-example-external", { ctrlKey: true, altKey: true }],
    ["jupyter-repl:show-example-in-folder", { altKey: true, shiftKey: true }],
  ]) {
    it(`dispatches only ${command} from its row gesture`, async (t) => {
      const picker = new ExampleList();
      await picker.show();
      const run = t.mock.method(picker.selectList, "runAction", async () => {});
      const row = picker.selectList.getElement().querySelector("li");

      row.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0, ...modifiers }));

      assert.equal(run.mock.callCount(), 1);
      assert.equal(run.mock.calls.at(-1).arguments[0], command);
    });
  }

  for (const [command, key, code, modifiers] of [
    ["jupyter-repl:open-example-with", "Enter", "Enter", { altKey: true }],
    ["jupyter-repl:open-example-external", "Enter", "Enter", { ctrlKey: true, altKey: true }],
    ["jupyter-repl:show-example-in-folder", "Enter", "Enter", { altKey: true, shiftKey: true }],
  ]) {
    it(`dispatches ${command} from the query editor's keymap`, async (t) => {
      const picker = new ExampleList();
      await picker.show();
      let finish;
      const dispatched = new Promise((resolve) => (finish = resolve));
      const open = t.mock.method(picker, "openExample", () => finish());
      const target = picker.selectList.getQueryEditor().getElement();
      const event = new KeyboardEvent("keydown", {
        key,
        code,
        bubbles: true,
        cancelable: true,
        ...modifiers,
      });
      Object.defineProperty(event, "target", { value: target });

      lumine.keymaps.handleKeyboardEvent(event);
      await dispatched;

      assert.equal(open.mock.calls.at(-1).arguments[0], picker.selectList.getSelectedItem());
      assert.deepEqual(
        lumine.keymaps.findKeyBindings({ target: lumine.workspace.getElement(), command }),
        [],
      );
    });
  }

  for (const modifiers of [{ shiftKey: true }, { ctrlKey: true, shiftKey: true }]) {
    it(`selects another example without opening it on ${modifiers.ctrlKey ? "Ctrl-Shift" : "Shift"} click`, async (t) => {
      const picker = new ExampleList();
      await picker.show();
      const [first, other] = picker.selectList.getItems();
      await picker.selectList.setItems([first, other]);
      const run = t.mock.method(picker.selectList, "runAction", async () => {});
      const rows = picker.selectList.getElement().querySelectorAll("li");

      rows[1].dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0, ...modifiers }));

      assert.equal(picker.selectList.getSelectedItem(), other);
      assert.equal(run.mock.callCount(), 0);
      assert.equal(picker.selectListHost.isVisible(), true);
    });
  }

  for (const [mode, opener] of [
    ["external", "open-external"],
    ["reveal", "open-external:show"],
  ]) {
    it(`uses the registered ${opener} action when available`, async (t) => {
      const picker = new ExampleList();
      await picker.show();
      const item = picker.selectList.getSelectedItem();
      const open = t.mock.method(lumine.workspace, "open", async () => {});
      t.mock.method(
        lumine.workspace,
        "getAvailablePathOpeners",
        globalThis.mockResult.value([{ id: opener }]),
      );

      await picker.openExample(item, mode);

      assert.equal(open.mock.callCount(), 1);
      const [filePath, options] = open.mock.calls.at(-1).arguments;
      assert.equal(filePath, item.filePath);
      assert.equal(options.opener, opener);
      assert.equal(options.pane, picker.openingPane);
      assert.equal(options.pathKind, "file");
    });
  }

  it("does not open an example after the source signal or picker retires", async (t) => {
    const picker = new ExampleList();
    await picker.show();
    const item = picker.selectList.getSelectedItem();
    const open = t.mock.method(lumine.workspace, "open", async () => {});
    const controller = new AbortController();
    controller.abort();

    await assert.rejects(picker.openExample(item, "open", controller.signal));
    picker.destroy();
    await picker.openExample(item);

    assert.equal(open.mock.callCount(), 0);
  });

  it("protects SDK and chooser openings before an examples picker exists", async () => {
    const filePath = path.join(EXAMPLES_DIRECTORY, "ex-matplotlib-2.py");
    const editor = await lumine.workspace.open(filePath, { opener: "text-editor" });

    assert.deepEqual(pickers, []);
    assert.deepEqual(editor.getSaveConfirmation(), {
      message: "Save changes to the Jupyter example?",
      detail: `Path: ${filePath}\n\nSaving will overwrite the original Jupyter example shipped with the package. Use Save As to keep a separate copy.`,
    });

    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "jupyter-example-copy-"));
    try {
      const copy = path.join(directory, "example-user-copy.py");
      await editor.saveAs(copy);

      assert.equal(editor.getSaveConfirmation(), null);
      assert.equal(fs.readFileSync(copy, "utf8"), fs.readFileSync(filePath, "utf8"));
    } finally {
      editor.destroy();
      fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it("does not protect files outside the examples directory", async () => {
    const editor = await lumine.workspace.open(path.join(PACKAGE_PATH, "README.md"), {
      opener: "text-editor",
    });

    assert.equal(editor.getSaveConfirmation(), null);
  });

  it("ignores a save-protection listener copied before its package generation retired", async () => {
    await lumine.packages.deactivatePackage("jupyter-repl");
    let main;
    const retirement = lumine.workspace.onDidOpen(() => main.deactivate());
    main = (await lumine.packages.activatePackage(PACKAGE_PATH)).mainModule;
    try {
      const editor = await lumine.workspace.open(
        path.join(EXAMPLES_DIRECTORY, "ex-matplotlib-2.py"),
        { opener: "text-editor" },
      );

      assert.equal(editor.getSaveConfirmation(), null);
    } finally {
      retirement.dispose();
    }
  });
});
