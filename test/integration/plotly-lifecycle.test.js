const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const etch = require("@lumine-code/etch");
const {
  PlotlyTransform,
  plotlyHtmlRenderer,
  runtime,
} = require("../../lib/components/result-view/plotly");

function figure(value = 1) {
  return { data: [{ x: [value], y: [2] }], layout: { title: "A plot" } };
}

describe("Plotly output lifecycle", () => {
  let component;
  let plotly;

  beforeEach((t) => {
    plotly = {
      Icons: { camera: {} },
      newPlot: t.mock.fn(globalThis.mockResult.value(Promise.resolve())),
      react: t.mock.fn(globalThis.mockResult.value(Promise.resolve())),
      purge: t.mock.fn(),
      toImage: t.mock.fn(globalThis.mockResult.value(Promise.resolve("data:image/png;base64,AA"))),
    };
    t.mock.method(runtime, "load", globalThis.mockResult.value(plotly));
  });

  afterEach(() => {
    component?.destroy();
    component = null;
  });

  it("contains malformed figure JSON and renders the plain-text fallback", async () => {
    component = new PlotlyTransform({ data: "{invalid", fallback: "figure fallback" });
    await component.plotPromise;

    assert.ok(component.element.querySelector(".output-plotly-error"));
    assert.ok(component.element.textContent.includes("figure fallback"));
    assert.equal(runtime.load.mock.callCount(), 0);
  });

  it("contains a rejected plot initialization without replacing its root", async () => {
    plotly.newPlot.mock.mockImplementation(
      globalThis.mockResult.value(Promise.reject(new Error("GPU unavailable"))),
    );
    component = new PlotlyTransform({ data: figure(), fallback: "chart fallback" });
    const root = component.element;
    await component.plotPromise;
    etch.updateSync(component);

    assert.equal(component.element, root);
    assert.ok(component.element.textContent.includes("GPU unavailable"));
    assert.ok(component.element.textContent.includes("chart fallback"));
  });

  it("protects kernel-owned traces from Plotly's mutations", async () => {
    const original = figure();
    plotly.newPlot.mock.mockImplementation((_element, data) => {
      data[0].uid = "plotly-added";
      data[0].x.push(99);
      return Promise.resolve();
    });
    component = new PlotlyTransform({ data: original });
    await component.plotPromise;

    assert.deepEqual(original, figure());
  });

  for (const Memory of [ArrayBuffer, SharedArrayBuffer]) {
    it(`isolates typed series and offset views backed by ${Memory.name}`, async () => {
      const source = new Float64Array(new Memory(4 * Float64Array.BYTES_PER_ELEMENT));
      source.set([10, 20, 30, 40]);
      const x = source.subarray(1, 3);
      const y = new Uint16Array([5, 6]);
      component = new PlotlyTransform({ data: { data: [{ x, y }], layout: {} } });
      await component.plotPromise;
      const [trace] = plotly.newPlot.mock.calls[0].arguments[1];
      assert.ok(trace.x instanceof Float64Array);
      assert.ok(trace.y instanceof Uint16Array);
      assert.deepEqual([...trace.x], [20, 30]);
      trace.x[0] = 0;
      trace.y[1] = 0;
      assert.deepEqual([...source], [10, 20, 30, 40]);
      assert.deepEqual([...y], [5, 6]);
    });
  }

  it("rejects executable figure fields before loading Plotly", async (t) => {
    const callback = t.mock.fn();
    component = new PlotlyTransform({
      data: { data: [{ x: [1], callback }], layout: {} },
      fallback: "plain chart",
    });
    await component.plotPromise;
    assert.equal(component.getFigure(), null);
    assert.equal(runtime.load.mock.callCount(), 0);
    assert.equal(callback.mock.callCount(), 0);
    assert.equal(component.element.querySelector(".output-text").textContent, "plain chart");
  });

  it("parses a JSON figure into a fresh object with working chart controls", async () => {
    component = new PlotlyTransform({ data: JSON.stringify(figure()) });
    await component.plotPromise;
    const [, traces, , options] = plotly.newPlot.mock.calls[0].arguments;
    assert.deepEqual(traces, figure().data);
    assert.equal(options.modeBarButtonsToAdd[0].click, component.downloadImage);
  });

  it("does not replot an unchanged figure during a parent redraw", async () => {
    const data = figure();
    component = new PlotlyTransform({ data });
    await component.plotPromise;
    await component.update({ data });

    assert.equal(plotly.newPlot.mock.callCount(), 1);
    assert.equal(plotly.react.mock.callCount(), 0);
  });

  it("keeps parsed HTML figures stable across repeated parent redraws", () => {
    const html = '<script>Plotly.newPlot("chart", [{"x":[1]}], {"title":"safe"});</script>';
    const bundle = { "text/vnd.plotly.v1+html": html };
    const first = plotlyHtmlRenderer(html, {}, bundle);
    const repeated = plotlyHtmlRenderer(html, {}, bundle);

    assert.equal(repeated.props.data, first.props.data);
  });

  it(
    "renders and updates a figure through the installed Plotly runtime",
    { timeout: 15000 },
    async () => {
      runtime.load.mock.restore();
      component = new PlotlyTransform({ data: figure(1) });
      globalThis.attachToDOM(component.element);
      await component.plotPromise;
      assert.equal(component.plotError, null);
      assert.ok(component.refs.plot.querySelector("svg.main-svg"));

      await component.update({ data: figure(3) });
      assert.equal(component.plotError, null);
      assert.deepEqual(component.refs.plot.data[0].x, [3]);
    },
  );

  it("waits for initialization before applying the next figure", async () => {
    let finishFirst;
    plotly.newPlot.mock.mockImplementation(
      globalThis.mockResult.value(new Promise((resolve) => (finishFirst = resolve))),
    );
    component = new PlotlyTransform({ data: figure(1) });
    const first = component.plotPromise;
    await window.conditionPromise(() => plotly.newPlot.mock.callCount() === 1);
    const next = component.update({ data: figure(3) });
    await Promise.resolve();

    assert.equal(plotly.newPlot.mock.callCount(), 1);
    assert.equal(plotly.react.mock.callCount(), 0);
    finishFirst();
    await first;
    await next;

    assert.equal(plotly.react.mock.callCount(), 1);
    const [_element, data, layout, options] = plotly.react.mock.calls.at(-1).arguments;
    assert.deepEqual(data[0].x, [3]);
    assert.equal(layout.paper_bgcolor, "rgba(0,0,0,0)");
    assert.deepEqual(options.modeBarButtonsToRemove, ["toImage"]);
  });

  it("purges resources created after the view was destroyed", async () => {
    let finishPlot;
    plotly.newPlot.mock.mockImplementation(
      globalThis.mockResult.value(new Promise((resolve) => (finishPlot = resolve))),
    );
    component = new PlotlyTransform({ data: figure() });
    await window.conditionPromise(() => plotly.newPlot.mock.callCount() === 1);
    const anchor = component.refs.plot;
    component.destroy();
    globalThis.assertCalledWith(plotly.purge, anchor);
    finishPlot();
    await component.plotPromise;

    assert.equal(plotly.purge.mock.callCount(), 2);
    component = null;
  });

  it("contains image export failures and explains them to the user", async (t) => {
    const notification = t.mock.method(lumine.notifications, "addError", () => {});
    component = new PlotlyTransform({ data: figure() });
    await component.plotPromise;
    plotly.toImage.mock.mockImplementation(
      globalThis.mockResult.value(Promise.reject(new Error("cannot export canvas"))),
    );
    await component.downloadImage(component.refs.plot);

    globalThis.assertCalledWith(notification, "Failed to download plot", {
      detail: "cannot export canvas",
    });
  });

  it("does not retain or draw a runtime imported after its view closes", async () => {
    let finishImport;
    runtime.load.mock.mockImplementation(
      globalThis.mockResult.value(
        new Promise((resolve) => {
          finishImport = resolve;
        }),
      ),
    );
    component = new PlotlyTransform({ data: figure() });
    await window.conditionPromise(() => runtime.load.mock.callCount() > 0);
    component.destroy();
    finishImport(plotly);
    await component.plotPromise;
    assert.equal(component.Plotly, undefined);
    assert.equal(plotly.newPlot.mock.callCount(), 0);
    assert.equal(plotly.purge.mock.callCount(), 0);
    component = null;
  });

  it("draws only the latest figure after a pending runtime import", async () => {
    let finishImport;
    runtime.load.mock.mockImplementation(
      globalThis.mockResult.value(
        new Promise((resolve) => {
          finishImport = resolve;
        }),
      ),
    );
    component = new PlotlyTransform({ data: figure(1) });
    await window.conditionPromise(() => runtime.load.mock.callCount() > 0);
    const updating = component.update({ data: figure(3) });
    finishImport(plotly);
    await updating;
    assert.equal(plotly.newPlot.mock.callCount(), 1);
    assert.deepEqual(plotly.newPlot.mock.calls.at(-1).arguments[1][0].x, [3]);
    assert.equal(plotly.react.mock.callCount(), 0);
  });

  it("contains an import failure and retries when a new figure arrives", async () => {
    runtime.load.mock.mockImplementation(
      globalThis.mockResult.sequence([
        Promise.reject(new Error("Cannot import Plotly")),
        Promise.resolve(plotly),
      ]),
    );
    component = new PlotlyTransform({ data: figure(1) });
    await component.plotPromise;
    assert.ok(component.element.textContent.includes("Cannot import Plotly"));
    assert.equal(component.Plotly, undefined);
    await component.update({ data: figure(3) });
    assert.equal(component.plotError, null);
    assert.equal(plotly.newPlot.mock.callCount(), 1);
  });
});
