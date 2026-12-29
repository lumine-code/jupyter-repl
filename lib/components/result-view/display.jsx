/** @jsx etch.dom */
const etch = require("@lumine-code/etch");
const { renderOutput, renderStreamText } = require("../output");
const { streamPrefixVersion } = require("../../output/output-utils");
const { renderOptionsForOutput } = require("../../traceback/traceback-context");
const media = require("../output/media");
const { plotlyRenderer, plotlyHtmlRenderer } = require("./plotly");
const { vegaRenderer } = require("./vega");
const { markdownRenderer, latexRenderer } = require("./math-output");
const { htmlRenderer } = require("./html");
const { widgetRenderer } = require("./widget");
const { bokehRenderer, BOKEH_LOAD, BOKEH_EXEC, PANEL_LOAD, PANEL_EXEC } = require("./bokeh");
const {
  SUPPORTED_MEDIA_TYPES,
  VEGA_MEDIA_TYPES,
  WIDGET_VIEW,
  isTextOutputOnly,
} = require("../../output/output-media");

/**
 * Every media type this package can render, mapped to the function that renders
 * it. Upstream expressed the same set as React children of a `RichMedia`
 * element and cloned the matching one; a table says it directly, and lets
 * `isTextOutputOnly` ask what is supported without walking a virtual tree.
 */
const MEDIA_RENDERERS = {
  [WIDGET_VIEW]: widgetRenderer,
  [BOKEH_LOAD]: bokehRenderer(BOKEH_LOAD),
  [BOKEH_EXEC]: bokehRenderer(BOKEH_EXEC),
  [PANEL_LOAD]: bokehRenderer(PANEL_LOAD),
  [PANEL_EXEC]: bokehRenderer(PANEL_EXEC),
  ...Object.fromEntries(Object.keys(VEGA_MEDIA_TYPES).map((type) => [type, vegaRenderer(type)])),
  "application/vnd.plotly.v1+json": plotlyRenderer,
  "text/vnd.plotly.v1+html": plotlyHtmlRenderer,
  "application/json": media.Json,
  "application/javascript": media.JavaScript,
  "text/html": htmlRenderer,
  "text/markdown": markdownRenderer,
  "text/latex": latexRenderer,
  "image/svg+xml": media.SVG,
  "image/webp": media.image("image/webp"),
  "image/gif": media.image("image/gif"),
  "image/jpeg": media.image("image/jpeg"),
  "image/png": media.image("image/png"),
  "text/plain": media.Plain,
};

/** Render one output with the full media-type table. */
function renderDisplay(output, options) {
  return renderOutput(output, MEDIA_RENDERERS, { ...renderOptionsForOutput(output), ...options });
}

// Each mounted view owns its vnode. Etch can skip the entire subtree while
// the visible text is unchanged, including ANSI runs and live plot hosts.
function displayContent(previous, output, maxLength) {
  const truncated =
    output.output_type === "stream" && maxLength > 0 && output.text?.length > maxLength;
  const version = truncated ? streamPrefixVersion(output, maxLength) : null;
  if (
    previous?.output === output &&
    previous.maxLength === maxLength &&
    previous.data === output.data &&
    previous.metadata === output.metadata &&
    ((version != null && previous.version === version) || previous.text === output.text)
  )
    return previous;
  let stream;
  if (output.output_type === "stream") {
    if (previous?.output === output && previous.maxLength === maxLength) stream = previous.stream;
    stream ??= { end: 0, nodes: [] };
  }
  return {
    output,
    maxLength,
    version,
    text: output.text,
    data: output.data,
    metadata: output.metadata,
    stream,
    node: stream ? renderStreamText(output, stream) : renderDisplay(output),
  };
}

class OutputDisplay {
  constructor(props) {
    this.content = displayContent(null, props.output, props.maxLength);
    this.className = props.className;
    this.hidden = props.hidden;
    etch.initialize(this);
  }

  stillTruncated(output) {
    const previous = this.content;
    return (
      previous.version != null &&
      output === previous.output &&
      output.text.length > previous.maxLength &&
      streamPrefixVersion(output, previous.maxLength) === previous.version &&
      lumine.config.get("jupyter-repl.outputMaxLength") === previous.maxLength
    );
  }

  update(props) {
    const { output, className, hidden, maxLength } = props;
    const content = displayContent(this.content, output, maxLength);
    if (content === this.content && className === this.className && hidden === this.hidden) return;
    this.content = content;
    this.className = className;
    this.hidden = hidden;
    etch.updateSync(this);
  }

  render() {
    return (
      <div className={this.className} hidden={this.hidden}>
        {this.content.node}
      </div>
    );
  }

  destroy() {
    return etch.destroySync(this);
  }
}

module.exports = {
  MEDIA_RENDERERS,
  SUPPORTED_MEDIA_TYPES,
  isTextOutputOnly,
  renderDisplay,
  displayContent,
  OutputDisplay,
};
