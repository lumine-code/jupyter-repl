/** Vega and Vega-Lite rendering through the official, current runtime. */
const etch = require("@lumine-code/etch");
const { dom } = etch;

const { VEGA_MEDIA_TYPES: MEDIA_TYPES } = require("../../output/output-media");

let embedPromise = null;

function loadVegaEmbed(
  importer = () =>
    import("../../vendor/vega-embed.js").then((namespace) => namespace.default ?? namespace),
) {
  if (!embedPromise) {
    embedPromise = importer()
      .then((module) => module.default || module)
      .then((embedder) => {
        if (typeof embedder !== "function") {
          throw new TypeError("vega-embed did not export an embed function");
        }
        return embedder;
      })
      .catch((error) => {
        embedPromise = null;
        throw error;
      });
  }
  return embedPromise;
}

// Kept as an object so specs can replace the loader without intercepting the
// language-level dynamic import. A failed import clears the cache and can be
// retried by the next output.
const runtime = {
  load() {
    return loadVegaEmbed();
  },
  reset() {
    embedPromise = null;
  },
};

async function embed(anchor, mediaType, spec, options = {}, isCurrent = () => true) {
  const format = MEDIA_TYPES[mediaType];
  if (!format) {
    throw new TypeError(`Unsupported Vega media type: ${mediaType}`);
  }
  const embedVega = await runtime.load();
  if (!isCurrent()) return null;
  return embedVega(anchor, spec, {
    ...options,
    actions: false,
    ast: true,
    mode: format.kind,
  });
}

const ERROR_STYLE = {
  color: "#dc3545",
  backgroundColor: "#f8d7da",
  border: "1px solid #f5c6cb",
  borderRadius: "4px",
  padding: "8px 12px",
  margin: "4px 0",
  fontFamily: "monospace",
  fontSize: "12px",
};

function finalizeResult(result) {
  if (result?.finalize) {
    result.finalize();
  } else {
    result?.view?.finalize?.();
  }
}

// Vega clears its target before drawing and measures it for responsive specs.
// Give the pending chart a real box without resizing the visible result.
const PENDING_STYLE = {
  position: "absolute",
  inset: "0",
  visibility: "hidden",
  overflow: "clip",
};

/** Embeds one Vega spec and owns every asynchronous result it creates. */
class VegaEmbed {
  constructor(props) {
    this.props = props;
    this.embedError = null;
    this.embedResult = null;
    this.destroyed = false;
    this.renderToken = 0;
    this.visibleToken = null;
    etch.initialize(this);
    this.callEmbedder();
  }

  render() {
    const replacing = this.visibleToken !== null && this.visibleToken !== this.renderToken;
    return dom(
      "div",
      { className: "output-vega", style: { position: "relative" } },
      this.embedError
        ? dom(
            "div",
            { className: "output-vega-error", style: ERROR_STYLE },
            dom("div", null, this.embedError.message || String(this.embedError)),
            this.props.fallback
              ? dom("pre", { className: "output-text" }, this.props.fallback)
              : null,
          )
        : null,
      replacing ? dom("div", { key: this.visibleToken, style: {} }) : null,
      this.embedError
        ? null
        : dom("div", {
            ref: "anchor",
            key: this.renderToken,
            style: replacing ? PENDING_STYLE : {},
            inert: replacing,
          }),
    );
  }

  async callEmbedder() {
    const anchor = this.refs.anchor;
    if (!anchor || this.destroyed) return;

    const token = this.renderToken;

    try {
      const result = await embed(
        anchor,
        this.props.mediaType,
        this.props.spec,
        { ...this.props.options },
        () => !this.destroyed && token === this.renderToken,
      );
      if (this.destroyed || token !== this.renderToken) {
        finalizeResult(result);
        return;
      }
      const previous = this.embedResult;
      this.embedResult = result;
      this.visibleToken = token;
      if (previous) {
        etch.updateSync(this);
        finalizeResult(previous);
      }
      if (token === this.renderToken) this.props.resultHandler?.(result);
    } catch (error) {
      if (this.destroyed || token !== this.renderToken) return;
      this.embedError = error;
      this.finalize();
      etch.updateSync(this);
      this.props.errorHandler?.(error);
    }
  }

  update(props) {
    const changed = props.spec !== this.props.spec || props.mediaType !== this.props.mediaType;
    this.props = props;
    if (!changed) return Promise.resolve();

    // Invalidate an import/embed already in flight before yielding to etch.
    const token = ++this.renderToken;
    this.embedError = null;
    return etch.update(this).then(() => {
      if (token === this.renderToken) return this.callEmbedder();
    });
  }

  finalize() {
    const result = this.embedResult;
    this.embedResult = null;
    this.visibleToken = null;
    finalizeResult(result);
  }

  destroy() {
    this.destroyed = true;
    this.renderToken++;
    this.finalize();
    return etch.destroy(this);
  }
}

const vegaRenderer = (mediaType) => (data, metadata, bundle) =>
  dom(VegaEmbed, { mediaType: mediaType, spec: data, fallback: bundle?.["text/plain"] });

module.exports = {
  MEDIA_TYPES,
  loadVegaEmbed,
  runtime,
  embed,
  finalizeResult,
  VegaEmbed,
  vegaRenderer,
};
