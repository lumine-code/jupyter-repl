const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("output data and presentation layout", () => {
  let etch, OutputStore, OutputLayout, Component, components, layouts, stores;

  const wide = { editorWidth: 800, lineLength: 40, charWidth: 8, lineHeight: 16 };
  const narrow = { editorWidth: 80, lineLength: 64, charWidth: 8, lineHeight: 24 };
  const stream = (text) => ({ output_type: "stream", name: "stdout", text });

  function data(text = "shared") {
    const store = new OutputStore();
    if (text != null) store.appendOutput(stream(text));
    stores.push(store);
    return store;
  }

  function layout(store, position = wide) {
    const presentation = new OutputLayout(store);
    presentation.updatePosition(position);
    layouts.push(presentation);
    return presentation;
  }

  function view(store, presentation) {
    const component = new Component({
      store,
      layout: presentation,
      editor: null,
      showResult: true,
    });
    components.push(component);
    etch.updateSync(component);
    return component;
  }

  beforeEach(() => {
    etch = require("@lumine-code/etch");
    OutputStore = require("../../lib/store/output");
    OutputLayout = require("../../lib/components/result-view/output-layout");
    Component = require("../../lib/components/result-view/result-view");
    components = [];
    layouts = [];
    stores = [];
  });

  afterEach(() => {
    for (const component of components) component.destroy();
    for (const presentation of layouts) presentation.destroy();
    for (const store of stores) store.emitter.dispose();
  });

  it("renders independent positions and inline choices for two views of the same data", () => {
    const store = data();
    const firstLayout = layout(store, wide);
    const secondLayout = layout(store, narrow);
    const first = view(store, firstLayout);
    const second = view(store, secondLayout);

    assert.equal(first.layout, firstLayout);
    assert.equal(second.layout, secondLayout);
    assert.equal(firstLayout.isPlain, true);
    assert.equal(secondLayout.isPlain, false);
    assert.equal(first.element.classList.contains("inline-container"), true);
    assert.equal(second.element.classList.contains("multiline-container"), true);
    assert.equal(first.element.style.marginLeft, "48px");
    assert.equal(second.element.style.maxWidth, "64px");
    assert.ok(first.element.textContent.includes("shared"));
    assert.ok(second.element.textContent.includes("shared"));
    assert.equal("position" in store, false);
    assert.equal("isPlain" in store, false);
    assert.equal("updatePosition" in store, false);
  });

  it("updates only the affected presentation without mutating or announcing output data", (t) => {
    const store = data();
    const firstLayout = layout(store, wide);
    const secondLayout = layout(store, narrow);
    const first = view(store, firstLayout);
    const second = view(store, secondLayout);
    const snapshot = JSON.stringify({
      outputs: store.outputs,
      status: store.status,
      executionCount: store.executionCount,
      index: store.index,
      lastCode: store.lastCode,
    });
    const dataChanged = t.mock.fn();
    const subscription = store.onDidUpdate(dataChanged);
    const updates = t.mock.method(etch, "update", async () => {});
    secondLayout.updatePosition({ editorWidth: 800, lineLength: 80 });

    assert.equal(dataChanged.mock.callCount(), 0);
    assert.ok(updates.mock.callCount() > 0);
    assert.equal(
      updates.mock.calls.map((call) => call.arguments).every(([component]) => component === second),
      true,
    );
    assert.deepEqual(firstLayout.position, wide);
    assert.equal(
      JSON.stringify({
        outputs: store.outputs,
        status: store.status,
        executionCount: store.executionCount,
        index: store.index,
        lastCode: store.lastCode,
      }),
      snapshot,
    );
    etch.updateSync(second);
    assert.equal(second.element.classList.contains("inline-container"), true);
    assert.equal(second.element.style.marginLeft, "88px");
    assert.equal(first.element.style.marginLeft, "48px");
    subscription.dispose();
  });

  it("announces one local layout change and ignores identical measurements", (t) => {
    const store = data();
    const presentation = layout(store);
    const changed = t.mock.fn();
    const dataChanged = t.mock.fn();
    const layoutSubscription = presentation.onDidUpdate(changed);
    const dataSubscription = store.onDidUpdate(dataChanged);

    assert.equal(presentation.updatePosition(wide), false);
    assert.equal(changed.mock.callCount(), 0);
    assert.equal(presentation.updatePosition({ lineLength: 48 }), true);
    assert.equal(changed.mock.callCount(), 1);
    assert.equal(presentation.updatePosition({ lineLength: 48 }), false);
    assert.equal(changed.mock.callCount(), 1);
    assert.equal(dataChanged.mock.callCount(), 0);
    layoutSubscription.dispose();
    dataSubscription.dispose();
  });

  it("refreshes both views when shared data changes and keeps their geometry separate", (t) => {
    const store = data();
    const firstLayout = layout(store, wide);
    const secondLayout = layout(store, narrow);
    const first = view(store, firstLayout);
    const second = view(store, secondLayout);
    const updates = t.mock.method(etch, "update", async () => {});
    store.appendOutput(stream(" data"));

    assert.equal(
      updates.mock.calls.map((call) => call.arguments).filter(([component]) => component === first)
        .length,
      1,
    );
    assert.equal(
      updates.mock.calls.map((call) => call.arguments).filter(([component]) => component === second)
        .length,
      1,
    );
    etch.updateSync(first);
    etch.updateSync(second);
    assert.ok(first.element.textContent.includes("shared data"));
    assert.ok(second.element.textContent.includes("shared data"));
    assert.deepEqual(firstLayout.position, wide);
    assert.deepEqual(secondLayout.position, narrow);
    assert.equal(first.element.classList.contains("inline-container"), true);
    assert.equal(second.element.classList.contains("multiline-container"), true);
  });

  it("recomputes inline fit when a merged stream grows without replacing its output record", () => {
    const store = data("12");
    const presentation = layout(store, { ...wide, editorWidth: 80, lineLength: 48 });
    const component = view(store, presentation);
    const output = store.outputs[0];
    const id = output._id;
    assert.equal(component.element.classList.contains("inline-container"), true);

    store.appendOutput(stream("34567"));
    etch.updateSync(component);

    assert.equal(store.outputs.length, 1);
    assert.equal(store.outputs[0], output);
    assert.equal(store.outputs[0]._id, id);
    assert.equal(store.outputs[0].text, "1234567");
    assert.equal(presentation.isPlain, false);
    assert.equal(component.element.classList.contains("multiline-container"), true);
  });

  for (const [name, bundle, inline] of [
    ["text/plain", { "text/plain": "42" }, true],
    ["a known rich MIME", { "text/plain": "42", "application/json": { value: 42 } }, false],
    [
      "an unsupported MIME with a plain fallback",
      { "text/plain": "42", "application/x-lumine-spec-unsupported": "unhandled" },
      true,
    ],
  ]) {
    it(`chooses presentation using renderable media for ${name}`, () => {
      const store = data(null);
      store.appendOutput({ output_type: "display_data", data: bundle, metadata: {} });
      const presentation = layout(store);
      const component = view(store, presentation);

      assert.equal(presentation.isPlain, inline);
      assert.equal(component.element.classList.contains("inline-container"), inline);
      assert.equal(component.element.classList.contains("multiline-container"), !inline);
    });
  }

  it("rebinds data and layout subscriptions without keeping the old sources alive", (t) => {
    const previousStore = data("before");
    const nextStore = data("after");
    const previousLayout = layout(previousStore, wide);
    const nextLayout = layout(nextStore, narrow);
    const component = view(previousStore, previousLayout);
    component.update({ ...component.props, store: nextStore, layout: nextLayout });
    etch.updateSync(component);
    const updates = t.mock.method(etch, "update", async () => {});

    previousStore.appendOutput(stream(" stale"));
    previousLayout.updatePosition({ lineLength: 100 });
    assert.equal(updates.mock.callCount(), 0);
    nextStore.appendOutput(stream(" live"));
    assert.equal(updates.mock.callCount(), 1);
    nextLayout.updatePosition({ editorWidth: 600 });
    assert.equal(updates.mock.callCount(), 2);
    etch.updateSync(component);
    assert.equal(component.layout, nextLayout);
    assert.ok(component.element.textContent.includes("after live"));
    assert.ok(!component.element.textContent.includes("before"));
  });

  it("rebinds an owned default layout when its component changes stores", () => {
    const previous = data("before");
    const next = data("after");
    const component = view(previous);
    const owned = component.layout;
    owned.updatePosition(wide);
    component.update({ ...component.props, store: next });
    etch.updateSync(component);

    assert.equal(component.layout, owned);
    assert.equal(component.layout.store, next);
    assert.ok(component.element.textContent.includes("after"));
    assert.equal(component.element.classList.contains("inline-container"), true);
  });

  it("disposes component subscriptions without destroying a borrowed layout", (t) => {
    const store = data();
    const presentation = layout(store);
    const component = view(store, presentation);
    const destroyLayout = t.mock.method(presentation, "destroy");
    component.destroy();
    components.splice(components.indexOf(component), 1);
    const updates = t.mock.method(etch, "update", async () => {});
    presentation.updatePosition({ lineLength: 100 });
    store.appendOutput(stream(" later"));

    assert.equal(destroyLayout.mock.callCount(), 0);
    assert.equal(updates.mock.callCount(), 0);
    assert.equal(presentation.destroyed, false);
  });

  it("destroys its owned fallback layout and refuses later measurements", (t) => {
    const component = view(data());
    const owned = component.layout;
    const destroyLayout = t.mock.method(owned, "destroy");
    component.destroy();
    components.splice(components.indexOf(component), 1);
    const position = { ...owned.position };

    assert.equal(destroyLayout.mock.callCount(), 1);
    assert.equal(owned.destroyed, true);
    assert.equal(owned.updatePosition(wide), false);
    assert.deepEqual(owned.position, position);
  });
});

