const { describe, afterEach, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const etch = require("@lumine-code/etch");
const OutputStore = require("../../lib/store/output");
const ResultViewComponent = require("../../lib/components/result-view/result-view");
const actions = require("../../lib/components/result-view/output-actions");

// The result bubble had no spec of its own. Everything that reached it went
// through `createResultBatch`, which only ever produced status messages, so the
// branch that actually renders output — the outputs, the toolbar, the expand
// button — was never rendered once.
//
// Call `afterRender` directly to examine the state before the next animation frame.

function blockStore() {
  // The component's default layout has no editor measurements, so it keeps
  // this result in block form until its own metrics arrive.
  return new OutputStore();
}

function stream(text) {
  return { output_type: "stream", name: "stdout", text };
}

function build(store, props) {
  return new ResultViewComponent({
    store,
    editor: null,
    showResult: true,
    ...props,
  });
}

function setOutputScrollChaining(t, value) {
  const getConfig = lumine.config.get.bind(lumine.config);
  t.mock.method(lumine.config, "get", (keyPath, ...args) =>
    keyPath === "jupyter-repl.outputScrollChaining" ? value : getConfig(keyPath, ...args),
  );
}

// The floor the grip clamps to, mirrored from result-view.jsx.
const MIN_RESIZE_WIDTH = 64;
const MIN_RESIZE_HEIGHT = 32;

function press(element, clientX, clientY) {
  element.dispatchEvent(
    new MouseEvent("mousedown", { button: 0, bubbles: true, clientX, clientY }),
  );
}

function drag(clientX, clientY) {
  window.dispatchEvent(new MouseEvent("mousemove", { buttons: 1, clientX, clientY }));
}

function release(clientX, clientY) {
  window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX, clientY }));
}

