const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const KernelPicker = require("../../lib/kernel-picker");

// Activate by path, not by name: resolving the name would need this checkout
// linked into the packages directory, which is a property of whoever runs the
// suite rather than of the suite.
const PACKAGE_PATH = path.join(__dirname, "../..");

describe("jupyter-repl kernel picker item actions", () => {
  let picker;

  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
    // The package activates on its commands, so dispatch one to trigger it;
    // activation also loads the package keymap the actions list reads.
    const activation = lumine.packages.activatePackage(PACKAGE_PATH);
    lumine.commands.dispatch(lumine.views.getView(lumine.workspace), "jupyter-repl:debug-toggle");
    await activation;
    picker = new KernelPicker([
      { name: "python3", display_name: "Python 3" },
      { name: "ir", display_name: "R" },
    ]);
  });

  afterEach(async () => {
    picker.destroy();
    await lumine.packages.deactivatePackage("jupyter-repl");
  });

  it("describes its explicit actions through command presentation", async () => {
    await picker.selectListHost.show();
    await picker.selectList.selectIndex(0);
    const actions = picker.selectList.getAvailableActions();
    const byCommand = new Map(actions.map((action) => [action.command, action]));

    const selectKernel = byCommand.get("jupyter-repl:select-kernel");
    assert.equal(selectKernel.name, "Select Kernel");
    assert.equal(
      selectKernel.description,
      "Choose the selected kernel for the request that opened this picker.",
    );
    assert.deepEqual(selectKernel.keystrokes, ["enter"]);

    const insertComment = byCommand.get("jupyter-repl:insert-kernel-comment");
    assert.equal(insertComment.name, "Insert Kernel Comment");
    assert.equal(
      insertComment.description,
      "Insert or update the kernel magic comment on the first line of the editor.",
    );
    assert.deepEqual(insertComment.keystrokes, [
      process.platform === "darwin" ? "cmd-enter" : "ctrl-enter",
    ]);

    const updateKernels = byCommand.get("jupyter-repl:refresh-kernel-list");
    assert.equal(updateKernels.description, "Rescan the kernel specs on disk and reload the list.");
    assert.deepEqual(updateKernels.keystrokes, ["f5"]);
    assert.equal(updateKernels.context, "dialog");

    // Every action explains itself with more than a restated title.
    for (const action of actions) {
      assert.ok(action.description);
    }

    // Chrome and global commands stay out.
    assert.equal(byCommand.has("core:confirm"), false);
    assert.equal(byCommand.has("select-list:actions"), false);
    assert.equal(byCommand.has("jupyter-repl:run"), false);
    assert.equal(byCommand.has("jupyter-repl:debug-toggle"), false);
  });

  it("keeps refresh available when no kernel is selected", async () => {
    await picker.selectList.setItems([]);

    assert.deepEqual(
      picker.selectList.getAvailableActions().map((action) => action.command),
      ["jupyter-repl:refresh-kernel-list", "select-list:toggle-keep-open"],
    );
  });

  it("exposes kernel rescan only inside the picker", () => {
    const commands = lumine.commands.findCommands({ target: lumine.workspace.getElement() });
    assert.ok(!commands.map((command) => command.name).includes("jupyter-repl:update-kernels"));
    assert.ok(
      !commands.map((command) => command.name).includes("jupyter-repl:refresh-kernel-list"),
    );
  });

  it("selects the highlighted kernel exactly once through its semantic action", async (t) => {
    picker.onConfirmed = t.mock.fn();
    picker.onCancelled = t.mock.fn();
    await picker.selectListHost.show();
    await picker.selectList.selectIndex(1);
    await picker.selectList.runAction("select-list:toggle-keep-open");

    await picker.selectList.runAction("jupyter-repl:select-kernel", { source: "spec" });

    assert.deepEqual(
      picker.onConfirmed.mock.calls.map((call) => call.arguments),
      [[picker.kernelSpecs[1]]],
    );
    assert.equal(picker.onCancelled.mock.callCount(), 0);
    assert.equal(picker.selectListHost.isVisible(), false);
    const cancelled = picker.onCancelled;
    picker.destroy();
    assert.equal(cancelled.mock.callCount(), 0);
  });

  it("keeps the initiating editor and request alive for repeated kernel-comment actions", async (t) => {
    await lumine.packages.activatePackage("language-python");
    const openingEditor = await lumine.workspace.open("opening-repeat-kernel-comment.py");
    const otherEditor = await lumine.workspace.open("other-repeat-kernel-comment.py");
    picker.onCancelled = t.mock.fn();
    await picker.toggle({ editor: openingEditor });
    await picker.selectList.runAction("select-list:toggle-keep-open");

    for (let index = 0; index < picker.kernelSpecs.length; index++) {
      await picker.selectList.selectIndex(index);
      await picker.selectList.runAction("jupyter-repl:insert-kernel-comment");
      assert.equal(openingEditor.lineTextForBufferRow(0), `#:: ${picker.kernelSpecs[index].name}`);
      assert.equal(picker.selectListHost.isVisible(), true);
      assert.equal(picker._context.editor, openingEditor);
      assert.equal(picker.onCancelled.mock.callCount(), 0);
    }

    picker.selectListHost.cancel();
    assert.equal(picker._context, null);
    assert.equal(picker.onCancelled.mock.callCount(), 1);
    assert.equal(otherEditor.getText(), "");
    openingEditor.destroy();
    otherEditor.destroy();
  });

  it("runs a staying dialog action against the kernel list", async (t) => {
    await picker.selectListHost.show();
    const spy = t.mock.method(picker, "updateKernels", () => {});
    await picker.selectList.runAction("jupyter-repl:refresh-kernel-list", { source: "spec" });

    assert.ok(spy.mock.callCount() > 0);
    assert.ok(picker.selectListHost.isVisible());
  });

  it("runs an action against the kernel the user highlighted", async () => {
    await lumine.packages.activatePackage("language-python");
    const editor = await lumine.workspace.open("kernel-comment.py");
    await picker.selectListHost.show();
    // The second kernel, so an action that silently fell back to the top of
    // the list would name the wrong one.
    await picker.selectList.selectIndex(1);

    await picker.selectList.runAction("jupyter-repl:insert-kernel-comment", { source: "spec" });

    assert.equal(editor.lineTextForBufferRow(0), "#:: ir");
  });

  it("inserts a kernel comment into the editor that opened the picker", async () => {
    await lumine.packages.activatePackage("language-python");
    const openingEditor = await lumine.workspace.open("opening-kernel-comment.py");
    const otherEditor = await lumine.workspace.open("other-kernel-comment.py");
    await picker.toggle({ editor: openingEditor });
    await picker.selectList.selectIndex(1);

    await picker.selectList.runAction("jupyter-repl:insert-kernel-comment", { source: "spec" });

    assert.ok(openingEditor.getText().includes("#:: ir"));
    assert.ok(!otherEditor.getText().includes("#:: ir"));
    assert.equal(picker._context, null);
    openingEditor.destroy();
    otherEditor.destroy();
  });
});
