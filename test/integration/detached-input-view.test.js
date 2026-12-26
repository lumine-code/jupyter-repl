const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Kernel input presentation ownership", () => {
  let view;

  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    globalThis.attachToDOM(lumine.workspace.getElement());
  });

  afterEach(async () => {
    view?.close();
    view = null;
    await lumine.workspace.discardEditorWindows();
    delete document.priorFocus;
  });

  it("opens input in the focused presentation without changing the main document's focus record", async (t) => {
    const extra = await lumine.workspace.openEditorWindow({ show: false });
    t.mock.method(lumine.workspace, "getFocusedWindow", () => extra);
    const InputView = require("../../lib/input-view");
    view = new InputView({ prompt: "Value?" });
    view.attach();
    assert.equal(view.element.ownerDocument, extra.getDocument());
    assert.equal(document.priorFocus, undefined);
  });

  it("keeps a pending answer when its presentation closes and rehosts it in the main window", async (t) => {
    const extra = await lumine.workspace.openEditorWindow({ show: false });
    const InputView = require("../../lib/input-view");
    const confirmed = t.mock.fn();
    view = new InputView({ prompt: "Value?", allowCancel: true }, confirmed);
    view.attach({ window: extra });
    assert.equal(view.element.ownerDocument, extra.getDocument());
    view.miniEditor.setText("pending answer");
    await lumine.workspace.closeEditorWindow(extra);
    assert.notEqual(view.closed, true);
    assert.equal(view.element.ownerDocument, document);
    assert.equal(view.miniEditor.getText(), "pending answer");
    assert.equal(confirmed.mock.callCount(), 0);
  });

  it("delivers cancellation once even when the owning request also closes", (t) => {
    const InputView = require("../../lib/input-view");
    const cancelled = t.mock.fn();
    view = new InputView({ allowCancel: true }, null, cancelled);
    view.cancel();
    view.cancel();
    assert.equal(cancelled.mock.callCount(), 1);
  });

  it("keeps a required password request open on Escape and submits its masked draft once", (t) => {
    const InputView = require("../../lib/input-view");
    const confirmed = t.mock.fn();
    const cancelled = t.mock.fn();
    const baseline = lumine.textEditors.getEditors().length;
    view = new InputView({ password: true, allowCancel: false }, confirmed, cancelled);
    view.attach();
    const editor = view.miniEditor;
    editor.setText("kernel secret");
    assert.equal(editor.getElement().style.webkitTextSecurity, "disc");
    lumine.commands.dispatch(editor.getElement(), "core:cancel");
    assert.notEqual(view.closed, true);
    assert.equal(cancelled.mock.callCount(), 0);
    lumine.commands.dispatch(editor.getElement(), "core:confirm");
    view.confirm();
    assert.deepEqual(
      confirmed.mock.calls.map((call) => call.arguments),
      [["kernel secret"]],
    );
    assert.equal(lumine.textEditors.getEditors().length, baseline);
  });

  it("keeps a cancellable request alive while focus moves to its Submit button", async (t) => {
    const InputView = require("../../lib/input-view");
    const confirmed = t.mock.fn();
    const cancelled = t.mock.fn();
    view = new InputView({ allowCancel: true }, confirmed, cancelled);
    view.attach();
    view.miniEditor.setText("answer");
    const submit = view.element.querySelector(".btn-primary");
    submit.focus();
    await Promise.resolve();
    assert.equal(cancelled.mock.callCount(), 0);
    submit.click();
    assert.deepEqual(
      confirmed.mock.calls.map((call) => call.arguments),
      [["answer"]],
    );
  });

  it("cancels an optional request when focus leaves its action button", async (t) => {
    const InputView = require("../../lib/input-view");
    const cancelled = t.mock.fn();
    view = new InputView({ allowCancel: true }, null, cancelled);
    const outside = document.createElement("button");
    globalThis.attachToDOM(outside);
    view.attach();
    t.mock.method(document, "hasFocus", () => true);
    view.miniEditor.getElement().focus();
    view.element.querySelector(".btn-primary").focus();
    await Promise.resolve();
    assert.notEqual(view.closed, true);
    outside.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await new Promise((resolve) => window.requestAnimationFrame(resolve));
    assert.equal(view.closed, true);
    assert.equal(cancelled.mock.callCount(), 1);
  });

  it("resumes a required input after a covering modal closes without losing its draft", async (t) => {
    const InputView = require("../../lib/input-view");
    const confirmed = t.mock.fn();
    view = new InputView({ allowCancel: false }, confirmed);
    view.attach();
    const editor = view.miniEditor;
    editor.setText("pending answer");
    const cover = lumine.workspace.addModalPanel({ item: document.createElement("button") });
    assert.equal(view.panel.isVisible(), false);
    assert.notEqual(view.closed, true);
    cover.destroy();
    await new Promise((resolve) => window.requestAnimationFrame(resolve));
    assert.equal(view.panel.isVisible(), true);
    assert.equal(view.miniEditor, editor);
    assert.equal(editor.getText(), "pending answer");
    assert.equal(confirmed.mock.callCount(), 0);
  });

  it("recreates an externally destroyed required panel without resolving its request", async (t) => {
    const InputView = require("../../lib/input-view");
    const confirmed = t.mock.fn();
    view = new InputView({ allowCancel: false }, confirmed);
    view.attach();
    const previous = view.panel;
    const editor = view.miniEditor;
    editor.setText("preserved answer");
    previous.destroy();
    await new Promise((resolve) => window.requestAnimationFrame(resolve));
    assert.notEqual(view.panel, previous);
    assert.equal(view.panel.isVisible(), true);
    assert.notEqual(view.closed, true);
    assert.equal(editor.isDestroyed(), false);
    assert.equal(editor.getText(), "preserved answer");
    assert.equal(confirmed.mock.callCount(), 0);
  });

  it("does not attach a retired input view to a new modal host", (t) => {
    const InputView = require("../../lib/input-view");
    view = new InputView({ prompt: "Retired" });
    view.close();
    const add = t.mock.method(lumine.workspace, "addModalPanel");
    view.attach();
    assert.equal(add.mock.callCount(), 0);
  });

  for (const focused of [true, false]) {
    it(`restores only its own prior focus when its document is focused: ${focused}`, async (t) => {
      const extra = await lumine.workspace.openEditorWindow({ show: false });
      const document = extra.getDocument();
      const prior = document.createElement("button");
      document.body.append(prior);
      const active = t.mock.getter(document, "activeElement", () => prior);
      t.mock.method(
        document,
        "hasFocus",
        (
          (value) => () =>
            value
        )(focused),
      );
      const InputView = require("../../lib/input-view");
      view = new InputView({ prompt: "Value?" });
      view.attach({ window: extra });
      const focus = t.mock.method(prior, "focus", () => {});
      active.mock.mockImplementation(
        (
          (value) => () =>
            value
        )(view.miniEditor.element),
      );
      view.close();
      assert.equal(focus.mock.callCount(), focused ? 1 : 0);
    });
  }
});