describe("the result bubble", () => {
  let component;

  afterEach(() => {
    component?.destroy();
    component = null;
  });

  it("renders a status while it has no output", () => {
    const store = blockStore();
    component = build(store);

    assert.equal(component.element.querySelector(".jupyter_cell_display"), null);
  });

  it("renders one element per output once output arrives", () => {
    const store = blockStore();
    store.appendOutput(stream("first\nsecond\n"));
    store.appendOutput({ output_type: "display_data", data: { "text/plain": "42" }, metadata: {} });
    component = build(store);
    etch.updateSync(component);

    const display = component.element.querySelector(".jupyter_cell_display");
    assert.notEqual(display, null);
    assert.equal(display.children.length, 2);
    assert.ok(component.element.textContent.includes("second"));
    assert.ok(component.element.textContent.includes("42"));
  });

  it("refreshes image actions when a replacement store has the same output count", () => {
    const image = new OutputStore();
    image.appendOutput({
      output_type: "display_data",
      data: { "image/png": "AAAA" },
    });
    const text = new OutputStore();
    text.appendOutput(stream("plain text"));
    component = build(image);
    component.afterRender();
    assert.equal(component.hasImage, true);

    component.update({ store: text });
    etch.updateSync(component);
    component.afterRender();
    assert.equal(component.hasImage, false);
    component.update({ store: image });
    etch.updateSync(component);
    component.afterRender();
    assert.equal(component.hasImage, true);
  });

  for (const replacement of ["deferred clear", "bounded history"]) {
    it(`refreshes image actions after ${replacement} replaces an output at the same count`, (t) => {
      const store = new OutputStore(replacement === "bounded history" ? 1 : Infinity);
      store.appendOutput(stream("plain text"));
      component = build(store);
      etch.updateSync(component);
      component.afterRender();
      assert.equal(component.hasImage, false);
      const scroll = component.outputScroll;
      let previousId = store.outputs[0]._id;
      t.mock.method(actions, "getImage");

      if (replacement === "deferred clear") {
        store.appendOutput({ output_type: "clear_output", wait: true });
        etch.updateSync(component);
        component.afterRender();
        assert.equal(actions.getImage.mock.callCount(), 0);
        assert.equal(store.outputs[0]._id, previousId);
      }
      store.appendOutput({ output_type: "display_data", data: { "image/png": "AAAA" } });
      etch.updateSync(component);
      component.afterRender();
      assert.equal(store.outputs.length, 1);
      assert.notEqual(store.outputs[0]._id, previousId);
      assert.equal(component.hasImage, true);
      assert.equal(actions.getImage.mock.callCount(), 1);
      previousId = store.outputs[0]._id;

      if (replacement === "deferred clear") {
        store.appendOutput({ output_type: "clear_output", wait: true });
        etch.updateSync(component);
        component.afterRender();
        assert.equal(component.hasImage, true);
        assert.equal(actions.getImage.mock.callCount(), 1);
      }
      store.appendOutput(stream("replacement text"));
      etch.updateSync(component);
      component.afterRender();
      assert.equal(store.outputs.length, 1);
      assert.notEqual(store.outputs[0]._id, previousId);
      assert.equal(component.hasImage, false);
      assert.equal(actions.getImage.mock.callCount(), 2);
      assert.equal(component.outputScroll, scroll);
    });
  }

  it("repaints geometry without probing images or replacing a rich renderer or scroll owner", (t) => {
    const store = blockStore();
    store.appendOutput({ output_type: "display_data", data: { "text/html": "<b>ready</b>" } });
    component = build(store);
    etch.updateSync(component);
    component.afterRender();
    const renderer = component.element.querySelector(".output-html");
    const display = component.refs.display;
    const scroll = component.outputScroll;
    t.mock.method(actions, "getImage");

    component.layout.updatePosition({
      editorWidth: 500,
      lineLength: 20,
      charWidth: 8,
      lineHeight: 16,
    });
    etch.updateSync(component);
    component.afterRender();
    assert.equal(actions.getImage.mock.callCount(), 0);
    assert.equal(component.element.querySelector(".output-html"), renderer);
    assert.equal(component.refs.display, display);
    assert.equal(component.outputScroll, scroll);
  });

  it("gives a block result hover chrome and an inline result none", () => {
    // The chrome is positioned out of the layout — the old toolbar is gone, so
    // nothing reserves space beside the content. Only what is about the box
    // itself is here; copy, open and save are context-menu items. Expand joins
    // close in the column once the content overflows.
    const store = blockStore();
    store.appendOutput(stream("a long enough line to stay a block\n"));
    component = build(store);
    etch.updateSync(component);

    assert.ok(component.element.className.includes("multiline-container"));
    assert.equal(component.element.querySelector(".toolbar"), null);
    const group = component.element.querySelector(".result-actions");
    assert.notEqual(group, null);
    assert.deepEqual(
      [...group.children].map((el) => el.classList[0]),
      ["result-close"],
    );
    assert.equal(component.element.querySelector(".result-expand"), null);
    assert.notEqual(component.element.querySelector(".result-resize"), null);

    component.destroy();

    const inline = new OutputStore();
    inline.appendOutput(stream("42"));
    component = build(inline);
    component.layout.updatePosition({
      editorWidth: 800,
      lineLength: 0,
      charWidth: 8,
      lineHeight: 16,
    });
    etch.updateSync(component);

    assert.equal(component.layout.isPlain, true);
    assert.ok(component.element.className.includes("inline-container"));
    assert.equal(component.element.querySelector(".result-actions"), null);
    assert.equal(component.element.querySelector(".result-resize"), null);
    assert.equal(component.element.children.length, 1);
  });

  it("keeps the chrome beside reserved scrollbar gutters", (t) => {
    // It sits inside the box, so a bar the display grows is a gutter it has to
    // clear — otherwise a button lands on the bar and the grip takes its drag.
    t.mock.method(lumine.scrollbars, "getGeometry", () => ({
      verticalSize: 13,
      horizontalSize: 11,
      canScrollVertically: true,
      canScrollHorizontally: true,
    }));
    attachOverflowingResult();

    assert.equal(component.gutterRight, 13);
    assert.equal(component.gutterBottom, 11);
    for (const part of component.element.querySelectorAll(".result-actions, .result-resize")) {
      assert.equal(part.style.right, `${component.gutterRight}px`);
    }
    assert.equal(
      component.element.querySelector(".result-resize").style.bottom,
      `${component.gutterBottom}px`,
    );
  });

  function renderStream(text, props) {
    const store = blockStore();
    store.appendOutput(stream(text));
    component = build(store, props);
    etch.updateSync(component);
    return component.refs.display;
  }

  function attachOverflowingResult(props) {
    renderStream("line\n".repeat(200), props);
    globalThis.attachToDOM(component.element);
    component.afterRender();
    etch.updateSync(component);
  }

  function observeWheel(t, { scrollable = true } = {}) {
    const display = renderStream(scrollable ? "line\n".repeat(200) : "one line\n");
    Object.defineProperties(display, {
      clientHeight: { configurable: true, value: 100 },
      scrollHeight: { configurable: true, value: scrollable ? 200 : 100 },
      clientWidth: { configurable: true, value: 100 },
      scrollWidth: { configurable: true, value: 100 },
      scrollTop: { configurable: true, value: 0, writable: true },
    });
    component.afterRender();
    const outerWheel = t.mock.fn();
    component.element.addEventListener("wheel", outerWheel);
    return { display, outerWheel };
  }

  it("offers expand only while the content overflows, and toggles it", () => {
    attachOverflowingResult();

    const expand = component.element.querySelector(".result-expand");
    assert.notEqual(expand, null);
    assert.ok(expand.className.includes("icon-unfold"));

    expand.onclick ? expand.onclick() : component.toggleExpand();
    etch.updateSync(component);

    assert.equal(component.expanded, true);
    assert.ok(component.element.querySelector(".result-expand").className.includes("icon-fold"));
  });

  it("does not cascade wheel scrolling from a scrollable result into the editor", (t) => {
    setOutputScrollChaining(t, false);
    const { display, outerWheel } = observeWheel(t);

    display.scrollTop = 0;
    display.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -10 }));
    display.scrollTop = 100;
    display.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 10 }));

    assert.equal(outerWheel.mock.callCount(), 0);
  });

  it("keeps the native wheel boundary at a result edge until chaining is enabled", (t) => {
    const key = "jupyter-repl.outputScrollChaining";
    const previous = lumine.config.get(key);
    t.after(() => lumine.config.set(key, previous));
    lumine.config.set(key, false);
    attachOverflowingResult();
    component.layout.updatePosition({ editorWidth: 500, charWidth: 8 }, { sync: true });
    component.afterRender();
    const display = component.refs.display;
    assert.ok(display.scrollHeight > display.clientHeight);
    const boundary = () => getComputedStyle(display).overscrollBehaviorY;
    assert.equal(boundary(), "contain");
    display.scrollTop = display.scrollHeight;
    component.afterRender();
    assert.equal(boundary(), "contain");
    lumine.config.set(key, true);
    assert.equal(boundary(), "auto");
    assert.equal(display.style.willChange, "scroll-position");
    lumine.config.set(key, false);
    assert.equal(boundary(), "contain");
    assert.equal(display.style.willChange, "");

    component.resizedHeight = display.scrollHeight + 20;
    etch.updateSync(component);
    component.afterRender();
    assert.equal(display.scrollHeight, display.clientHeight);
    assert.equal(display.scrollWidth, display.clientWidth);
    assert.equal(boundary(), "auto");
    component.resetSize();
    etch.updateSync(component);
    component.afterRender();
    assert.equal(boundary(), "contain");
  });

  it("contains horizontal overflow in an expanded result and releases it after shrinkage", (t) => {
    setOutputScrollChaining(t, false);
    const display = renderStream("output\n");
    component.expanded = true;
    Object.defineProperties(display, {
      clientHeight: { configurable: true, value: 100 },
      scrollHeight: { configurable: true, value: 100 },
      clientWidth: { configurable: true, value: 100 },
      scrollWidth: { configurable: true, value: 200, writable: true },
    });
    const outside = t.mock.fn();
    component.element.addEventListener("wheel", outside);
    component.afterRender();
    assert.equal(display.style.overscrollBehavior, "contain");
    display.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaX: -10 }));
    assert.equal(outside.mock.callCount(), 0);
    display.scrollWidth = display.clientWidth;
    component.afterRender();
    assert.equal(display.style.overscrollBehavior, "");
    display.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 10 }));
    assert.equal(outside.mock.callCount(), 1);
  });

  it("routes wheel input over the result controls through the same scrollport", (t) => {
    setOutputScrollChaining(t, false);
    attachOverflowingResult();
    const route = t.mock.method(component.scrollbar, "routeWheel", (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    for (const selector of [".result-close", ".result-expand", ".result-resize"]) {
      const wheel = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 40 });
      component.element.querySelector(selector).dispatchEvent(wheel);
      assert.equal(wheel.defaultPrevented, true);
    }
    assert.equal(route.mock.callCount(), 3);
  });

  it("returns both controls to the editor when a result fits, then restores routing", (t) => {
    setOutputScrollChaining(t, false);
    attachOverflowingResult();
    component.layout.updatePosition({ editorWidth: 500, charWidth: 8 }, { sync: true });
    component.afterRender();
    const display = component.refs.display;
    const routed = t.mock.method(component.scrollbar, "routeWheel", (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    for (const expanded of [true, false]) {
      component.expanded = expanded;
      etch.updateSync(component);
      component.afterRender();
      etch.updateSync(component);
      assert.equal(display.scrollHeight > display.clientHeight, !expanded);
      assert.equal(Boolean(component.wheelElement), !expanded);
      for (const selector of [".result-close", ".result-resize"]) {
        const wheel = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 40 });
        component.element.querySelector(selector).dispatchEvent(wheel);
        assert.equal(wheel.defaultPrevented, !expanded);
      }
    }
    assert.equal(routed.mock.callCount(), 2);
  });

  it("can enable scroll chaining from a result edge into the editor", (t) => {
    setOutputScrollChaining(t, true);
    const { display, outerWheel } = observeWheel(t);

    display.scrollTop = 50;
    display.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 10 }));
    assert.equal(outerWheel.mock.callCount(), 0);

    display.scrollTop = 100;
    display.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 10 }));
    assert.equal(outerWheel.mock.callCount(), 1);
  });

  it("keeps Shift horizontal and diagonal input on the delivered axes when chaining", (t) => {
    setOutputScrollChaining(t, true);
    const { display, outerWheel } = observeWheel(t);
    const wheel = (deltaX, deltaY) =>
      display.dispatchEvent(
        new WheelEvent("wheel", { bubbles: true, deltaX, deltaY, shiftKey: true }),
      );
    display.scrollTop = 0;
    wheel(10, 0);
    wheel(10, -5);
    assert.equal(outerWheel.mock.callCount(), 2);
    wheel(-10, 5);
    assert.equal(outerWheel.mock.callCount(), 2);
    wheel(0, 10);
    assert.equal(outerWheel.mock.callCount(), process.platform === "darwin" ? 2 : 3);
  });

  it("lets wheel events pass through a result that has no scrolling", (t) => {
    const { display, outerWheel } = observeWheel(t, { scrollable: false });

    display.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 10 }));

    assert.equal(outerWheel.mock.callCount(), 1);
  });

  it("owns the primary resize through a secondary release and captures the final position", (t) => {
    const onUserResize = t.mock.fn();
    attachOverflowingResult({ onUserResize });
    const display = component.refs.display;
    const width = display.offsetWidth,
      height = display.offsetHeight;
    const grip = component.element.querySelector(".result-resize");
    press(grip, 500, 500);
    window.dispatchEvent(new MouseEvent("mouseup", { button: 2, buttons: 1 }));
    assert.ok(component.resizeOrigin);
    const button = document.createElement("button");
    globalThis.attachToDOM(button);
    button.addEventListener("mouseup", (event) => event.stopPropagation(), { once: true });
    button.dispatchEvent(
      new MouseEvent("mouseup", { button: 0, bubbles: true, clientX: 440, clientY: 460 }),
    );
    assert.equal(component.resizeOrigin, null);
    assert.equal(component.resizedWidth, Math.max(MIN_RESIZE_WIDTH, width - 60));
    assert.equal(component.resizedHeight, Math.max(MIN_RESIZE_HEIGHT, height - 40));
    assert.deepEqual(
      onUserResize.mock.calls.map((call) => call.arguments[0]),
      [true, false],
    );
    drag(850, 850);
    assert.equal(component.resizedHeight, Math.max(MIN_RESIZE_HEIGHT, height - 40));
  });

  it("bounds layout work during a resize burst and flushes the exact release before paint", async (t) => {
    attachOverflowingResult();
    const display = component.refs.display;
    const height = display.offsetHeight;
    const render = t.mock.method(component, "render");
    press(component.element.querySelector(".result-resize"), 500, 500);
    for (let i = 1; i <= 200; i++) drag(500 - i, 500 - i);
    assert.ok(render.mock.callCount() <= 1, "synchronous renders: " + render.mock.callCount());
    window.dispatchEvent(new MouseEvent("mouseup", { button: 0, clientX: 491, clientY: 467 }));
    assert.equal(component.resizedHeight, Math.max(MIN_RESIZE_HEIGHT, height - 33));
    assert.equal(display.style.height, component.resizedHeight + "px");
    await new Promise(requestAnimationFrame);
    assert.equal(display.style.height, component.resizedHeight + "px");
    assert.equal(component.resizeOrigin, null);
  });

  it("retires a resize if the primary button has disappeared from a move", (t) => {
    const onUserResize = t.mock.fn();
    attachOverflowingResult({ onUserResize });
    press(component.element.querySelector(".result-resize"), 500, 500);
    drag(430, 470);
    const height = component.resizedHeight;
    window.dispatchEvent(new MouseEvent("mousemove", { buttons: 2, clientX: 120, clientY: 165 }));
    assert.equal(component.resizeOrigin, null);
    assert.equal(component.resizedHeight, height);
    assert.deepEqual(
      onUserResize.mock.calls.map((call) => call.arguments[0]),
      [true, false],
    );
  });

  it("resizes from the grip, clamps to a floor, and can be put back", (t) => {
    const onUserResize = t.mock.fn();
    attachOverflowingResult({ onUserResize });

    const display = component.refs.display;
    const width = display.offsetWidth;
    const height = display.offsetHeight;

    press(component.element.querySelector(".result-resize"), 500, 500);
    // The owner has to relax its re-measure budget for the whole gesture, or
    // the editor freezes at the pre-drag height four frames in.
    globalThis.assertCalledWith(onUserResize, true);

    drag(420, 460);
    assert.equal(component.resizedWidth, Math.max(MIN_RESIZE_WIDTH, width - 80));
    assert.equal(component.resizedHeight, Math.max(MIN_RESIZE_HEIGHT, height - 40));
    assert.equal(display.style.width, `${component.resizedWidth}px`);
    assert.equal(display.style.height, `${component.resizedHeight}px`);
    // A dragged height is the height: the 600px cap no longer describes the box.
    assert.equal(display.style.maxHeight, "none");

    // Far past the floor in both axes.
    drag(-5000, -5000);
    assert.equal(component.resizedWidth, MIN_RESIZE_WIDTH);
    assert.equal(component.resizedHeight, MIN_RESIZE_HEIGHT);

    release(-5000, -5000);
    globalThis.assertCalledWith(onUserResize, false);

    // The window listeners went with the release, so a stray move is nothing.
    drag(900, 900);
    assert.equal(component.resizedWidth, MIN_RESIZE_WIDTH);

    component.resetSize();
    etch.updateSync(component);
    assert.equal(component.resizedWidth, null);
    assert.equal(display.style.width, "");
    assert.equal(display.style.height, "");
    assert.equal(display.style.maxHeight, "600px");
  });

  it("hands the box back to expand when it is toggled after a drag", () => {
    // Both answer the same question, so the last one asked wins: fitting to the
    // content cannot leave a dragged height capping it.
    attachOverflowingResult();

    press(component.element.querySelector(".result-resize"), 500, 500);
    drag(400, 400);
    release(400, 400);
    assert.notEqual(component.resizedHeight, null);
    assert.equal(component.isScroller, true);

    component.toggleExpand();
    etch.updateSync(component);

    assert.equal(component.resizedHeight, null);
    assert.equal(component.expanded, true);
    assert.equal(component.isScroller, false);
    assert.equal(component.refs.display.style.maxHeight, "100%");
  });

  it("searches the rendered output for an image only when the outputs change", (t) => {
    const store = blockStore();
    store.appendOutput(stream("one\n"));
    component = build(store);
    etch.updateSync(component);
    component.afterRender();

    t.mock.method(actions, "getImage");

    // A further stream chunk merges into the output already there, so there is
    // nowhere new for an image to have appeared.
    store.appendOutput(stream("two\n"));
    etch.updateSync(component);
    component.afterRender();
    assert.equal(actions.getImage.mock.callCount(), 0);

    // A new output can carry one, so this one is worth walking the tree for.
    store.appendOutput({
      output_type: "display_data",
      data: { "image/png": "AAAA" },
      metadata: {},
    });
    etch.updateSync(component);
    component.afterRender();
    assert.equal(actions.getImage.mock.callCount(), 1);
    assert.equal(component.hasImage, true);
  });

  it("scrolls to the bottom of a block result", () => {
    const display = renderStream("line\n".repeat(200));
    // Detached layout otherwise clamps every offset to zero, even if the
    // component never writes the new bottom position.
    Object.defineProperties(display, {
      scrollTop: { configurable: true, writable: true, value: 5 },
      scrollHeight: { configurable: true, value: 300 },
      clientHeight: { configurable: true, value: 100 },
    });
    component.afterRender();
    assert.equal(display.scrollTop, 200);
  });
});

