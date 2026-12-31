const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createRequire } = require("node:module");
const requireCurrent = createRequire(path.join(__dirname, "../..", "package.json"));

describe("math in Jupyter output views", () => {
  let etch, output, math, renderStatus, component, host, kernelHost, stylesheet, previousScheduler;

  beforeEach(() => {
    etch = requireCurrent("@lumine-code/etch");
    ({ outputService: output } = requireCurrent("./lib/output/output-service"));
    math = requireCurrent("./lib/output/math-session");
    ({ renderStatus } = requireCurrent("./lib/components/result-view/status"));
    // Applying a reply to the DOM needs no frame timer.
    previousScheduler = etch.getScheduler();
    etch.setScheduler({
      updateDocument: (callback) => callback(),
      readDocument: (callback) => callback(),
      getNextUpdatePromise: () => Promise.resolve(),
    });
    stylesheet = lumine.styles.addStyleSheet(
      fs.readFileSync(path.join(__dirname, "../..", "styles", "main.css"), "utf8"),
    );
    kernelHost = document.createElement("div");
    kernelHost.className = "jupyter-repl";
    kernelHost.appendChild(etch.render(renderStatus("running")));
    document.body.appendChild(kernelHost);
    host = document.createElement("div");
    host.className = "jupyter-repl";
    document.body.appendChild(host);
  });

  afterEach(async () => {
    await component?.destroy();
    component = null;
    math.disposeMathJax();
    host.remove();
    kernelHost.remove();
    stylesheet.dispose();
    etch.setScheduler(previousScheduler);
  });

  function display(type, source) {
    const node = output.renderDisplay({ output_type: "display_data", data: { [type]: source } });
    const root = etch.render(node);
    component = node.component;
    host.appendChild(root);
    return root;
  }

  it("leaves foreign spinners and autocomplete descriptions to their own stylesheets", () => {
    const spinner = document.createElement("div");
    spinner.className = "spinner";
    const bar = spinner.appendChild(document.createElement("div"));
    host.appendChild(spinner);
    assert.equal(getComputedStyle(bar).animationName, "none");
    assert.notEqual(getComputedStyle(bar).width, "2px");

    const list = document.createElement("autocomplete-suggestion-list");
    list.className = "select-list popover-list";
    const description = list.appendChild(document.createElement("div"));
    description.className = "suggestion-description";
    host.appendChild(list);
    assert.equal(getComputedStyle(description).maxWidth, "none");
  });

  it("stops the waiting animation in a retained editor and restores it on return", () => {
    const bar = kernelHost.querySelector(".spinner > div");
    const animation = getComputedStyle(bar).animationName;
    kernelHost.setAttribute("data-pane-layout-inactive", "");
    assert.equal(getComputedStyle(bar).animationName, "none");
    kernelHost.classList.add("lumine-dock-content-wrapper");
    kernelHost.inert = true;
    kernelHost.removeAttribute("data-pane-layout-inactive");
    assert.equal(getComputedStyle(bar).animationName, "none");
    kernelHost.inert = false;
    assert.equal(getComputedStyle(bar).animationName, animation);
  });

  for (const scope of ["jupyter-repl", "notebook-output"]) {
    it(`uses the kernel waiting animation in ${scope} until SVG is ready`, async (t) => {
      host.className = scope;
      const { promise, resolve } = Promise.withResolvers();
      t.mock.method(math, "renderLatexRuns", () => promise);
      const root = display("text/latex", "$x$");
      const waiting = root.querySelectorAll(":scope > div");
      const kernelWaiting = kernelHost.querySelectorAll(".spinner > div");
      assert.equal(root.textContent, "");
      assert.equal(root.classList.contains("spinner"), true);
      assert.equal(root.querySelector(".inline-container"), null);
      assert.equal(waiting.length, kernelWaiting.length);
      assert.ok(waiting.length > 0);
      for (let index = 0; index < waiting.length; index++) {
        const animation = getComputedStyle(waiting[index]);
        const kernelAnimation = getComputedStyle(kernelWaiting[index]);
        assert.equal(
          animation.animationName,
          matchMedia("(prefers-reduced-motion: reduce)").matches
            ? "none"
            : "jupyter-waiting-stretch",
        );
        assert.equal(animation.animationDuration, kernelAnimation.animationDuration);
        assert.equal(animation.animationDelay, kernelAnimation.animationDelay);
      }

      resolve([
        { kind: "math", display: false, svg: '<svg xmlns="http://www.w3.org/2000/svg" />' },
      ]);
      await component.ready;
      assert.equal(component.element, root);
      assert.notEqual(root.querySelector("svg"), null);
      assert.equal(root.classList.contains("spinner"), false);
      assert.equal(root.classList.contains("output-latex-loading"), false);
    });
  }

  it("spaces SVG line breaks with the embedded zero font outside REPL panes", async () => {
    host.className = "notebook-output";
    const root = display("text/latex", "$a + b = c + d$");
    await component.ready;
    assert.ok(root.querySelectorAll(".latex-inline svg").length > 1);
    const breaks = root.querySelectorAll("mjx-break[size]");
    assert.ok(breaks.length > 0);
    const fonts = await document.fonts.load("16px MJX-ZERO", " ");
    assert.ok(fonts.some((font) => font.status === "loaded"));
    for (const point of breaks) {
      const style = getComputedStyle(point);
      assert.match(style.fontFamily, /MJX-ZERO/);
      assert.equal(style.lineHeight, "0px");
      const expected = point.hasAttribute("prebreak")
        ? -0.999
        : [-0.999, -0.889, -0.833, -0.778, -0.722, -0.667][point.getAttribute("size")];
      const actual = parseFloat(style.letterSpacing) / parseFloat(style.fontSize);
      assert.ok(Math.abs(actual - expected) < 0.001, `${actual}em vs ${expected}em`);
    }
  });

  it("renders ordinary Markdown immediately without an async job", (t) => {
    const render = t.mock.method(lumine.tools.markdown, "renderAsync");
    const root = display("text/markdown", "# Heading");
    assert.equal(root.querySelector("h1").textContent, "Heading");
    assert.equal(render.mock.callCount(), 0);
  });

  it("renders sanitized Markdown with inline and display math through the service", async () => {
    const root = display("text/markdown", [
      "**Value** $x_1$ and `$y$`\n\n",
      "$$\nz^2\n$$\n\n",
      "<script>ignored</script>",
    ]);
    assert.equal(root.classList.contains("output-markdown-loading"), true);
    await component.ready;
    assert.equal(component.element, root);
    assert.equal(root.querySelector("strong").textContent, "Value");
    assert.equal(root.querySelector("code").textContent, "$y$");
    assert.equal(root.querySelector("script, [data-mjx-error]"), null);
    const inline = root.querySelector(".lumine-math-inline svg");
    assert.ok(inline);
    assert.notEqual(getComputedStyle(inline).display, "block");
    assert.ok(root.querySelector(".lumine-math-display svg"));
    assert.equal(root.classList.contains("spinner"), false);
  });

  it("isolates Markdown revisions from the persistent LaTeX session", async () => {
    const [expected] = await math.renderLatexRuns("$\\newcommand{\\myvalue}{x}x$");
    const root = display("text/markdown", "$\\newcommand{\\myvalue}{y}y$ and $\\myvalue$");
    await component.ready;
    const glyphs = () =>
      Array.from(root.querySelectorAll(".lumine-math"), (node) =>
        Array.from(node.querySelectorAll("[data-c]"), (glyph) => glyph.dataset.c),
      );
    const [defined, used] = glyphs();
    assert.ok(defined.length);
    assert.deepEqual(used, defined);
    await component.update(output.MEDIA_RENDERERS["text/markdown"]("$\\myvalue$").props);
    assert.notDeepEqual(glyphs()[0], defined);
    const [actual] = await math.renderLatexRuns("$\\myvalue$");
    const data = (run) => run.svg.match(/data-c="[^"]+"/g);
    assert.ok(data(expected));
    assert.deepEqual(data(actual), data(expected));
  });

  it("preserves equations when copying and opening mixed Markdown", async (t) => {
    const source = ["**Result** ", "$x^2$"];
    const root = display("text/markdown", source);
    await component.ready;
    assert.ok(root.querySelector("svg"));
    const outputs = [
      {
        output_type: "display_data",
        data: { "text/markdown": source, "text/plain": "<IPython.core.display.Markdown object>" },
      },
    ];
    const copy = t.mock.method(lumine.clipboard, "write", () => {});
    await output.copyToClipboard(root, outputs);
    globalThis.assertCalledWith(copy, source.join(""));
    const insertText = t.mock.fn();
    t.mock.method(lumine.workspace, "open", async () => ({ insertText }));
    await output.openInEditor(root, outputs);
    globalThis.assertCalledWith(insertText, source.join(""));
  });

  it("keeps the previous formula visible during replacement and ignores a retired result", async (t) => {
    const late = Promise.withResolvers();
    const latest = Promise.withResolvers();
    const runs = (text) => [{ kind: "text", text }];
    t.mock.method(math, "renderLatexRuns", async (source) =>
      source === "$x$" ? runs("first") : source === "$y$" ? late.promise : latest.promise,
    );
    const root = display("text/latex", "$x$");
    await component.ready;
    const first = root.firstElementChild;
    const update = (source) => component.update(output.MEDIA_RENDERERS["text/latex"](source).props);
    const previous = update("$y$");
    const current = update("$z$");
    assert.ok(root.firstElementChild === first, "Retain the first formula while rendering");
    assert.equal(root.textContent, "first");
    assert.equal(root.classList.contains("spinner"), false);
    latest.resolve(runs("last"));
    await current;
    late.resolve(runs("stale"));
    await previous;
    assert.equal(root.textContent, "last");
  });

  it("aborts superseded requests and ignores out-of-order replies across MIME types", async (t) => {
    const first = Promise.withResolvers();
    const second = Promise.withResolvers();
    const latex = t.mock.method(math, "renderLatexRuns", () => first.promise);
    const markdown = t.mock.method(lumine.tools.markdown, "renderAsync", () => second.promise);
    const root = display("text/latex", "$x$");
    const old = component.ready;
    const next = output.MEDIA_RENDERERS["text/markdown"]("$x$");
    const current = component.update(next.props);
    component.update(next.props);
    assert.equal(latex.mock.calls[0].arguments[1].signal.aborted, true);
    assert.equal(markdown.mock.callCount(), 1);
    second.resolve("<strong>current</strong>");
    await current;
    first.resolve([{ kind: "text", text: "retired" }]);
    await old;
    assert.equal(root.textContent, "current");
    assert.equal(root.querySelector("strong").textContent, "current");
  });

  for (const teardown of ["destroy", "deactivate"]) {
    it(`cancels pending Markdown work on ${teardown} and ignores a late reply`, async (t) => {
      const { promise, resolve } = Promise.withResolvers();
      const render = t.mock.method(lumine.tools.markdown, "renderAsync", () => promise);
      const root = display("text/markdown", "$x$");
      const { signal } = render.mock.calls[0].arguments[1];
      assert.equal(signal.aborted, false);
      if (teardown === "destroy") component.destroy();
      else math.disposeMathJax();
      assert.equal(signal.aborted, true);
      resolve("<strong>retired</strong>");
      await component.ready;
      assert.equal(root.querySelector("strong"), null);
    });
  }

  it("shows failed Markdown as text and recovers on an update", async (t) => {
    t.mock.method(console, "error", () => {});
    const source = "$x$ <b>literal</b>";
    const render = t.mock.method(lumine.tools.markdown, "renderAsync", async () => {
      throw new Error("Unable to convert");
    });
    const root = display("text/markdown", source);
    await component.ready;
    assert.equal(root.querySelector("code").textContent, source);
    assert.equal(root.querySelector("b"), null);
    render.mock.mockImplementation(async () => "<strong>new</strong>");
    await component.update(output.MEDIA_RENDERERS["text/markdown"]("$y$").props);
    assert.equal(root.querySelector("strong").textContent, "new");
  });
});
