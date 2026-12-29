const { outputLifetime } = require("../output/math-session");
const { log } = require("../utils");

// A label is a small part of a live control. Leave oversized content intact
// instead of queuing an entire document behind a slider update.
const MAX_NODES = 512;
const MAX_SOURCE = 16 * 1024;
const MAX_DELIMITERS = 128;
const MAX_PARTS = 24;
const MAX_OUTPUT = 512 * 1024;
const SKIP = new Set([
  "code",
  "pre",
  "kbd",
  "samp",
  "script",
  "style",
  "textarea",
  "iframe",
  "math",
  "svg",
]);

// FindTeX treats a pair of prices as a formula. Protect unmatched dollars
// even when a label also has real TeX, e.g. "Cost $5 for $n$ items".
function mathSource(text) {
  if (!text.includes("$") && !text.includes("\\")) return;
  let count = 0;
  const source = text.replace(
    /\\[\\$]|\\(?:[([]|begin\{)|\$\$|\$(?!\s)(?:[^$\\\n]|\\.)+(?<!\s)\$(?!\d)|\$/g,
    (token) => {
      if (token === "$") return "\\$";
      if (token !== "\\$" && token !== "\\\\") count++;
      return token;
    },
  );
  if (count) return { source, count };
}

function collect(element) {
  const parts = [];
  let nodes = 0;
  let units = 0;
  let delimiters = 0;
  function visit(parent, depth) {
    if (depth > 32) return false;
    for (let node = parent.firstChild; node; node = node.nextSibling) {
      if (++nodes > MAX_NODES) return false;
      if (node.nodeType === Node.TEXT_NODE) {
        units += node.length;
        if (units > MAX_SOURCE) return false;
        const math = mathSource(node.data);
        if (math) {
          delimiters += math.count;
          if (delimiters > MAX_DELIMITERS || parts.length >= MAX_PARTS) return false;
          parts.push({ node, text: node.data, source: math.source });
        }
      } else if (
        node.firstChild &&
        !SKIP.has(node.localName) &&
        !node.classList.contains("lumine-math")
      ) {
        if (!visit(node, depth + 1)) return false;
      }
    }
    return true;
  }
  return visit(element, 0) ? parts : [];
}

// The bundled controls ask their manager for a typesetter after Lumino
// attaches each view. Limit the adapter to the exact targets the views own.
class WidgetTypesetter {
  constructor() {
    this.lifetime = outputLifetime();
    this.owners = new WeakMap();
    this.pending = new Map();
  }

  watch(view, targets) {
    for (const element of targets) this.owners.set(element, view.el);
    view.once("remove", () => {
      for (const element of targets) {
        this.owners.delete(element);
        this.cancel(element);
      }
    });
    view.listenTo(view.model, "change:description", () => {
      // Empty descriptions are hidden without another typeset call.
      if (!view.model.get("description")) this.cancel(view.label);
    });
  }

  cancel(element) {
    const request = this.pending.get(element);
    this.pending.delete(element);
    request?.abort();
  }

  clear() {
    this.owners = new WeakMap();
    for (const request of this.pending.values()) request.abort();
    this.pending.clear();
  }

  async typeset(element) {
    this.cancel(element);
    const owner = this.owners.get(element);
    if (!owner || this.lifetime.aborted || !owner.contains(element)) return;
    const only = element.firstChild;
    if (!only) return;
    if (
      !only.nextSibling &&
      only.nodeType === Node.TEXT_NODE &&
      (only.length > MAX_SOURCE || (!only.data.includes("$") && !only.data.includes("\\")))
    )
      return;
    const request = new AbortController();
    this.pending.set(element, request);
    const signal = AbortSignal.any([request.signal, this.lifetime]);
    const document = element.ownerDocument;
    const current = () => !signal.aborted && owner.contains(element) && element.isConnected;
    let remaining = MAX_OUTPUT;
    try {
      // Model changes in the same turn can queue several displayed callbacks.
      await Promise.resolve();
      if (!current()) return;
      for (const { node, source, text } of collect(element)) {
        const unchanged = () => current() && element.contains(node) && node.data === text;
        if (!unchanged()) return;
        const runs = await lumine.tools.math.renderLatexRuns(source, { signal });
        if (!unchanged()) return;
        if (!runs.some((run) => run.kind === "math")) continue;
        for (const run of runs) remaining -= run.svg?.length ?? 0;
        if (remaining < 0) return;
        const fragment = document.createDocumentFragment();
        for (const run of runs) {
          fragment.append(
            run.kind === "text" ? run.text : lumine.tools.math.createElement(run, { document }),
          );
        }
        if (unchanged()) node.replaceWith(fragment);
      }
    } catch (error) {
      // The control does not await this hook. Its original text is the fallback.
      if (!signal.aborted) log("widgets: math rendering failed", error);
    } finally {
      if (this.pending.get(element) === request) this.pending.delete(element);
    }
  }
}

// Both upstream views replace their DOM on every trait change. Preserve a
// completed formula when only the tooltip, layout or style changed.
function mathViews(controls) {
  class LabelView extends controls.LabelView {
    typeset(element, text) {
      if (element === this.el) {
        if (this.lastValue === text) return;
        this.lastValue = text;
      }
      return super.typeset(element, text);
    }
  }

  class HTMLMathView extends controls.HTMLMathView {
    update(options) {
      const value = this.model.get("value");
      if (this.lastValue !== value) {
        this.lastValue = value;
        // HTMLMathView.update writes the trait to innerHTML before typesetting.
        // Sanitize first and resume the standard StringView update afterwards.
        this.content.innerHTML = require("../output/output-utils").sanitizeHtml(value);
        this.typeset(this.content);
      }
      return controls.StringView.prototype.update.call(this, options);
    }
  }

  return new Map([
    [controls.LabelView, LabelView],
    [controls.HTMLMathView, HTMLMathView],
  ]);
}

module.exports = { WidgetTypesetter, mathViews };