function controlResizeObserver(t, onCreate) {
  // Use a real constructor here. A proxy around Chromium’s native observer
  // can leave instances without the browser’s internal observer slots.
  const previous = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    constructor(callback) {
      onCreate?.(callback);
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  t.after(() => {
    globalThis.ResizeObserver = previous;
  });
}

describe("measuring after attachment", () => {
  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
  });

  // The bubble lives in a block decoration the editor attaches asynchronously.
  // A final output that patches first measures a detached element: zero
  // scrollHeight, so no expand button and no auto-scroll — and with no more
  // outputs coming, nothing else would ever correct it. The resize hook is
  // what re-measures once the element actually has a size.
  let component;

  afterEach(() => {
    component?.destroy();
    component = null;
  });

  it("recovers the expand overlay once the element has a real size", () => {
    // The overlay and the context menu both read this flag, so a
    // detached-then-attached bubble must still end up knowing it overflows.
    const store = blockStore();
    store.appendOutput(stream("line\n".repeat(200)));
    component = build(store);
    etch.updateSync(component);

    component.afterRender();
    assert.equal(component.showExpandButton, false);

    globalThis.attachToDOM(component.element);
    // What ResultView.handleElementResize triggers when the decoration lands.
    etch.updateSync(component);
    component.afterRender();
    etch.updateSync(component);

    assert.equal(component.showExpandButton, true);
    assert.notEqual(component.element.querySelector(".result-expand"), null);
  });

  async function openResults(t, count = 1) {
    const ResultView = require("../../lib/components/result-view");
    const MarkerStore = require("../../lib/store/markers");
    // Drive resize delivery explicitly while unrelated browser layout settles.
    controlResizeObserver(t);
    const editor = await lumine.workspace.open();
    const markers = new MarkerStore();
    const views = [];
    t.after(() => {
      for (const view of views) if (!view.destroyed) view.destroy();
      editor.destroy();
    });
    for (let row = 0; row < count; row++) views.push(new ResultView(markers, editor, row, true));
    return { editor, markers, views, view: views[0] };
  }

  it("middle click closes the result wherever on it the press lands", async (t) => {
    const { markers, view } = await openResults(t);
    view.outputStore.appendOutput(stream("42\n"));
    etch.updateSync(view.component);

    view.component.element.dispatchEvent(new MouseEvent("mousedown", { button: 1, bubbles: true }));

    assert.equal(view.destroyed, true);
    assert.equal(markers.markers.size, 0);
    assert.equal(markers.bubblesByRow.size, 0);
  });

  it("the resize hook re-renders the component", async (t) => {
    const { view } = await openResults(t);
    const updates = t.mock.method(view.component, "update");

    view.handleElementResize();
    assert.ok(updates.mock.callCount() > 0);
  });

  it("pins the editor's scroll anchor to the bubble for the length of a drag", async (t) => {
    // Growing a block decoration displaces everything after it, and the editor
    // answers by holding the cursor's row — or, when the cursor is off screen,
    // the viewport midpoint — still. Either slides this bubble by whatever the
    // drag just added, so the grip climbs out from under the pointer. For a
    // drag the bubble is the thing that must not move, so it takes the anchor.
    const { editor, view } = await openResults(t);
    const dispose = t.mock.fn();
    const pin = t.mock.method(editor.element, "pinScrollAnchorToBlockDecoration", () => ({
      dispose,
    }));
    view.setUserResizing(true);
    globalThis.assertCalledWith(pin, view.decoration);
    assert.equal(dispose.mock.callCount(), 0);

    // One gesture, one pin: a repeat start must not strand the first.
    view.setUserResizing(true);
    assert.equal(pin.mock.callCount(), 1);

    view.setUserResizing(false);
    assert.equal(dispose.mock.callCount(), 1);

    // A bubble closed mid-drag must not leave the anchor pinned to a
    // decoration that is about to stop existing.
    view.setUserResizing(true);
    view.destroy();
    assert.equal(dispose.mock.callCount(), 2);
  });

  it("keeps claiming re-measures for as long as the grip is held", async (t) => {
    // claimSelfResize budgets self-driven re-measures, because content that
    // sizes itself from the box it is measured in oscillates between two
    // heights forever. A drag changes the height every frame and so never
    // leaves the quiet gap that refills the budget — without the bypass the
    // allowance runs out four frames in and the editor holds the pre-drag
    // height while the content reflows under it.
    let now = 100000;
    t.mock.method(Date, "now", () => now);
    const { view } = await openResults(t);
    // claimSelfResize answers false for anything detached, since a detached
    // bubble has no layout to have resized.
    globalThis.attachToDOM(view.element);
    assert.equal(document.contains(view.element), true);

    const frame = (height) => {
      now += 16;
      return view.claimSelfResize([{ borderBoxSize: [{ blockSize: height }] }]);
    };
    const frames = (count, base) => Array.from({ length: count }, (_, i) => frame(base + i));

    // Unaided, a run of frames spends the burst allowance and then starves:
    // no gap between them is ever long enough to refill it.
    assert.deepEqual(frames(6, 100), [true, true, true, true, false, false]);

    // Held, every frame claims — for as long as the gesture runs.
    view.component.props.onUserResize(true);
    assert.deepEqual(frames(8, 200), [true, true, true, true, true, true, true, true]);

    // Released, and the budget is in charge again: still starved, until a gap
    // long enough to be something other than a drag refills it.
    view.component.props.onUserResize(false);
    assert.equal(frame(300), false);
    now += view.constructor.SELF_RESIZE_BURST_MS;
    assert.equal(frame(301), true);
  });

  it("asks the editor to re-measure the decoration once per content change", async (t) => {
    // The bubble's content streams into a detached element, where no resize
    // observer fires — without an explicit invalidation the editor keeps the
    // queued icon's height and the document grows bubble by bubble as
    // scrolling reveals them.
    const { editor, view } = await openResults(t);
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100000 });
    const invalidations = t.mock.method(
      editor.element,
      "invalidateBlockDecorationDimensions",
      () => {},
    );
    view.outputStore.appendOutput(stream("line\n".repeat(50)));
    etch.updateSync(view.component);
    view.component.afterRender();
    globalThis.assertCalledWith(invalidations, view.decoration);
    assert.equal(invalidations.mock.callCount(), 1);

    // A re-render without new content — the round trip a measurement pass
    // itself causes — must not re-invalidate, or measuring would loop.
    etch.updateSync(view.component);
    view.component.afterRender();
    assert.equal(invalidations.mock.callCount(), 1);

    // A further chunk inside the throttle window coalesces to a trailing
    // re-measure: streaming must not move the subtree into the editor's
    // measuring area every frame.
    view.outputStore.appendOutput(stream("more\n"));
    etch.updateSync(view.component);
    view.component.afterRender();
    assert.equal(invalidations.mock.callCount(), 1);

    const ResultViewClass = view.constructor;
    t.mock.timers.tick(ResultViewClass.DETACHED_MEASURE_THROTTLE_MS + 50);
    assert.equal(invalidations.mock.callCount(), 2);
  });

  it("does not remeasure an attached bubble for text beyond its visible limit", async (t) => {
    const { editor, view } = await openResults(t);
    const get = lumine.config.get.bind(lumine.config);
    let limit = 8;
    t.mock.method(lumine.config, "get", (key, ...args) =>
      key === "jupyter-repl.outputMaxLength" ? limit : get(key, ...args),
    );
    globalThis.attachToDOM(view.element);
    const invalidations = t.mock.method(
      editor.element,
      "invalidateBlockDecorationDimensions",
      () => {},
    );
    view.outputStore.appendOutput(stream("first\nsecond\n"));
    etch.updateSync(view.component);
    view.component.afterRender();
    await lumine.views.getNextUpdatePromise();
    assert.equal(invalidations.mock.callCount(), 1);
    const renders = t.mock.method(view.component, "render");
    for (let i = 0; i < 100; i++) view.outputStore.appendOutput(stream("more\n"));
    await new Promise((resolve) => lumine.views.updateDocument(resolve));
    assert.equal(renders.mock.callCount(), 0);
    assert.equal(invalidations.mock.callCount(), 1);
    limit = 0;
    view.outputStore.appendOutput(stream("last"));
    etch.updateSync(view.component);
    view.component.afterRender();
    assert.equal(invalidations.mock.callCount(), 2);
    assert.ok(view.element.textContent.includes("last"));
    await lumine.views.getNextUpdatePromise();
  });

  it("leaves the editor alone when a capped stream grows inside the same box", async (t) => {
    const styles = lumine.themes.requireStylesheet(
      require("node:path").join(__dirname, "../..", "styles", "main.css"),
    );
    t.after(() => styles.dispose());
    const { editor, view } = await openResults(t);
    globalThis.attachToDOM(view.element);
    const invalidations = t.mock.method(
      editor.element,
      "invalidateBlockDecorationDimensions",
      () => {},
    );
    const sync = t.mock.method(editor.component, "updateSync", () => {});
    const append = (text) => {
      view.outputStore.appendOutput(stream(text));
      etch.updateSync(view.component);
      view.component.afterRender();
    };
    append("log line\n".repeat(150));
    const port = view.component.refs.display;
    assert.equal(port.clientHeight, 600);
    assert.ok(port.scrollHeight > port.clientHeight);
    await new Promise((resolve) => lumine.views.updateDocument(resolve));
    const box = view.element.getBoundingClientRect();
    invalidations.mock.resetCalls();
    sync.mock.resetCalls();
    for (const text of ["more\n", "\r25%", "\r75%", "\r100%\n", "done"]) append(text);
    await new Promise((resolve) => lumine.views.updateDocument(resolve));
    assert.equal(view.element.getBoundingClientRect().height, box.height);
    assert.equal(invalidations.mock.callCount(), 0);
    assert.equal(sync.mock.callCount(), 0);
    assert.ok(port.textContent.endsWith("100%\ndone"));
    view.element.style.height = "200.125px";
    append("!");
    view.element.style.height = "200.375px";
    append("!");
    assert.equal(invalidations.mock.callCount(), 2);
    await new Promise((resolve) => lumine.views.updateDocument(resolve));
  });

  it("measures an attached bubble synchronously, in the frame that grew it", async (t) => {
    // The editor's own resize observer fires after paint, so left to it every
    // visible result pushed the content for one frame before the anchored
    // scroll caught up. The bubble knows it grew before the frame paints, and
    // runs the editor's measure-and-compensate pass in that same frame.
    const { editor, view } = await openResults(t);
    const invalidations = t.mock.method(
      editor.element,
      "invalidateBlockDecorationDimensions",
      () => {},
    );
    const syncUpdates = t.mock.method(editor.component, "updateSync", () => {});
    globalThis.attachToDOM(view.element);

    view.outputStore.appendOutput(stream("line\n".repeat(50)));
    etch.updateSync(view.component);
    view.component.afterRender();

    globalThis.assertCalledWith(invalidations, view.decoration);
    // One update flushes every bubble that grew this frame, so it is queued
    // on the editor's document scheduler — after they have all invalidated,
    // still before the frame paints.
    await lumine.views.getNextUpdatePromise();
    assert.equal(syncUpdates.mock.callCount(), 1);

    // A content-free re-render must not re-measure — the gate that stops
    // the measurement round trip from looping applies here too.
    invalidations.mock.resetCalls();
    etch.updateSync(view.component);
    view.component.afterRender();
    assert.equal(invalidations.mock.callCount(), 0);
  });

  it("updates the editor once for every bubble that grew in the same frame", async (t) => {
    // A run-all fills many bubbles per frame. Each has to invalidate its own
    // decoration, but one editor update flushes all of them — twenty asking
    // separately measured at half the wall time of a twenty-bubble run.
    const { editor, views } = await openResults(t, 5);
    for (const view of views) {
      globalThis.attachToDOM(view.element);
    }
    const invalidations = t.mock.method(
      editor.element,
      "invalidateBlockDecorationDimensions",
      () => {},
    );
    const syncUpdates = t.mock.method(editor.component, "updateSync", () => {});

    for (const view of views) {
      view.outputStore.appendOutput(stream("line\n".repeat(20)));
      etch.updateSync(view.component);
      view.component.afterRender();
    }
    await lumine.views.getNextUpdatePromise();

    // Every bubble still reports its own decoration as dirty...
    assert.equal(invalidations.mock.callCount(), views.length);
    // ...and they are flushed together.
    assert.equal(syncUpdates.mock.callCount(), 1);
  });

  it("cancels the last retired bubble's scheduled measurement and keeps the next one", async (t) => {
    const { editor, views } = await openResults(t, 3);
    for (const view of views) globalThis.attachToDOM(view.element);
    t.mock.method(editor.element, "invalidateBlockDecorationDimensions", () => {});
    const sync = t.mock.method(editor.component, "updateSync", () => {});
    const grow = (view) => {
      view.outputStore.appendOutput(stream("one\ntwo\n"));
      etch.updateSync(view.component);
      view.component.afterRender();
    };
    grow(views[0]);
    views[0].destroy();
    await new Promise((resolve) => lumine.views.updateDocument(resolve));
    assert.equal(sync.mock.callCount(), 0);
    grow(views[1]);
    grow(views[2]);
    views[1].destroy();
    await new Promise((resolve) => lumine.views.updateDocument(resolve));
    assert.equal(sync.mock.callCount(), 1);
  });
});

