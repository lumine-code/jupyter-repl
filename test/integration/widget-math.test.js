const { beforeEach, afterEach, describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { createRequire } = require("node:module");
const path = require("node:path");
const requireCurrent = createRequire(path.join(__dirname, "../..", "package.json"));

describe("math in bundled ipywidgets", () => {
  let manager, host, attachWidget, typeset, nextId;

  beforeEach((t) => {
    const { LumineWidgetManager } = requireCurrent("./lib/widgets/widget-manager");
    ({ attachWidget } = requireCurrent("./lib/components/result-view/widget"));
    manager = new LumineWidgetManager({ hostId: "widget-math-spec" });
    typeset = t.mock.method(manager._rendermime.latexTypesetter, "typeset");
    host = document.createElement("div");
    host.className = "jupyter-repl";
    globalThis.attachToDOM(host);
    nextId = 0;
  });

  afterEach(async () => {
    await manager.disconnect();
    requireCurrent("./lib/widgets/widget-registry").releaseHost(manager.hostId);
    host.remove();
  });

  async function mount(name, state, moduleName = "@jupyter-widgets/controls") {
    const model = await manager.new_model(
      {
        model_id: "control-" + ++nextId,
        model_name: name + "Model",
        model_module: moduleName,
        model_module_version: "2.0.0",
      },
      { ...state, _view_name: name + "View" },
    );
    const view = await manager.create_view(model);
    attachWidget(view, host);
    await view.displayed;
    return view;
  }

  // The upstream hook schedules a microtask and ignores the returned promise.
  async function settle() {
    await Promise.resolve();
    await Promise.all(typeset.mock.calls.map((call) => call.result));
  }

  it("typesets a live Label and keeps the formula on unrelated trait changes", async (t) => {
    const render = t.mock.method(lumine.tools.math, "renderLatexRuns");
    const before = window.MathJax;
    const view = await mount("Label", { value: "Cost $5 for $n$ items" });
    await settle();
    const formula = view.el.querySelector(".lumine-math");
    assert.equal(formula.dataset.tex, "n");
    assert.ok(formula.querySelector("svg"));
    assert.ok(view.el.textContent.includes("Cost $5 for "));
    assert.equal(window.MathJax, before);
    view.model.set({ tooltip: "Help", tabbable: true, _dom_classes: ["new-style"] });
    await settle();
    assert.equal(view.label.title, "Help");
    assert.equal(view.el.tabIndex, 0);
    assert.ok(view.el.classList.contains("new-style"));
    assert.equal(view.el.querySelector(".lumine-math"), formula);
    assert.equal(render.mock.callCount(), 1);
    view.model.set("value", "value \\(x^2\\)");
    await settle();
    assert.equal(view.el.querySelector(".lumine-math").dataset.tex, "x^2");
    assert.equal(render.mock.callCount(), 2);
  });

  it("keeps ordinary labels, prices and oversized values off the worker", async (t) => {
    const render = t.mock.method(lumine.tools.math, "renderLatexRuns");
    const view = await mount("Label", { value: "No equations" });
    await settle();
    for (const value of [
      "From $5 to $10",
      "Price $20",
      "x".repeat(16384) + "$x$",
      "$x$ ".repeat(129),
    ]) {
      view.model.set("value", value);
      await settle();
      assert.equal(view.el.textContent, value);
    }
    assert.equal(render.mock.callCount(), 0);
  });

  it("uses only text nodes in sanitized HTMLMath and leaves code and attributes intact", async (t) => {
    const render = t.mock.method(lumine.tools.math, "renderLatexRuns");
    const view = await mount("HTMLMath", {
      value:
        '<strong onclick="bad()" title="$attr$">value $x$</strong>' +
        "<script>bad()</script><code>$source$</code><pre>$code$</pre>" +
        '<p>$$y^2$$</p><a href="javascript:bad()">link</a>',
    });
    const strong = view.content.querySelector("strong");
    assert.ok(strong);
    assert.equal(view.content.querySelector("script, [onclick], [href]"), null);
    await settle();
    assert.equal(strong, view.content.querySelector("strong"));
    assert.equal(strong.title, "$attr$");
    assert.equal(strong.querySelector(".lumine-math-inline").dataset.tex, "x");
    assert.ok(view.content.querySelector("p .lumine-math-display svg"));
    assert.equal(view.content.querySelector("code").textContent, "$source$");
    assert.equal(view.content.querySelector("pre").textContent, "$code$");
    assert.equal(render.mock.callCount(), 2);
    view.model.set("tooltip", "Help");
    await settle();
    assert.equal(view.label.title, "Help");
    assert.equal(strong, view.content.querySelector("strong"));
    assert.equal(render.mock.callCount(), 2);

    const layout = await manager.new_model(
      {
        model_id: "layout",
        model_name: "LayoutModel",
        model_module: "@jupyter-widgets/base",
        model_module_version: "2.0.0",
      },
      { width: "120px" },
    );
    view.model.set({ layout, description: "Label $z$" });
    await view.layoutPromise;
    await settle();
    assert.equal(view.el.style.width, "120px");
    assert.equal(view.label.querySelector(".lumine-math").dataset.tex, "z");
    assert.equal(strong, view.content.querySelector("strong"));
    assert.equal(render.mock.callCount(), 3);
  });

  it("isolates labels, slider descriptions and HTML checkbox descriptions", async () => {
    const slider = await mount("IntSlider", { description: "$\\newcommand{\\mywidget}{x}x$" });
    const checkbox = await mount("Checkbox", {
      description: "<em>$y$</em>",
      description_allow_html: true,
    });
    const label = await mount("Label", { value: "$\\mywidget$" });
    await settle();
    assert.ok(slider.label.querySelector(".lumine-math svg"));
    assert.ok(checkbox.descriptionSpan.querySelector("em .lumine-math svg"));
    assert.equal(checkbox.checkbox.type, "checkbox");
    assert.ok(label.el.querySelector(".lumine-math svg"));
    assert.notEqual(
      label.el.querySelector("svg").innerHTML,
      slider.label.querySelector("svg").innerHTML,
    );
    checkbox.model.set("description", "check $a$");
    await settle();
    assert.equal(checkbox.descriptionSpan.querySelector(".lumine-math").dataset.tex, "a");
  });

  it("coalesces repeated labels and ignores delayed replies after replacement", async (t) => {
    const first = Promise.withResolvers();
    const second = Promise.withResolvers();
    const render = t.mock.method(
      lumine.tools.math,
      "renderLatexRuns",
      globalThis.mockResult.sequence([first.promise, second.promise]),
    );
    const view = await mount("Label", { value: "$x$" });
    await Promise.resolve();
    view.model.set("value", "$y$");
    view.model.set("value", "$z$");
    await globalThis.flushMicrotasks(3);
    assert.equal(render.mock.callCount(), 2);
    assert.equal(render.mock.calls[0].arguments[1].signal.aborted, true);
    assert.equal(render.mock.calls[1].arguments[0], "$z$");
    second.resolve([{ kind: "math", tex: "z", svg: "<svg></svg>" }]);
    await typeset.mock.calls.at(-1).result;
    first.resolve([{ kind: "math", tex: "x", svg: "<svg></svg>" }]);
    await settle();
    assert.equal(view.el.querySelector(".lumine-math").dataset.tex, "z");
  });

  it("does not replace a text node that changed while conversion was pending", async (t) => {
    const { promise, resolve } = Promise.withResolvers();
    const render = t.mock.method(
      lumine.tools.math,
      "renderLatexRuns",
      globalThis.mockResult.value(promise),
    );
    const view = await mount("HTMLMath", { value: "<b>$x$</b>" });
    await Promise.resolve();
    assert.equal(render.mock.callCount(), 1);
    const strong = view.content.querySelector("b");
    strong.firstChild.data = "replacement";
    resolve([{ kind: "math", tex: "x", svg: "<svg></svg>" }]);
    await settle();
    assert.equal(strong.textContent, "replacement");
    assert.equal(strong.querySelector("svg"), null);
  });

  for (const action of ["hide", "remove", "reset", "disconnect"]) {
    it(`retires a pending description on ${action}`, async (t) => {
      const { promise, resolve } = Promise.withResolvers();
      const render = t.mock.method(
        lumine.tools.math,
        "renderLatexRuns",
        globalThis.mockResult.value(promise),
      );
      const view = await mount("IntSlider", { description: "$x$" });
      await Promise.resolve();
      const { signal } = render.mock.calls[0].arguments[1];
      assert.equal(signal.aborted, false);
      if (action === "hide") view.model.set("description", "");
      if (action === "remove") view.remove();
      if (action === "reset") await manager.clear_state(true);
      if (action === "disconnect") await manager.disconnect();
      assert.equal(signal.aborted, true);
      resolve([{ kind: "math", tex: "x", svg: "<svg></svg>" }]);
      await settle();
      assert.equal(view.label.querySelector("svg"), null);
    });
  }

  it("leaves source text on failure and retries when the trait changes", async (t) => {
    const render = t.mock.method(lumine.tools.math, "renderLatexRuns", async () => {
      throw new Error("Offline");
    });
    const view = await mount("HTMLMath", { value: "<b>$x$</b>" });
    await settle();
    assert.equal(view.content.querySelector("b").textContent, "$x$");
    render.mock.restore();
    view.model.set("value", "<i>$y$</i>");
    await settle();
    assert.ok(view.content.querySelector("i svg"));
  });

  it("leaves the Output widget's MIME renderer in charge of its own equations", async (t) => {
    const render = t.mock.method(lumine.tools.markdown, "renderAsync");
    const view = await mount(
      "Output",
      {
        outputs: [{ output_type: "display_data", data: { "text/markdown": "$x$" } }],
      },
      "@jupyter-widgets/output",
    );
    await globalThis.conditionPromise(
      () => view.el.querySelector(".output-markdown svg"),
      "rendering nested Markdown",
    );
    assert.equal(render.mock.callCount(), 1);
    assert.equal(typeset.mock.callCount(), 0);
  });
});