describe("result view layout observer lifetime", () => {
  let ResultView, MarkerStore, editor, view, observers, previousObserver, markerCallbacks;

  beforeEach(async (t) => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    ResultView = require("../../lib/components/result-view");
    MarkerStore = require("../../lib/store/markers");
    observers = [];
    markerCallbacks = [];
    previousObserver = global.ResizeObserver;
    global.ResizeObserver = class {
      constructor(callback) {
        this.callback = callback;
        this.targets = [];
        this.disconnected = false;
        observers.push(this);
      }
      observe(target) {
        this.targets.push(target);
      }
      unobserve(target) {
        this.targets = this.targets.filter((item) => item !== target);
      }
      disconnect() {
        this.disconnected = true;
      }
    };
    editor = await lumine.workspace.open();
    editor.setText("value()");
    const mark = editor.markBufferPosition.bind(editor);
    t.mock.method(editor, "markBufferPosition", (...args) => {
      const marker = mark(...args);
      const subscribe = marker.onDidChange.bind(marker);
      t.mock.method(marker, "onDidChange", (callback) => {
        markerCallbacks.push(callback);
        return subscribe(callback);
      });
      return marker;
    });
    view = new ResultView(new MarkerStore(), editor, 0, true);
  });

  afterEach(() => {
    view?.destroy();
    editor?.destroy();
    global.ResizeObserver = previousObserver;
  });

  it("disconnects its observer and ignores queued geometry callbacks after destroy", (t) => {
    const presentation = view.layout;
    const observer = view.resizeObserver;
    const measure = t.mock.method(presentation, "updatePosition");
    const dataChanged = t.mock.fn();
    const subscription = view.outputStore.onDidUpdate(dataChanged);
    view.destroy();
    measure.mock.resetCalls();
    const position = { ...presentation.position };
    observer.callback([{ target: view.element, borderBoxSize: [{ blockSize: 100 }] }]);
    markerCallbacks.at(-1)({ isValid: true, textChanged: false });

    assert.equal(observer.disconnected, true);
    assert.equal(measure.mock.callCount(), 0);
    assert.deepEqual(presentation.position, position);
    assert.equal(dataChanged.mock.callCount(), 0);
    subscription.dispose();
  });
});