describe("the copy action", () => {
  // A kernel that renders a result as LaTeX still sends text/plain alongside
  // in the same bundle. The context menu must offer copy for it, and the copy
  // must produce that text even though the rendered SVG has none to select.
  const latexOutput = {
    output_type: "execute_result",
    data: { "text/plain": "24.775 deg", "text/latex": "$24.775\\,\\mathrm{deg}$" },
    metadata: {},
  };

  it("counts a LaTeX-rendered bundle as copyable", () => {
    // The gate the context menu's Copy Result item shows itself by.
    assert.equal(actions.hasCopyableContent([latexOutput]), true);
  });

  it("counts a WebP bundle as copyable", () => {
    assert.equal(
      actions.hasCopyableContent([
        { output_type: "display_data", data: { "image/webp": "AAAA" }, metadata: {} },
      ]),
      true,
    );
  });

  it("copies the bundle's own text when the rendered DOM has none", async (t) => {
    t.mock.method(lumine.clipboard, "write", () => {});
    const element = document.createElement("div"); // SVG paths: no innerText

    await actions.copyToClipboard(element, [latexOutput]);

    globalThis.assertCalledWith(lumine.clipboard.write, "24.775 deg");
  });

  it("prefers the rendered DOM text when there is some", async (t) => {
    t.mock.method(lumine.clipboard, "write", () => {});
    const element = document.createElement("div");
    element.textContent = "rendered text";
    // Detached elements report empty innerText; textContent is the fallback
    // the browser uses there, so patch innerText to behave as when attached.
    Object.defineProperty(element, "innerText", { get: () => element.textContent });

    await actions.copyToClipboard(element, [latexOutput]);

    globalThis.assertCalledWith(lumine.clipboard.write, "rendered text");
  });

  it("falls back to the LaTeX source for a math-only bundle", async (t) => {
    // IPython.display.Latex sends text/latex alone; the source is the only
    // text there is, and it is what a user would want on the clipboard.
    t.mock.method(lumine.clipboard, "write", () => {});
    const mathOnly = {
      output_type: "display_data",
      data: { "text/latex": "$x^2$" },
      metadata: {},
    };

    assert.equal(actions.hasCopyableContent([mathOnly]), true);
    await actions.copyToClipboard(document.createElement("div"), [mathOnly]);

    globalThis.assertCalledWith(lumine.clipboard.write, "$x^2$");
  });

  it("copies the Markdown source of a math-only notebook result", async (t) => {
    t.mock.method(lumine.clipboard, "write", () => {});
    const output = {
      output_type: "display_data",
      data: { "text/markdown": ["$$\n", "x^2\n", "$$"] },
    };
    assert.equal(actions.hasCopyableContent([output]), true);
    await actions.copyToClipboard(document.createElement("div"), [output]);
    globalThis.assertCalledWith(lumine.clipboard.write, "$$\nx^2\n$$");
  });
});

