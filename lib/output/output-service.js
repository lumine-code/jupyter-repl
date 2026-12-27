const { ansiNodes, escapeCarriageReturn, truncateOutput } = require("./ansi-utils");
const {
  OUTPUT_TYPES,
  reduceOutputs,
  reduceOutputEvents,
  normalizeOutput,
  msgSpecToNotebookFormat,
  getOutputPlainText,
  sanitizeHtml,
} = require("./output-utils");
const createOutputAccumulator = require("./output-accumulator");
const {
  MEDIA_RENDERERS,
  SUPPORTED_MEDIA_TYPES,
  isTextOutputOnly,
  renderDisplay,
} = require("../components/result-view/display");
const { renderOutput, renderRichMedia } = require("../components/output");
const { renderStatus } = require("../components/result-view/status");
const {
  getImage,
  getAllText,
  getSourceText,
  hasCopyableContent,
  copyToClipboard,
  saveImage,
  openInEditor,
} = require("../components/result-view/output-actions");

/**
 * The `jupyter.output` service: this package's Jupyter output rendering, for
 * the panels and viewers that live in other packages.
 *
 * Everything here is the exact machinery the REPL renders its own results
 * with — one implementation, one copy of the heavy renderers (MathJax, plotly,
 * vega), one settings page. The shape a consumer sees is documented in
 * `docs/jupyter.output.md`.
 *
 * Renderers return etch virtual nodes (or etch component classes used as JSX
 * tags), always elements — never bare fragments, whose identity does not
 * survive a package boundary.
 */
function pickRenderers(mediaTypes) {
  const picked = {};
  for (const mediaType of mediaTypes) {
    if (MEDIA_RENDERERS[mediaType]) {
      picked[mediaType] = MEDIA_RENDERERS[mediaType];
    }
  }
  return picked;
}

const outputService = Object.freeze({
  importOutputs(editor, bundle) {
    if (!require("../execution/execution-context").hasSourceGrammar(editor)) return;
    const store = require("../store");
    const markers = store.markersMapping.get(editor.id) || store.newMarkerStore(editor.id, editor);
    require("./result").importResult({ editor, markers }, bundle);
  },
  markdownToOutput(source) {
    return require("./result").convertMarkdownToOutput(source);
  },
  // rendering
  renderDisplay,
  renderOutput,
  renderRichMedia,
  renderStatus,
  MEDIA_RENDERERS,
  SUPPORTED_MEDIA_TYPES,
  pickRenderers,
  isTextOutputOnly,

  // text
  ansiNodes,
  ansiToText: (text) => require("anser").ansiToText(text || ""),
  escapeCarriageReturn,
  truncateOutput,
  sanitizeHtml,

  // data
  createOutputAccumulator,
  reduceOutputs,
  reduceOutputEvents,
  normalizeOutput,
  msgSpecToNotebookFormat,
  getOutputPlainText,
  OUTPUT_TYPES,

  // actions
  getImage,
  getAllText,
  getSourceText,
  hasCopyableContent,
  copyToClipboard,
  saveImage,
  openInEditor,
});

module.exports = { outputService, pickRenderers };
