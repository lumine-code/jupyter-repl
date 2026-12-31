const etch = require("@lumine-code/etch");
const { dom } = etch;
const { ansiNodes, truncateOutput } = require("../../output/ansi-utils");
const { committedStreamLength } = require("../../output/output-utils");
const Traceback = require("../result-view/traceback");

// Replaces @nteract/outputs. The upstream shape configured the renderers by
// passing them as React children and cloning the matching one; here the caller
// hands in a media-type table and these functions pick from it, which is the
// same choice expressed as data.

const { MIME_PRIORITY } = require("../../output/output-media");

const PRIORITIZED_MEDIA_TYPES = new Set(MIME_PRIORITY);

/**
 * Render the best available representation of a MIME bundle.
 *
 * A renderer that returns nothing has declined, and the next representation is
 * tried instead. That is what lets a media type sit high in the priority list
 * without having to render every bundle that carries it: the live form of a
 * value is always preferable, but only when it can actually be produced, and
 * the kernel virtually always sends a plain-text repr alongside.
 *
 * @param {Object} data - The MIME bundle, keyed by media type
 * @param {Object} metadata - Per-media-type metadata from the same output
 * @param {Object} renderers - Media type to `(data, metadata, bundle) => vnode|null`
 * @returns {*} Virtual nodes, or null when nothing in the bundle can be rendered
 */
function renderRichMedia(data, metadata, renderers, options = {}) {
  if (!data || typeof data !== "object") {
    return null;
  }

  // The whole bundle is passed alongside the matched representation, so a
  // renderer that can only partly represent its own media type can fall back
  // to what the kernel sent with it rather than showing a bare error.
  const render = (mediaType) =>
    renderers[mediaType](data[mediaType], metadata && metadata[mediaType], data, options);

  for (const mediaType of MIME_PRIORITY) {
    if (data[mediaType] !== undefined && renderers[mediaType]) {
      const vnode = render(mediaType);
      if (vnode != null) {
        return vnode;
      }
    }
  }

  // A bundle may carry a supported type that is not in the priority list.
  // Anything the loop above already offered is skipped rather than declined a
  // second time.
  for (const mediaType of Object.keys(data)) {
    if (renderers[mediaType] && !PRIORITIZED_MEDIA_TYPES.has(mediaType)) {
      const vnode = render(mediaType);
      if (vnode != null) {
        return vnode;
      }
    }
  }

  return null;
}

// A newline makes a terminal line immutable, but it doesn't reset its ANSI
// colours. Only split where an independent parse will see the same styles.
const STREAM_CHUNK_SIZE = 2048;
function isReset(text, index) {
  return text.startsWith("\x1b[0m", index) || text.startsWith("\x1b[m", index);
}

function streamBoundary(text, start, committed) {
  if (start + STREAM_CHUNK_SIZE > committed) return -1;
  const end = text.indexOf("\n", start + STREAM_CHUNK_SIZE - 1) + 1;
  if (!end || end > committed) return -1;
  const chunk = text.slice(start, end);
  const last = chunk.lastIndexOf("\x1b[");
  if (last < 0 || isReset(chunk, last)) return end;
  // Keep the reset on the next side of the split. Partial resets such as
  // 39m can leave a background or a decoration active.
  for (
    let i = text.indexOf("\x1b[", end);
    i !== -1 && i < committed;
    i = text.indexOf("\x1b[", i + 2)
  ) {
    if (isReset(text, i)) return i;
  }
  return -1;
}

function streamNodes(output, text, cache) {
  if (!cache) return ansiNodes(text);
  const committed = Math.min(text.length, committedStreamLength(output));
  if (!committed || cache.end > committed) return ansiNodes(text);
  for (;;) {
    const next = streamBoundary(text, cache.end, committed);
    if (next < 0) break;
    // Keep an inline formatting context for selection, copy and browser
    // find. A block per chunk would introduce extra line boundaries.
    // Own the small string. A slice held by a span could otherwise keep
    // a different full-length backing string alive for every chunk.
    const part = structuredClone(text.slice(cache.end, next));
    cache.nodes.push(dom("span", null, ansiNodes(part)));
    cache.end = next;
  }
  if (!cache.end) return ansiNodes(text);
  if (cache.end === text.length) return cache.nodes;
  return [...cache.nodes, dom("span", null, ansiNodes(text.slice(cache.end)))];
}

/** stdout / stderr, with ANSI colour support. */
function renderStreamText(output, cache) {
  const { text: rawText, name } = output;
  if (!rawText) {
    return null;
  }

  const { text, truncated } = truncateOutput(rawText);

  return dom(
    "div",
    null,
    dom(
      "pre",
      { className: `output-stream output-${name || "stdout"}` },
      streamNodes(output, text, cache),
    ),
    truncated ? dom("div", { className: "output-truncated" }, "... output truncated") : null,
  );
}

/** An error, as name, value and traceback. */
function renderError(output, options = {}) {
  return dom(Traceback, {
    output: output,
    resolveTracebackFrame: options.resolveTracebackFrame,
    kernel: options.kernel,
  });
}

/**
 * Render one Jupyter output, choosing by its `output_type`.
 *
 * @param {Object} output - A single output in notebook format
 * @param {Object} renderers - Media type table for the rich output types
 * @returns {*} Virtual nodes, or null for an output type with nothing to show
 */
function renderOutput(output, renderers, options = {}) {
  if (!output || !output.output_type) {
    return null;
  }

  switch (output.output_type) {
    case "execute_result":
    case "display_data":
      return output.data ? renderRichMedia(output.data, output.metadata, renderers, options) : null;

    case "stream":
      return renderStreamText(output);

    case "error":
      return renderError(output, options);

    default:
      return null;
  }
}

module.exports = { renderOutput, renderRichMedia, renderStreamText, renderError, MIME_PRIORITY };