describe("a bubble whose content resizes itself", () => {
  // Content can change a bubble's height with no store update behind it: a
  // widget expanding an accordion, an image finishing its decode, a progress
  // bar growing a label. The dirty flag is written only by the store, so
  // nothing marked those, and the height the editor holds stayed behind. The
  // editor's own observer would correct it a frame later, but a frame late is
  // exactly the flicker the synchronous path exists to remove.
  //
  // The hazard on the other side is the loop the dirty flag was written for:
  // measuring parks the element in the editor's measuring area, which fires the
  // observer, which re-runs the render hooks.
  const ResultView = require("../../lib/components/result-view");
  const MarkerStore = require("../../lib/store/markers");

  let editor;
  let view;
  let invalidations;
  let deliver;
  let now;

  beforeEach(async (t) => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    // Capture the callback so an observation can be delivered by hand, with a
    // height — which is what the gate reads.
    controlResizeObserver(t, (callback) => {
      deliver = (blockSize) => callback([{ borderBoxSize: [{ blockSize }] }]);
    });
    editor = await lumine.workspace.open();
    view = new ResultView(new MarkerStore(), editor, 0, true);
    globalThis.attachToDOM(view.element);
    invalidations = t.mock.method(editor.element, "invalidateBlockDecorationDimensions", () => {});
    now = 100000;
    t.mock.method(Date, "now", () => now);
  });

  afterEach(async () => {
    view?.destroy();
    editor?.destroy();
    // Let the shared bubble measurement batch release this editor before
    // the workspace reset discards its scheduled document update.
    await new Promise((resolve) => lumine.views.updateDocument(resolve));
    view = null;
    editor = null;
    deliver = null;
  });

  it("asks to be re-measured", () => {
    deliver(500);
    etch.updateSync(view.component);
    view.component.afterRender();

    globalThis.assertCalledWith(invalidations, view.decoration);
  });

  it("ignores the measurement's own echo", () => {
    // The height the editor was last asked to measure comes back through the
    // observer; answering it would be answering ourselves.
    view._measuredHeight = 500;

    deliver(500);
    etch.updateSync(view.component);
    view.component.afterRender();

    assert.equal(invalidations.mock.callCount(), 0);
  });

  function oscillate() {
    for (let i = 0; i < 20; i++) {
      deliver(i % 2 === 0 ? 400 : 500);
      etch.updateSync(view.component);
      view.component.afterRender();
    }
  }

  it("stops asking when it oscillates with its own measurement", () => {
    // Content sized from the box it is measured in alternates between two
    // genuinely different heights, so neither the echo check nor the dirty flag
    // catches it. This is the anti-loop assertion.
    oscillate();

    assert.equal(invalidations.mock.callCount(), ResultView.SELF_RESIZE_BUDGET);
  });

  it("starts a fresh allowance after a quiet gap", () => {
    oscillate();
    const spent = invalidations.mock.callCount();

    now += ResultView.SELF_RESIZE_BURST_MS + 1;
    deliver(600);
    etch.updateSync(view.component);
    view.component.afterRender();

    assert.equal(invalidations.mock.callCount(), spent + 1);
  });

  it("ignores its own resize entries while detached", () => {
    // The detached branch is the one that parks the element in the measuring
    // area, so this must keep the old semantics exactly.
    view.element.remove();

    deliver(500);
    etch.updateSync(view.component);
    view.component.afterRender();

    assert.equal(invalidations.mock.callCount(), 0);
  });

  it("keeps the wrapper's box commensurable with what the editor measures", () => {
    // The gate compares an observed border-box height against the height the
    // editor recorded. A border, padding or margin on the wrapper would
    // decouple the two and both this gate and the editor's own guard would
    // start missing changes.
    const style = getComputedStyle(view.element);

    assert.equal(style.borderTopWidth, "0px");
    assert.equal(style.borderBottomWidth, "0px");
    assert.equal(style.paddingTop, "0px");
    assert.equal(style.paddingBottom, "0px");
    assert.equal(style.marginTop, "0px");
    assert.equal(style.marginBottom, "0px");
  });
});
