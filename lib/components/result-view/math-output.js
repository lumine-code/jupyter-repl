const etch = require("@lumine-code/etch");
const { dom } = etch;
const math = require("../../output/math-session");
const { renderSpinner } = require("./status");

const markdownOptions = {
  sanitize: true,
  breaks: true,
  handleFrontMatter: false,
  transformImageLinks: false,
  transformLegacyLinks: false,
  transformNonFqdnLinks: false,
};

function sourceText(data) {
  return Array.isArray(data) ? data.join("") : String(data ?? "");
}

function markdownRenderer(data) {
  const source = sourceText(data);
  if (!lumine.tools.markdown.mayContainMath(source)) {
    const html = lumine.tools.markdown.render(source, markdownOptions);
    return dom("div", { className: "output-markdown", innerHTML: html });
  }
  return dom(MathOutput, { format: "markdown", source: source, lifetime: math.outputLifetime() });
}

function latexRenderer(data) {
  return dom(MathOutput, {
    format: "latex",
    source: sourceText(data),
    lifetime: math.outputLifetime(),
  });
}

function renderRun(run, index) {
  if (run.kind === "text") {
    return dom("span", { key: `text-${index}`, className: "latex-text" }, run.text);
  }
  return run.display
    ? dom("div", { key: index, className: "latex-display", innerHTML: run.svg })
    : dom("span", { key: index, className: "latex-inline", innerHTML: run.svg });
}

// jupyter.output returns a vnode synchronously. Keep the same root for the
// lifetime of the vnode, including when another package owns its Etch tree.
class MathOutput {
  constructor(props) {
    this.props = props;
    etch.initialize(this);
    this.ready = this.load();
  }

  async load() {
    const { format, source, lifetime } = this.props;
    if (lifetime.aborted) return;
    this.request = new AbortController();
    const signal = AbortSignal.any([this.request.signal, lifetime]);
    try {
      const result = await (format === "latex"
        ? math.renderLatexRuns(source, { signal })
        : lumine.tools.markdown.renderAsync(source, { ...markdownOptions, math: true, signal }));
      if (signal.aborted) return;
      this.result = result;
    } catch (error) {
      if (signal.aborted) return;
      console.error(`[jupyter-repl] Failed to render text/${format}`, error);
      this.result = null;
      this.failed = true;
    }
    return etch.update(this);
  }

  render() {
    const { format, source } = this.props;
    const className = `output-${format}`;
    if (this.failed) {
      return dom(
        "div",
        { className: `${className} ${className}-error` },
        dom("code", null, source),
      );
    }
    if (this.result == null) {
      return renderSpinner(undefined, `${className} ${className}-loading spinner`);
    }
    return dom(
      "div",
      { className: `${className} jupyter-math` },
      format === "latex"
        ? this.result.map(renderRun)
        : dom("div", { key: "markdown", innerHTML: this.result }),
    );
  }

  update(props) {
    const { format, source, lifetime } = this.props;
    if (props.format === format && props.source === source && props.lifetime === lifetime) {
      return this.ready;
    }
    this.request?.abort();
    this.props = props;
    this.failed = false;
    // Keep an already typeset formula in place while its replacement is
    // pending. A new format or session starts with its own loading state.
    if (this.result == null || format !== props.format || lifetime !== props.lifetime) {
      this.result = null;
      etch.update(this);
    }
    return (this.ready = this.load());
  }

  destroy() {
    this.request?.abort();
    return etch.destroySync(this);
  }
}

module.exports = { markdownRenderer, latexRenderer };
