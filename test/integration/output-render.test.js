const { describe, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const etch = require("@lumine-code/etch");
const path = require("path");
const { pathToFileURL } = require("url");
const { renderDisplay, isTextOutputOnly } = require("../../lib/components/result-view/display");
const { renderOutput } = require("../../lib/components/output");
const { HTML, detectMediaType } = require("../../lib/components/result-view/html");
const {
  VegaEmbed,
  embed: embedVega,
  loadVegaEmbed,
  runtime: vegaRuntime,
} = require("../../lib/components/result-view/vega");
const {
  PlotlyTransform,
  extractPlotlyFigure,
  plotlyHtmlRenderer,
} = require("../../lib/components/result-view/plotly");
const OutputStore = require("../../lib/store/output");
const History = require("../../lib/components/result-view/history");
const ScrollList = require("../../lib/components/result-view/list");
const OutputArea = require("../../lib/components/output-area");

// The output renderers moved off React, which also replaced the upstream
// children-as-configuration shape with a media-type table. Nothing had ever
// asserted what any of them produce, so a media type could stop rendering
// without a single spec noticing.

// A throwaway host, so renderDisplay runs through a real etch patch rather than
// being inspected as a virtual node.
class Probe {
  constructor(output) {
    this.output = output;
    etch.initialize(this);
  }
  render() {
    return etch.dom.div({ className: "probe" }, renderDisplay(this.output));
  }
  update() {
    return etch.update(this);
  }
}

const html = (output) => new Probe(output).element.innerHTML;

describe("output rendering", () => {
  it("classifies exactly the MIME types that have display renderers", () => {
    const {
      MEDIA_RENDERERS,
      SUPPORTED_MEDIA_TYPES,
    } = require("../../lib/components/result-view/display");
    assert.deepEqual([...SUPPORTED_MEDIA_TYPES].sort(), Object.keys(MEDIA_RENDERERS).sort());
  });

  it("renders a stream, keeping its ANSI colour", () => {
    const rendered = html({
      output_type: "stream",
      name: "stdout",
      text: "hello [31mred[0m",
    });

    assert.ok(rendered.includes('class="output-stream output-stdout"'));
    assert.ok(rendered.includes("hello"));
    // The escape becomes a coloured span, not literal escape characters.
    assert.ok(rendered.includes("<span"));
    assert.ok(!rendered.includes("[31m"));
  });

  it("renders an error as its traceback", () => {
    const rendered = html({
      output_type: "error",
      ename: "ValueError",
      evalue: "bad",
      traceback: ["Traceback", "ValueError: bad"],
    });

    assert.ok(rendered.includes("output-error"));
    assert.ok(rendered.includes("ValueError: bad"));
  });

  it("names the error when there is no traceback to repeat it", () => {
    const rendered = html({
      output_type: "error",
      ename: "ValueError",
      evalue: "bad",
      traceback: [],
    });

    assert.ok(rendered.includes("error-name"));
    assert.ok(rendered.includes("ValueError"));
  });

  it("renders each rich media type", () => {
    const bundles = {
      "text/plain": ["42", "output-text"],
      "text/html": ["<b>bold</b>", "output-html"],
      "text/markdown": ["# Head", "output-markdown"],
      "image/svg+xml": ["<svg xmlns='http://www.w3.org/2000/svg'></svg>", "output-svg"],
    };

    for (const [mediaType, [data, expectedClass]] of Object.entries(bundles)) {
      const rendered = html({
        output_type: "display_data",
        data: { [mediaType]: data },
        metadata: {},
      });
      assert.ok(rendered.includes(expectedClass));
    }
  });

  it("renders an image with the size its metadata asks for", () => {
    const rendered = html({
      output_type: "display_data",
      data: { "image/png": "AAAA" },
      metadata: { "image/png": { width: 10, height: "2em" } },
    });

    assert.ok(rendered.includes("data:image/png;base64,AAAA"));
    assert.ok(rendered.includes("width: 10px"));
    assert.ok(rendered.includes("height: 2em"));
  });

  it("renders WebP with the size its metadata asks for", () => {
    const rendered = html({
      output_type: "display_data",
      data: { "image/webp": "AAAA" },
      metadata: { "image/webp": { width: 12, height: "3em" } },
    });

    assert.ok(rendered.includes("data:image/webp;base64,AAAA"));
    assert.ok(rendered.includes("width: 12px"));
    assert.ok(rendered.includes("height: 3em"));
  });

  it("renders SVG as an inert encoded image", () => {
    const probe = new Probe({
      output_type: "display_data",
      data: {
        "image/svg+xml":
          '<svg xmlns="http://www.w3.org/2000/svg" onload="globalThis.svgRan=true"><script>globalThis.svgRan=true</script><rect width="1" height="1"/></svg>',
      },
      metadata: {},
    });
    const image = probe.element.querySelector("img.output-svg");

    assert.ok(image);
    assert.match(image.getAttribute("src"), /^data:image\/svg\+xml;base64,/);
    assert.ok(!probe.element.querySelector("svg"));
    assert.ok(!probe.element.querySelector("script"));
  });

  it("prefers the richest representation a bundle offers", () => {
    const rendered = html({
      output_type: "execute_result",
      data: { "text/plain": "<Figure>", "text/html": "<b>rich</b>" },
      metadata: {},
    });

    assert.ok(rendered.includes("output-html"));
    assert.ok(!rendered.includes("&lt;Figure&gt;"));
  });

  it("renders nothing for an output type it does not handle", () => {
    assert.equal(renderOutput({ output_type: "clear_output" }, {}), null);
    assert.equal(renderOutput(null, {}), null);
  });

  it("reports whether a bundle is plain text only", () => {
    assert.equal(isTextOutputOnly({ "text/plain": "42" }), true);
    assert.equal(isTextOutputOnly({ "text/plain": "x", "text/html": "<b/>" }), false);
    // An unsupported type does not make a plain bundle rich.
    assert.equal(isTextOutputOnly({ "text/plain": "x", "application/octet-stream": "?" }), true);
  });

  // A tree that embeds this component records its root element; the component
  // re-renders on its own schedule (another package's copy of etch can drive
  // it), so a root swap would leave that tree holding a removed node and its
  // next structural patch would die in insertBefore.
  it("keeps its root element when content switches between html and vega", async (t) => {
    t.mock.method(VegaEmbed.prototype, "callEmbedder", () => {});
    const vegaHtml =
      '<div id="vis"></div><script>vegaEmbed("#vis", ' +
      '{"$schema": "https://vega.github.io/schema/vega-lite/v5.json", "mark": "bar"});</script>';

    const component = new HTML({ data: "<b>plain</b>" });
    const root = component.element;
    assert.equal(root.className, "output-html");
    assert.ok(root.innerHTML.includes("plain"));

    await component.update({ data: vegaHtml });
    assert.ok(component.vegaSpec);
    assert.equal(component.element, root);
    assert.ok(!root.innerHTML.includes("plain"));

    await component.update({ data: "<i>back</i>" });
    assert.equal(component.element, root);
    assert.ok(root.innerHTML.includes("back"));
    component.destroy();
  });

  it("sanitizes HTML without discarding semantic output", () => {
    const probe = new Probe({
      output_type: "display_data",
      data: {
        "text/html":
          "<style>body{display:none}</style><script>bad()</script>" +
          '<iframe src="javascript:bad()"></iframe><form><input></form>' +
          '<table class="dataframe"><tr><td onclick="bad()">42</td></tr></table>' +
          '<img src="data:image/png;base64,AAAA" onerror="bad()">' +
          '<a href="javascript:bad()">bad</a>' +
          '<a href="https://example.com" target="_blank">good</a>',
      },
      metadata: {},
    });
    const root = probe.element;
    const links = root.querySelectorAll("a");

    assert.ok(!root.querySelector("script"));
    assert.ok(!root.querySelector("style"));
    assert.ok(!root.querySelector("iframe"));
    assert.ok(!root.querySelector("form"));
    assert.equal(root.querySelector("table.dataframe").textContent, "42");
    assert.equal(root.querySelector("td").hasAttribute("onclick"), false);
    assert.equal(root.querySelector("img").hasAttribute("onerror"), false);
    assert.ok(root.querySelector("img").getAttribute("src").includes("data:image/png;base64"));
    assert.equal(links[0].hasAttribute("href"), false);
    assert.equal(links[1].getAttribute("href"), "https://example.com");
    assert.equal(links[1].getAttribute("rel"), "noopener noreferrer");
  });

  it("preserves standard IPython HTTPS frames", () => {
    const probe = new Probe({
      output_type: "display_data",
      data: {
        "text/html": `
          <iframe
            width="900"
            height="490"
            src="https://nteract.io/"
            frameborder="0"
            allowfullscreen
          ></iframe>
          <iframe class="relative-frame" src="./local.html"></iframe>
        `,
      },
      metadata: {},
    });
    const iframe = probe.element.querySelector("iframe");

    assert.ok(iframe);
    assert.equal(iframe.getAttribute("src"), "https://nteract.io/");
    assert.equal(iframe.getAttribute("width"), "900");
    assert.equal(iframe.getAttribute("height"), "490");
    assert.equal(iframe.getAttribute("frameborder"), "0");
    assert.equal(iframe.hasAttribute("allowfullscreen"), true);
    assert.equal(iframe.getAttribute("sandbox"), "allow-scripts allow-same-origin");
    assert.equal(iframe.getAttribute("referrerpolicy"), "no-referrer");
    assert.ok(!probe.element.querySelector("iframe.relative-frame"));
  });

  it("preserves standard IPython audio and video", () => {
    const probe = new Probe({
      output_type: "display_data",
      data: {
        "text/html": `
          <audio controls="controls">
            <source src="https://example.com/audio.mp3" type="audio/mpeg" />
          </audio>
          <audio class="embedded-audio" src="data:audio/wav;base64,AAAA" controls></audio>
          <video src="https://example.com/video.mp4" controls width="640" height="360"></video>
          <video class="embedded-video" src="data:video/mp4;base64,AAAA" controls></video>
        `,
      },
      metadata: {},
    });
    const audio = probe.element.querySelector("audio");
    const source = audio.querySelector("source");
    const video = probe.element.querySelector("video");

    assert.equal(audio.hasAttribute("controls"), true);
    assert.equal(source.getAttribute("src"), "https://example.com/audio.mp3");
    assert.equal(source.getAttribute("type"), "audio/mpeg");
    assert.equal(video.getAttribute("src"), "https://example.com/video.mp4");
    assert.equal(video.hasAttribute("controls"), true);
    assert.equal(video.getAttribute("width"), "640");
    assert.equal(video.getAttribute("height"), "360");
    assert.ok(
      probe.element
        .querySelector("audio.embedded-audio")
        .getAttribute("src")
        .includes("data:audio/wav;base64,AAAA"),
    );
    assert.ok(
      probe.element
        .querySelector("video.embedded-video")
        .getAttribute("src")
        .includes("data:video/mp4;base64,AAAA"),
    );
  });

  it("normalizes absolute image paths without allowing file links", () => {
    const absolutePath = path.join(path.parse(process.cwd()).root, "Data", "plot #1.png");
    const fileUrl = pathToFileURL(absolutePath).href;
    const probe = new Probe({
      output_type: "display_data",
      data: {
        "text/html":
          `<img class="native-path" src="${absolutePath}" srcset="${fileUrl} 2x" width="800">` +
          `<img class="file-url" src="${fileUrl}" width="400">` +
          `<a class="file-link" href="${fileUrl}">local file</a>`,
      },
      metadata: {},
    });
    const root = probe.element;

    const media = lumine.application.getMediaURL(absolutePath);
    assert.equal(root.querySelector("img.native-path").getAttribute("src"), media);
    assert.equal(root.querySelector("img.native-path").hasAttribute("srcset"), false);
    assert.equal(root.querySelector("img.file-url").getAttribute("src"), media);
    assert.equal(root.querySelector("a.file-link").hasAttribute("href"), false);
  });

  it("loads an absolute local image after sanitization", { timeout: 5000 }, async () => {
    const imagePath = path.join(__dirname, "../..", "assets", "logo.svg");
    const probe = new Probe({
      output_type: "display_data",
      data: { "text/html": `<img src="${imagePath}" width="800">` },
      metadata: {},
    });
    globalThis.attachToDOM(probe.element);
    const image = probe.element.querySelector("img");

    await new Promise((resolve, reject) => {
      if (image.complete) {
        return image.naturalWidth > 0 ? resolve() : reject(new Error("Local image did not load"));
      }
      image.addEventListener("load", resolve, { once: true });
      image.addEventListener("error", () => reject(new Error("Local image did not load")), {
        once: true,
      });
    });

    assert.ok(image.naturalWidth > 0);
    probe.element.remove();
  });
});

describe("modern rich media formats", () => {
  it("renders the MIME spelling emitted by Altair 6 instead of its text fallback", (t) => {
    t.mock.method(VegaEmbed.prototype, "callEmbedder", () => {});
    const rendered = html({
      output_type: "display_data",
      data: {
        "application/vnd.vegalite.v6.json": {
          $schema: "https://vega.github.io/schema/vega-lite/v6.json",
          data: { values: [{ x: 1, y: 2 }] },
          mark: "point",
          encoding: {
            x: { field: "x", type: "quantitative" },
            y: { field: "y", type: "quantitative" },
          },
        },
        "text/plain": "<VegaLite 6 object> renderer has not been properly enabled",
      },
      metadata: {},
    });

    assert.ok(rendered.includes("output-vega"));
    assert.ok(!rendered.includes("renderer has not been properly enabled"));
  });

  it("prefers Vega 6 to Vega 5", () => {
    const vnode = renderOutput(
      {
        output_type: "display_data",
        data: {
          "application/vnd.vega.v5+json": {},
          "application/vnd.vega.v6+json": {},
        },
        metadata: {},
      },
      {
        "application/vnd.vega.v5+json": () => etch.dom.div({ className: "vega-5" }),
        "application/vnd.vega.v6+json": () => etch.dom.div({ className: "vega-6" }),
      },
    );

    assert.equal(vnode.props.className, "vega-6");
  });

  it("recognizes only current Vega and Vega-Lite schemas", () => {
    assert.equal(
      detectMediaType({ $schema: "https://vega.github.io/schema/vega/v6.json" }),
      "application/vnd.vega.v6+json",
    );
    assert.equal(
      detectMediaType({ $schema: "https://vega.github.io/schema/vega-lite/v5.json" }),
      "application/vnd.vegalite.v5+json",
    );
    assert.equal(
      detectMediaType({ $schema: "https://vega.github.io/schema/vega-lite/v4.json" }),
      null,
    );
  });

  it("falls back from removed Vega media types to plain text", () => {
    const rendered = html({
      output_type: "display_data",
      data: {
        "application/vnd.vegalite.v4+json": { mark: "bar" },
        "text/plain": "old chart",
      },
      metadata: {},
    });

    assert.ok(rendered.includes("output-text"));
    assert.ok(rendered.includes("old chart"));
    assert.ok(!rendered.includes("output-vega"));
  });

  it("extracts literal Plotly JSON from newPlot and react", () => {
    const newPlot = extractPlotlyFigure(
      '<script>Plotly.newPlot("chart", [{"x":[1,2],"name":"a,b"}], {"title":{"text":"A \\"quote\\""}}, {"responsive":true});</script>',
    );
    const react = extractPlotlyFigure(
      '<script>Plotly.react(document.getElementById("chart"), [{"y":[3,4]}], {"showlegend":false});</script>',
    );

    assert.deepEqual(newPlot, {
      data: [{ x: [1, 2], name: "a,b" }],
      layout: { title: { text: 'A "quote"' } },
    });
    assert.deepEqual(react, { data: [{ y: [3, 4] }], layout: { showlegend: false } });

    const vnode = plotlyHtmlRenderer(
      '<script>Plotly.newPlot("chart", [{"x":[1]}], {"title":"safe"});</script>',
    );
    assert.equal(vnode.tag, PlotlyTransform);
    assert.deepEqual(vnode.props.data, { data: [{ x: [1] }], layout: { title: "safe" } });
  });

  it("declines executable Plotly HTML and uses plain text", () => {
    assert.equal(
      extractPlotlyFigure('<script>Plotly.newPlot("chart", getData(), layout);</script>'),
      null,
    );
    const rendered = html({
      output_type: "display_data",
      data: {
        "text/vnd.plotly.v1+html": '<script>Plotly.newPlot("chart", getData(), layout);</script>',
        "text/plain": "Plotly figure",
      },
      metadata: {},
    });

    assert.ok(rendered.includes("output-text"));
    assert.ok(rendered.includes("Plotly figure"));
  });
});

describe("vega lifecycle", () => {
  afterEach(() => vegaRuntime.reset());

  it("routes Vega and Vega-Lite 5 and 6 through the current embedder", async (t) => {
    const embedder = t.mock.fn(globalThis.mockResult.value(Promise.resolve({ finalize() {} })));
    t.mock.method(vegaRuntime, "load", globalThis.mockResult.value(Promise.resolve(embedder)));
    const formats = {
      "application/vnd.vega.v5.json": "vega",
      "application/vnd.vega.v5+json": "vega",
      "application/vnd.vega.v6.json": "vega",
      "application/vnd.vega.v6+json": "vega",
      "application/vnd.vegalite.v5.json": "vega-lite",
      "application/vnd.vegalite.v5+json": "vega-lite",
      "application/vnd.vegalite.v6.json": "vega-lite",
      "application/vnd.vegalite.v6+json": "vega-lite",
    };

    for (const [mediaType, mode] of Object.entries(formats)) {
      const anchor = document.createElement("div");
      const spec = { mark: "point" };
      await embedVega(anchor, mediaType, spec);
      globalThis.assertCalledWith(embedder, anchor, spec, { actions: false, ast: true, mode });
    }
  });

  it(
    "loads the official runtime and renders Vega-Lite 6 in the window",
    { timeout: 15000 },
    async () => {
      const anchor = document.createElement("div");
      globalThis.attachToDOM(anchor);
      const result = await embedVega(anchor, "application/vnd.vegalite.v6+json", {
        $schema: "https://vega.github.io/schema/vega-lite/v6.json",
        data: { values: [{ category: "A", value: 1 }] },
        mark: "bar",
        encoding: {
          x: { field: "category", type: "nominal" },
          y: { field: "value", type: "quantitative" },
        },
      });

      assert.ok(anchor.querySelector("canvas, svg"));
      result.finalize();
      anchor.remove();
    },
  );

  it("retries the runtime import after a failure", async () => {
    const failure = new Error("load failed");
    let seen = null;
    try {
      await loadVegaEmbed(() => Promise.reject(failure));
    } catch (error) {
      seen = error;
    }
    assert.equal(seen, failure);

    const embedder = () => {};
    const loaded = await loadVegaEmbed(() => Promise.resolve({ default: embedder }));
    assert.equal(loaded, embedder);
  });

  it("shares the actual imported embed function with its CommonJS vendor export", async () => {
    const first = loadVegaEmbed();
    assert.equal(loadVegaEmbed(), first);
    const embedder = await first;
    const vendor = require("../../lib/vendor/vega-embed");
    assert.equal(embedder, vendor.default || vendor);
  });

  it("does not create a Vega view after destruction while its runtime is loading", async (t) => {
    let finishImport;
    const pending = new Promise((resolve) => {
      finishImport = resolve;
    });
    const embedder = t.mock.fn();
    t.mock.method(vegaRuntime, "load", () => pending);
    const component = new VegaEmbed({
      mediaType: "application/vnd.vegalite.v6+json",
      spec: { mark: "bar" },
    });
    component.destroy();
    finishImport(embedder);
    await pending;
    await Promise.resolve();
    assert.equal(embedder.mock.callCount(), 0);
    assert.equal(component.embedResult, null);
  });

  it("finalizes a superseded asynchronous result and the current result", async (t) => {
    let resolveFirst;
    const firstPromise = new Promise((resolve) => (resolveFirst = resolve));
    const firstResult = { finalize: t.mock.fn() };
    const secondResult = { finalize: t.mock.fn() };
    let callCount = 0;
    const embedder = t.mock.fn(() => {
      callCount++;
      return callCount === 1 ? firstPromise : Promise.resolve(secondResult);
    });
    t.mock.method(vegaRuntime, "load", globalThis.mockResult.value(Promise.resolve(embedder)));

    const component = new VegaEmbed({
      mediaType: "application/vnd.vegalite.v6+json",
      spec: { mark: "bar" },
    });
    await globalThis.waitForFrames(() => callCount === 1, {
      description: "first Vega request",
    });
    await component.update({
      mediaType: "application/vnd.vegalite.v6+json",
      spec: { mark: "line" },
    });
    resolveFirst(firstResult);
    await globalThis.waitForFrames(() => firstResult.finalize.mock.callCount() > 0, {
      description: "retiring the superseded Vega chart",
    });
    assert.equal(firstResult.finalize.mock.callCount(), 1);
    assert.equal(component.embedResult, secondResult);
    component.destroy();
    assert.equal(secondResult.finalize.mock.callCount(), 1);
  });

  it("keeps the previous chart visible until the latest specification is ready", async (t) => {
    const first = { finalize: t.mock.fn() };
    const last = { finalize: t.mock.fn() };
    const finish = Promise.withResolvers();
    const drawn = [];
    const embedder = (anchor, spec) => {
      drawn.push(spec.mark);
      anchor.textContent = spec.mark;
      if (spec.mark === "bar") return first;
      return finish.promise;
    };
    t.mock.method(vegaRuntime, "load", () => Promise.resolve(embedder));
    const mediaType = "application/vnd.vegalite.v6+json";
    const component = new VegaEmbed({ mediaType, spec: { mark: "bar" } });
    t.after(() => component.destroy());
    const host = component.element;
    host.style.width = "320px";
    globalThis.attachToDOM(host);
    await globalThis.waitForFrames(() => component.embedResult === first, {
      description: "initial Vega chart",
    });
    const bar = host.firstElementChild;
    const height = host.offsetHeight;
    assert.ok(height > 0);

    const skipped = component.update({ mediaType, spec: { mark: "point" } });
    const latest = component.update({ mediaType, spec: { mark: "line" } });
    await globalThis.waitForFrames(() => drawn.length > 1, {
      description: "replacement Vega chart",
    });
    const line = component.refs.anchor;
    assert.deepEqual(drawn, ["bar", "line"]);
    assert.ok(bar === host.firstElementChild, "The old chart must remain mounted");
    assert.equal(getComputedStyle(bar).visibility, "visible");
    assert.equal(first.finalize.mock.callCount(), 0);
    assert.equal(host.offsetHeight, height);
    assert.equal(line.clientWidth, 320);
    assert.equal(line.inert, true);
    assert.equal(getComputedStyle(line).visibility, "hidden");

    finish.resolve(last);
    await Promise.all([skipped, latest]);
    assert.equal(first.finalize.mock.callCount(), 1);
    assert.equal(last.finalize.mock.callCount(), 0);
    assert.ok(line === host.firstElementChild, "The prepared chart must be revealed in place");
    assert.equal(host.childElementCount, 1);
    assert.equal(line.inert, false);
    assert.equal(getComputedStyle(line).visibility, "visible");
  });

  it("shows a load error with the bundle's plain-text fallback", async (t) => {
    t.mock.method(
      vegaRuntime,
      "load",
      globalThis.mockResult.value(Promise.reject(new Error("cannot load Vega"))),
    );
    const component = new VegaEmbed({
      mediaType: "application/vnd.vegalite.v6+json",
      spec: { mark: "bar" },
      fallback: "chart fallback",
    });
    await globalThis.waitForFrames(() => component.element.querySelector(".output-vega-error"), {
      description: "Vega error fallback",
    });
    assert.ok(component.element.textContent.includes("cannot load Vega"));
    assert.ok(component.element.textContent.includes("chart fallback"));
    component.destroy();
  });
});

describe("output history", () => {
  let component;

  afterEach(() => {
    component?.destroy();
    component = null;
  });

  it("scrubs back through the values a watch has produced", () => {
    const store = new OutputStore(25);
    store.appendOutput({ output_type: "stream", name: "stdout", text: "one" });
    store.startNewRun();
    store.appendOutput({ output_type: "stream", name: "stdout", text: "two" });

    component = new History({ store });
    etch.updateSync(component);
    assert.ok(component.element.textContent.includes("two"));

    store.decrementIndex();
    etch.updateSync(component);
    assert.ok(component.element.textContent.includes("one"));
  });

  it("redraws when its store gains an output", () => {
    const store = new OutputStore(25);
    component = new History({ store });
    etch.updateSync(component);

    store.appendOutput({ output_type: "stream", name: "stdout", text: "later" });
    etch.updateSync(component);

    assert.ok(component.element.textContent.includes("later"));
  });

  it("transfers rendering and subscriptions to the next kernel's store", (t) => {
    const previous = new OutputStore();
    previous.appendOutput({ output_type: "stream", name: "stdout", text: "previous kernel" });
    const next = new OutputStore();
    next.appendOutput({ output_type: "stream", name: "stdout", text: "next kernel" });
    component = new History({ store: previous });
    component.update({ store: next });
    etch.updateSync(component);

    assert.ok(component.element.textContent.includes("next kernel"));
    assert.ok(!component.element.textContent.includes("previous kernel"));
    const updates = t.mock.method(etch, "update");
    previous.appendOutput({ output_type: "stream", name: "stdout", text: "stale output" });
    assert.equal(updates.mock.callCount(), 0);

    next.appendOutput({ output_type: "stream", name: "stdout", text: " fresh output" });
    globalThis.assertCalledWith(updates, component);
    etch.updateSync(component);
    assert.ok(component.element.textContent.includes("fresh output"));
  });
});

describe("output scroll list", () => {
  it("preserves the scroll position when autoscroll is disabled", (t) => {
    const getConfig = lumine.config.get.bind(lumine.config);
    t.mock.method(lumine.config, "get", (keyPath, ...args) =>
      keyPath === "jupyter-repl.autoScroll" ? false : getConfig(keyPath, ...args),
    );
    const list = new ScrollList({ outputs: [] });
    try {
      Object.defineProperties(list.element, {
        scrollHeight: { configurable: true, value: 1000 },
        clientHeight: { configurable: true, value: 200 },
        scrollTop: { configurable: true, value: 100, writable: true },
      });
      list.scrollToBottom();

      assert.equal(list.element.scrollTop, 100);
    } finally {
      list.destroy();
    }
  });

  it("renders one item per output", () => {
    const list = new ScrollList({
      outputs: [
        { _id: 1, output_type: "stream", name: "stdout", text: "a" },
        { _id: 2, output_type: "stream", name: "stdout", text: "b" },
      ],
    });
    etch.updateSync(list);

    assert.equal(list.element.querySelectorAll(".scroll-list-item").length, 2);
    list.destroy();
  });

  it("mounts a bounded latest page and keeps older output reachable", () => {
    const outputs = Array.from({ length: 80 }, (_, _id) => ({
      _id,
      output_type: "stream",
      name: "stdout",
      text: `output ${_id}`,
    }));
    const list = new ScrollList({ outputs });
    try {
      const rows = () => Array.from(list.element.querySelectorAll(".scroll-list-item"));
      assert.ok(rows().length < outputs.length);
      assert.equal(rows().at(-1).textContent, "output 79");

      list.showOlder();
      etch.updateSync(list);
      const previousPage = rows().map((node) => node.textContent);
      assert.equal(previousPage.at(-1), "output 55");
      outputs.push({ ...outputs.at(-1), _id: 80, text: "output 80" });
      list.update({ outputs });
      etch.updateSync(list);
      assert.deepEqual(
        rows().map((node) => node.textContent),
        previousPage,
      );

      list.showLatest();
      etch.updateSync(list);
      assert.equal(rows().at(-1).textContent, "output 80");
    } finally {
      list.destroy();
    }
  });

  it("keeps a mounted widget row attached while showing another page", () => {
    const outputs = Array.from({ length: 80 }, (_, _id) => ({
      _id,
      output_type: "stream",
      name: "stdout",
      text: `output ${_id}`,
    }));
    outputs[79] = {
      _id: 79,
      output_type: "display_data",
      data: {
        "application/vnd.jupyter.widget-view+json": { model_id: "widget" },
        "text/plain": "Widget fallback",
      },
    };
    const list = new ScrollList({ outputs });
    try {
      const widgetRow = Array.from(list.element.querySelectorAll(".scroll-list-item")).at(-1);
      list.showOlder();
      etch.updateSync(list);
      assert.equal(list.element.contains(widgetRow), true);
      assert.equal(widgetRow.hidden, true);

      list.showLatest();
      etch.updateSync(list);
      assert.equal(list.element.contains(widgetRow), true);
      assert.equal(widgetRow.hidden, false);

      list.showOlder();
      etch.updateSync(list);
      outputs[79].data = { "text/plain": "static replacement" };
      etch.updateSync(list);
      assert.equal(list.element.contains(widgetRow), false);
      list.showLatest();
      etch.updateSync(list);
      assert.ok(list.element.textContent.includes("static replacement"));
    } finally {
      list.destroy();
    }
  });
});

describe("copying dock output", () => {
  it("copies display_data and execute_result plain-text lines with the same formatting", (t) => {
    const clipboard = t.mock.method(lumine.clipboard, "write", () => {});
    t.mock.method(lumine.notifications, "addSuccess", () => {});
    const outputStore = new OutputStore();
    const component = new OutputArea({
      store: {
        kernel: { outputStore },
        onDidChangeCurrentKernel: () => ({ dispose() {} }),
      },
    });
    try {
      for (const output_type of ["display_data", "execute_result"]) {
        outputStore.appendOutput({
          output_type,
          data: { "text/plain": ["first\n", "\u001b[31msecond\u001b[0m"] },
        });
        component.handleClick();
        assert.deepEqual(clipboard.mock.calls.at(-1).arguments, ["first\nsecond"]);
      }
    } finally {
      component.destroy();
    }
  });

  it("joins notebook stream line arrays without inserting commas", () => {
    const text = OutputArea.prototype.getOutputText({
      output_type: "stream",
      name: "stdout",
      text: ["first\n", "second\n"],
    });

    assert.equal(text, "first\nsecond\n");
  });
});

describe("declining a media type", () => {
  // A renderer that returns nothing has declined, and the next representation
  // is tried instead. That is what lets a media type sit high in the priority
  // list without having to render every bundle carrying it — the live form of
  // a value is always preferable, but only when it can actually be produced.
  const renderers = {
    "text/html": (data) => (data ? etch.dom.div({ className: "from-html" }, data) : null),
    "text/plain": (data) => etch.dom.div({ className: "from-plain" }, data),
  };

  it("takes the higher-priority type when it renders", () => {
    const vnode = renderOutput(
      { output_type: "display_data", data: { "text/html": "<b>x</b>", "text/plain": "x" } },
      renderers,
    );

    assert.equal(vnode.props.className, "from-html");
  });

  it("falls through to the next type when the higher one declines", () => {
    const vnode = renderOutput(
      { output_type: "display_data", data: { "text/html": "", "text/plain": "x" } },
      renderers,
    );

    assert.equal(vnode.props.className, "from-plain");
  });

  it("renders nothing when every type declines", () => {
    const vnode = renderOutput(
      { output_type: "display_data", data: { "text/html": "" } },
      { "text/html": renderers["text/html"] },
    );

    assert.equal(vnode, null);
  });

  it("offers a type outside the priority list only once", () => {
    // The second pass exists for a supported type the priority list does not
    // name; it must not re-offer one the first pass already declined.
    let calls = 0;
    const counting = {
      "text/html": () => {
        calls++;
        return null;
      },
    };

    renderOutput({ output_type: "display_data", data: { "text/html": "x" } }, counting);

    assert.equal(calls, 1);
  });

  it("hands a renderer the whole bundle alongside its own representation", () => {
    // A renderer that can only partly represent its media type falls back to
    // what the kernel sent with it rather than showing a bare error.
    let seen = null;
    renderOutput(
      { output_type: "display_data", data: { "text/plain": "x", "text/html": "<b>x</b>" } },
      {
        "text/html": (data, metadata, bundle) => {
          seen = bundle;
          return etch.dom.div({}, data);
        },
      },
    );

    assert.deepEqual(seen, { "text/plain": "x", "text/html": "<b>x</b>" });
  });
});

describe("teardown", () => {
  // etch defers an ordinary destroy to the next animation frame, and by then
  // the caller has already torn down what owned the component. If that frame
  // never arrives — package deactivation, window close — nothing is cleaned up
  // at all, and a renderer holding a live view keeps receiving updates into DOM
  // nobody can see. The package's own roots therefore destroy synchronously.
  it("disposes a child renderer without waiting for a frame", (t) => {
    const destroyed = t.mock.method(HTML.prototype, "destroy");
    const list = new ScrollList({
      outputs: [{ _id: 1, output_type: "display_data", data: { "text/html": "<b>x</b>" } }],
    });
    etch.updateSync(list);

    list.destroy();

    assert.ok(destroyed.mock.callCount() > 0);
  });
});
