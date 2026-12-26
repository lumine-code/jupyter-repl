const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Inline output measurement across editor windows", () => {
  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
  });

  let lease, bubble, markerStore;

  afterEach(async () => {
    bubble?.destroy();
    markerStore?.destroy();
    lease?.dispose();
    lease = bubble = markerStore = null;
    await lumine.workspace.discardEditorWindows();
  });

  it("releases the source observer and binds measurement to the adopted editor", async (t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    const editor = await lumine.workspace.open();
    const extra = await lumine.workspace.openEditorWindow({ show: false });
    const source = t.mock.method(window, "ResizeObserver");
    const {
      observeEditorOutputMetrics,
    } = require("../../lib/components/result-view/editor-output-metrics");
    lease = observeEditorOutputMetrics(editor, () => {});
    const observer = source.mock.calls.at(-1).result;
    const disconnect = t.mock.method(observer, "disconnect");
    await lumine.workspace.movePaneItem(editor, {
      targetPane: extra.getEditorContainer().getActivePane(),
    });
    assert.ok(disconnect.mock.callCount() > 0);
  });

  it("treats a connected output in another window as rendered and measures it immediately", async (t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    const editor = await lumine.workspace.open();
    editor.setText("x\n");
    const MarkerStore = require("../../lib/store/markers");
    const ResultView = require("../../lib/components/result-view");
    markerStore = new MarkerStore();
    bubble = new ResultView(markerStore, editor, 0);
    const sourceObserver = bubble.resizeObserver;
    const disconnect = t.mock.method(sourceObserver, "disconnect");
    const extra = await lumine.workspace.openEditorWindow({ show: false });
    await lumine.workspace.movePaneItem(editor, {
      targetPane: extra.getEditorContainer().getActivePane(),
    });
    editor.element.appendChild(bubble.element);
    assert.equal(bubble.element.isConnected, true);
    assert.ok(disconnect.mock.callCount() > 0);
    assert.equal(bubble.resizeObserver instanceof extra.getDOMWindow().ResizeObserver, true);
    assert.equal(bubble.claimSelfResize([{ borderBoxSize: [{ blockSize: 100 }] }]), true);
    const invalidate = t.mock.method(
      editor.element,
      "invalidateBlockDecorationDimensions",
      () => {},
    );
    bubble._contentDirty = true;
    bubble._lastDetachedMeasure = Date.now();
    bubble.invalidateDecorationDimensions();
    assert.deepEqual(
      invalidate.mock.calls.map((call) => call.arguments),
      [[bubble.decoration]],
    );
  });

  it("moves hidden results in the row index before refreshing their displayed alignment", async (t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    const editor = await lumine.workspace.open();
    const MarkerStore = require("../../lib/store/markers");
    const ResultView = require("../../lib/components/result-view");
    const element = editor.getElement();
    const component = element.getComponent();
    const resultRow = 60;
    editor.setText("long line ".repeat(20).concat("\n").repeat(120));
    editor.setSoftWrapped(true);
    component.updateSync();
    markerStore = new MarkerStore();
    bubble = new ResultView(markerStore, editor, resultRow);
    const refresh = t.mock.method(bubble, "refreshPosition");
    try {
      element.style.display = "none";
      component.didHide();
      editor.update({ softWrapMaxColumn: 40 });

      editor.getBuffer().insert([0, 0], "prefix\n");

      assert.equal(markerStore.bubblesByRow.has(resultRow), false);
      assert.equal(markerStore.bubblesByRow.get(resultRow + 1)?.has(bubble), true);
      assert.equal(refresh.mock.callCount(), 0);

      element.style.display = "";
      component.didShow();

      assert.ok(refresh.mock.callCount() > 0);
      assert.equal(markerStore.bubblesByRow.get(resultRow + 1)?.has(bubble), true);

      element.style.display = "none";
      component.didHide();
      editor.getBuffer().insert(bubble.marker.getStartBufferPosition(), "!");
      assert.equal(markerStore.bubblesByRow.has(resultRow + 1), false);
      assert.equal(bubble.destroyed, true);
    } finally {
      element.style.display = "";
      editor.destroy();
    }
  });
});
