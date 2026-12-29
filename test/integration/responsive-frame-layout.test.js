const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");

function isCloseTo(actual, expected, precision = 2) {
  if (actual === null || expected === null) throw new TypeError("Expected numbers");
  if (Math.abs(expected) === Infinity) return actual === expected;
  const scale = 10 ** (precision + 1);
  return Math.round(Math.abs(expected - actual) * scale) <= (10 ** -precision / 2) * scale;
}
const path = require("path");

describe("responsive output layout", () => {
  let etch, OutputStore, OutputLayout, ResultViewComponent, History, ScrollList;
  let stylesheet, hosts, components, layouts, stores, previousWrap;

  const frameHTML = (width = "100%") =>
    `<iframe src="http://127.0.0.1:8050/" width="${width}" height="650" frameborder="0"></iframe>`;

  const contentWidth = (element) => {
    const style = getComputedStyle(element);
    return element.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  };

  const width = (element) => element.getBoundingClientRect().width;

  function mount(surface, html = frameHTML(), hostWidth = 1000) {
    return mountOutput(
      surface,
      { output_type: "display_data", data: { "text/html": html }, metadata: {} },
      hostWidth,
    );
  }

  function mountOutput(surface, output, hostWidth) {
    const store = new OutputStore();
    store.appendOutput(output);
    stores.push(store);

    const host = document.createElement("div");
    host.className = surface === "inline" ? "jupyter-repl marker" : "jupyter-repl";
    host.style.cssText = `width: ${hostWidth}px; height: 760px; font-size: 14px; --ui-spacing: 8px; --base-border-color: rgb(50, 50, 50);`;
    hosts.push(host);

    let component, layout, panel;
    if (surface === "inline") {
      layout = new OutputLayout(store);
      layout.updatePosition({
        editorWidth: hostWidth,
        lineLength: 40,
        charWidth: 8,
        lineHeight: 16,
      });
      layouts.push(layout);
      component = new ResultViewComponent({ store, layout, editor: null, showResult: true });
      host.appendChild(component.element);
    } else {
      panel = document.createElement("div");
      panel.className = "sidebar output-area";
      host.appendChild(panel);
      component =
        surface === "history" ? new History({ store }) : new ScrollList({ outputs: store.outputs });
      panel.appendChild(component.element);
    }
    components.push(component);
    etch.updateSync(component);

    const frame = host.querySelector("iframe");
    // Keep the emitted HTTP src intact while avoiding a Dash server or network
    // dependency. srcdoc changes only the embedded document, not frame layout.
    if (frame) frame.srcdoc = "<!doctype html><title>Layout fixture</title>";
    globalThis.attachToDOM(host);

    return {
      host,
      panel,
      component,
      store,
      frame,
      container: host.querySelector(".multiline-container"),
      resizeHost(hostWidth) {
        host.style.width = `${hostWidth}px`;
        if (layout) {
          layout.updatePosition({ editorWidth: hostWidth });
          etch.updateSync(component);
        }
      },
    };
  }

  beforeEach(() => {
    previousWrap = lumine.config.get("jupyter-repl.wrapOutput");
    etch = require("@lumine-code/etch");
    OutputStore = require("../../lib/store/output");
    OutputLayout = require("../../lib/components/result-view/output-layout");
    ResultViewComponent = require("../../lib/components/result-view/result-view");
    History = require("../../lib/components/result-view/history");
    ScrollList = require("../../lib/components/result-view/list");
    stylesheet = lumine.themes.requireStylesheet(
      path.join(__dirname, "../..", "styles", "main.css"),
    );
    hosts = [];
    components = [];
    layouts = [];
    stores = [];
  });

  afterEach(() => {
    for (const component of components) component.destroy();
    for (const layout of layouts) layout.destroy();
    for (const store of stores) store.emitter.dispose();
    for (const host of hosts) host.remove();
    stylesheet.dispose();
    if (previousWrap === undefined) lumine.config.unset("jupyter-repl.wrapOutput");
    else lumine.config.set("jupyter-repl.wrapOutput", previousWrap);
  });

  it("reveals native result buttons when reached by keyboard focus", () => {
    const result = mount("inline", "<div>Rendered output</div>");
    const close = result.host.querySelector(".result-close");
    const actions = result.host.querySelector(".result-actions");
    assert.equal(close.tagName, "BUTTON");
    assert.equal(close.type, "button");
    assert.equal(close.getAttribute("aria-label"), "Close result");
    close.focus();
    assert.equal(document.activeElement, close);
    assert.equal(getComputedStyle(actions).opacity, "1");
  });

  it("reserves always-visible inline gutters only for overflowing output axes", async () => {
    const { component, host } = mount(
      "inline",
      '<div class="scrollbar-extent" style="width:60px;height:20px">Output</div>',
    );
    component.resizedWidth = 200;
    component.resizedHeight = 80;
    etch.updateSync(component);
    component.afterRender();
    const display = component.refs.display;
    const extent = host.querySelector(".scrollbar-extent");
    const vertical = lumine.scrollbars.getVerticalTrack(display);
    const horizontal = vertical.parentElement.querySelector(".lumine-scrollbar.horizontal");

    assert.equal(display.dataset.scrollbarLayout, "gutter");
    assert.equal(display.dataset.scrollbar, "always");

    for (const [width, height, x, y] of [
      [60, 20, false, false],
      [60, 300, false, true],
      [400, 20, true, false],
      [400, 300, true, true],
      [60, 20, false, false],
    ]) {
      extent.style.width = `${width}px`;
      extent.style.height = `${height}px`;
      component.scrollbar.refresh();
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const geometry = lumine.scrollbars.getGeometry(display);

      assert.equal(geometry.canScrollHorizontally, x, `${width} × ${height}`);
      assert.equal(geometry.canScrollVertically, y, `${width} × ${height}`);
      assert.equal(display.offsetWidth - display.clientWidth, y ? geometry.verticalSize : 0);
      assert.equal(display.offsetHeight - display.clientHeight, x ? geometry.horizontalSize : 0);
      assert.equal(vertical.checkVisibility({ visibilityProperty: true }), y);
      assert.equal(horizontal.checkVisibility({ visibilityProperty: true }), x);
      if (x || y) assert.equal(vertical.parentElement.classList.contains("is-persistent"), true);
    }
  });

  for (const surface of ["history", "list"]) {
    it(`marks only the primary ${surface} output scroller for automatic overlays`, () => {
      const mounted = mount(surface);
      assert.equal(mounted.container.dataset.scrollbarLayout, "overlay");
      assert.equal(mounted.container.dataset.scrollbar, "auto");
      assert.equal(mounted.frame.dataset.scrollbarLayout, undefined);
    });
  }

  for (const surface of ["inline", "history", "list"]) {
    it(`scrolls long ${surface} output on the shared track when wrapping is disabled`, async () => {
      const text = "value ".repeat(120);
      lumine.config.set("jupyter-repl.wrapOutput", false);
      const { component, container, host } = mountOutput(
        surface,
        { output_type: "stream", name: "stdout", text },
        320,
      );
      const display = surface === "inline" ? component.refs.display : container;
      const stream = host.querySelector("pre.output-stream");
      await globalThis.waitForFrames(() => display.classList.contains("lumine-scrollport"), {
        frames: 30,
        description: "output scrollport",
      });

      assert.equal(stream.textContent, text);
      assert.equal(getComputedStyle(stream).whiteSpace, "pre");
      assert.equal(getComputedStyle(stream).overflowX, "visible");
      assert.ok(display.scrollWidth > display.clientWidth);
      assert.equal(lumine.scrollbars.getGeometry(display).canScrollHorizontally, true);
      const track = lumine.scrollbars
        .getVerticalTrack(display)
        .parentElement.querySelector(".horizontal");
      await globalThis.waitForFrames(() => track.classList.contains("is-scrollable"), {
        frames: 30,
        description: "horizontal output scrollbar",
      });
      assert.ok(track.getBoundingClientRect().width > 0);
      assert.equal(getComputedStyle(track).cursor, "default");
      display.scrollLeft = 100;
      assert.ok(display.scrollLeft > 0);

      lumine.config.set("jupyter-repl.wrapOutput", true);
      etch.updateSync(component);
      assert.equal(getComputedStyle(stream).whiteSpace, "pre-wrap");
      assert.equal(display.scrollWidth, display.clientWidth);
      assert.equal(stream.textContent, text);
    });

    it(`fills the available ${surface} width and follows wide and narrow hosts`, () => {
      const mounted = mount(surface);
      const { component, container, frame, host, panel } = mounted;
      const browsingContext = frame.contentWindow;

      assert.equal(frame.getAttribute("src"), "http://127.0.0.1:8050/");
      assert.equal(frame.getAttribute("width"), "100%");
      assert.equal(frame.getAttribute("height"), "650");
      assert.equal(frame.getAttribute("frameborder"), "0");

      for (const hostWidth of [1000, 700, 240]) {
        mounted.resizeHost(hostWidth);
        const display = surface === "inline" ? component.refs.display : container;
        const available = surface === "inline" ? hostWidth - 16 : contentWidth(panel);

        assert.ok(isCloseTo(width(container), available, 0), `${surface} box at ${hostWidth}px`);
        assert.ok(
          isCloseTo(width(frame), contentWidth(display), 0),
          `${surface} frame at ${hostWidth}px`,
        );
        assert.ok(width(frame) > 0);
        assert.ok(width(frame) < hostWidth);
        assert.equal(host.querySelector("iframe"), frame);
        assert.equal(frame.contentWindow, browsingContext);
      }
    });
  }

  it("keeps an inline frame inside a dragged width and restores responsive sizing on reset", () => {
    const mounted = mount("inline");
    const { component, container, frame } = mounted;
    const display = component.refs.display;
    const startWidth = display.offsetWidth;
    component.element
      .querySelector(".result-resize")
      .dispatchEvent(
        new MouseEvent("mousedown", { button: 0, bubbles: true, clientX: 1000, clientY: 320 }),
      );
    const position = { clientX: 1000 + 420 - startWidth, clientY: 320 };
    window.dispatchEvent(new MouseEvent("mousemove", { ...position, buttons: 1 }));
    window.dispatchEvent(new MouseEvent("mouseup", { ...position, button: 0, bubbles: true }));

    assert.equal(component.resizedWidth, 420);
    assert.ok(isCloseTo(width(container), 422, 0));
    assert.ok(isCloseTo(width(frame), contentWidth(display), 0));
    mounted.resizeHost(700);
    assert.ok(isCloseTo(width(container), 422, 0));
    assert.ok(isCloseTo(width(frame), contentWidth(display), 0));

    component.resetSize();
    etch.updateSync(component);
    assert.equal(component.resizedWidth, null);
    assert.ok(isCloseTo(width(container), 684, 0));
    assert.ok(isCloseTo(width(frame), contentWidth(display), 0));
    assert.equal(mounted.host.querySelector("iframe"), frame);
  });

  for (const surface of ["inline", "history", "list"]) {
    it(`keeps percentage widths relative to the whole available ${surface} area`, () => {
      const mounted = mount(surface, frameHTML("50%"));
      for (const hostWidth of [1000, 700, 240]) {
        mounted.resizeHost(hostWidth);
        const display = surface === "inline" ? mounted.component.refs.display : mounted.container;
        const available = surface === "inline" ? hostWidth - 16 : contentWidth(mounted.panel);
        assert.ok(isCloseTo(width(mounted.container), available, 0));
        assert.ok(isCloseTo(width(mounted.frame), contentWidth(display) / 2, 0));
        assert.equal(mounted.frame.getAttribute("width"), "50%");
      }
    });

    it(`preserves an explicit numeric iframe width in ${surface}`, () => {
      const mounted = mount(surface, frameHTML("240"));
      assert.equal(width(mounted.frame), 240);
      mounted.resizeHost(700);
      assert.equal(width(mounted.frame), 240);
      assert.equal(mounted.frame.getAttribute("width"), "240");
    });
  }

  it("keeps ordinary short HTML output at its natural inline width", () => {
    const mounted = mount("inline", "<span>short</span>");
    assert.ok(width(mounted.container) > 0);
    assert.ok(width(mounted.container) < 200);
    const naturalWidth = width(mounted.container);
    mounted.resizeHost(700);
    assert.ok(isCloseTo(width(mounted.container), naturalWidth, 0));
  });

  for (const surface of ["inline", "list"]) {
    it(`keeps a responsive ${surface} frame within its host beside unwrapped stream output`, () => {
      lumine.config.set("jupyter-repl.wrapOutput", false);
      const mounted = mount(surface);
      mounted.store.appendOutput({
        output_type: "stream",
        name: "stdout",
        text: "x".repeat(10000),
      });
      if (surface === "list") mounted.component.update({ outputs: mounted.store.outputs });
      etch.updateSync(mounted.component);
      const stream = mounted.host.querySelector("pre.output-stream");
      assert.equal(stream.textContent.length, 10000);
      assert.equal(getComputedStyle(stream).whiteSpace, "pre");
      assert.equal(getComputedStyle(stream).overflowX, "visible");

      for (const hostWidth of [1000, 240]) {
        mounted.resizeHost(hostWidth);
        const display = surface === "inline" ? mounted.component.refs.display : mounted.container;
        assert.ok(isCloseTo(width(mounted.frame), contentWidth(display), 0));
        assert.ok(width(mounted.frame) < hostWidth);
        assert.ok(display.scrollWidth > display.clientWidth);
        assert.equal(mounted.host.querySelector("iframe"), mounted.frame);
      }
    });
  }

  it("releases responsive inline sizing when output is replaced with fixed or ordinary HTML", () => {
    const mounted = mount("inline");
    const replace = (html) => {
      mounted.store.appendOutput({ output_type: "clear_output", wait: true });
      mounted.store.appendOutput({
        output_type: "display_data",
        data: { "text/html": html },
        metadata: {},
      });
      etch.updateSync(mounted.component);
    };
    assert.ok(isCloseTo(width(mounted.container), 984, 0));

    replace(frameHTML("240"));
    assert.equal(width(mounted.host.querySelector("iframe")), 240);
    assert.ok(width(mounted.container) < 400);

    replace("<span>short</span>");
    assert.equal(mounted.host.querySelector("iframe"), null);
    assert.ok(width(mounted.container) < 200);

    replace(frameHTML());
    assert.ok(isCloseTo(width(mounted.container), 984, 0));
    assert.ok(
      isCloseTo(
        width(mounted.host.querySelector("iframe")),
        contentWidth(mounted.component.refs.display),
        0,
      ),
    );
  });

  it("accepts whitespace around a percentage width", () => {
    const mounted = mount("inline", frameHTML(" 100% "));
    assert.ok(isCloseTo(width(mounted.container), 984, 0));
    assert.ok(isCloseTo(width(mounted.frame), contentWidth(mounted.component.refs.display), 0));
  });

  it("responds to live width attributes without replacing or navigating the frame", () => {
    const mounted = mount("inline");
    const { component, container, frame, host } = mounted;
    const browsingContext = frame.contentWindow;
    frame.setAttribute("width", "240");
    assert.equal(width(frame), 240);
    assert.ok(width(container) < 400);

    frame.setAttribute("width", "100%");
    assert.ok(isCloseTo(width(container), 984, 0));
    assert.ok(isCloseTo(width(frame), contentWidth(component.refs.display), 0));
    assert.equal(host.querySelector("iframe"), frame);
    assert.equal(frame.contentWindow, browsingContext);
    assert.equal(frame.getAttribute("src"), "http://127.0.0.1:8050/");
    assert.equal(frame.srcdoc, "<!doctype html><title>Layout fixture</title>");
  });
});
