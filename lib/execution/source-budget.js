const { constants } = require("node:buffer");

const DEFAULT_SOURCE_UNITS = 32 * 1024 * 1024;
const MAX_SOURCE_UNITS = Math.floor((constants.MAX_STRING_LENGTH - 65536) / 6);

function sourceLimit() {
  const configured = globalThis.lumine?.config?.get("jupyter-repl.maxExecutionSize");
  return Math.min(
    MAX_SOURCE_UNITS,
    Number.isFinite(configured) && configured > 0 ? configured * 1024 * 1024 : DEFAULT_SOURCE_UNITS,
  );
}

function assertLength(length, limit = sourceLimit()) {
  if (!Number.isSafeInteger(length) || length < 0 || length > limit)
    throw Object.assign(
      new RangeError(
        `Execution source exceeds the ${Math.floor(limit / 1024 / 1024)} Mi UTF-16 limit. Select a smaller block or increase jupyter-repl.maxExecutionSize.`,
      ),
      {
        code: "ERR_JUPYTER_SOURCE_LIMIT",
        length,
        limit,
      },
    );
}

// A notebook snapshot represents the whole cell. An inline request owns
// only its prepared block, even when the adapter supplied a snapshot.
function inlineTarget(target, block) {
  return { ...target, sourceSnapshot: undefined, source: block.code, row: block.row };
}

function readTargetSource(target) {
  const source = target?.sourceSnapshot;
  if (source) {
    assertLength(source.length);
    return source.toString();
  }
  const text = target?.source || "";
  assertLength(text.length);
  return text;
}

function targetSourcesEqual(left, right) {
  if (left?.sourceSnapshot && right?.sourceSnapshot)
    return left.sourceSnapshot.equals(right.sourceSnapshot);
  const leftLength = left?.sourceSnapshot?.length ?? left?.source?.length ?? 0;
  const rightLength = right?.sourceSnapshot?.length ?? right?.source?.length ?? 0;
  return leftLength === rightLength && readTargetSource(left) === readTargetSource(right);
}

// Parser-side editor adapters carry the limit captured by the renderer.
// Direct editor reads still use the current setting through assertLength.
function readLine(editor, row, limit = editor.maxSourceUnits) {
  const length = editor.getBuffer().lineLengthForRow(row);
  if (length === undefined) return undefined;
  assertLength(length, limit);
  return editor.lineTextForBufferRow(row);
}

const HEADER_UNITS = 4096;

// Skip whole runs of spaces and tabs using the snapshot's subtree counts.
// Narrow a mixed span to a single chunk before inspecting Unicode whitespace.
function firstContentAfterPrefix(buffer, row, length) {
  const source = buffer.getTextSnapshot();
  const offset = source.lineStart(row);
  const end = offset + length;
  let start = offset + HEADER_UNITS;
  let size = HEADER_UNITS;
  while (start < end) {
    const stop = Math.min(start + size, end);
    if (source.trailingHorizontalWhitespace(start, stop) === stop - start) {
      start = stop;
      size *= 2;
    } else if (size > HEADER_UNITS) {
      size /= 2;
    } else {
      const index = source.slice(start, stop).search(/\S/);
      if (index >= 0) return start + index - offset;
      start = stop;
    }
  }
  return -1;
}

// Comment syntax depends on the first non-whitespace column. Keep the prefix
// for marker checks and read further only if indentation spans another chunk.
function readLineStart(editor, row, { requireComplete = false } = {}) {
  const buffer = editor.getBuffer();
  const length = buffer.lineLengthForRow(row);
  if (length === undefined || (requireComplete && length > HEADER_UNITS)) return null;
  const prefix =
    length <= HEADER_UNITS
      ? readLine(editor, row)
      : buffer.getTextInRange([
          [row, 0],
          [row, HEADER_UNITS],
        ]);
  let column = prefix.search(/\S/);
  if (column < 0 && length > HEADER_UNITS) column = firstContentAfterPrefix(buffer, row, length);
  return { length, prefix, column };
}

function assertRange(editor, range) {
  const buffer = editor.getBuffer();
  const start = buffer.clipPosition(range.start ?? range[0]);
  const end = buffer.clipPosition(range.end ?? range[1]);
  assertLength(
    Math.abs(buffer.characterIndexForPosition(end) - buffer.characterIndexForPosition(start)),
    editor.maxSourceUnits,
  );
  return [start, end];
}

function readRange(editor, range) {
  return editor.getTextInBufferRange(assertRange(editor, range));
}

function serializeMessage(value, budget = {}) {
  budget.units ??= 0;
  budget.limit ??= Math.min(constants.MAX_STRING_LENGTH, sourceLimit() * 6 + 65536);
  return JSON.stringify(value, (key, item) => {
    budget.units += 32 + key.length * 6 + (typeof item === "string" ? item.length * 6 : 0);
    if (budget.units > budget.limit)
      throw Object.assign(new RangeError("Jupyter message exceeds the JSON transport budget."), {
        code: "ERR_JUPYTER_MESSAGE_LIMIT",
      });
    return item;
  });
}

function assertIncomingFrames(frames) {
  const limit = Math.min(constants.MAX_STRING_LENGTH, sourceLimit() * 6 + 65536);
  const length = frames.reduce((sum, frame) => sum + (frame?.byteLength ?? 0), 0);
  if (length > limit)
    throw Object.assign(
      new RangeError("Incoming Jupyter JSON frames exceed the transport budget."),
      {
        code: "ERR_JUPYTER_MESSAGE_LIMIT",
        length,
        limit,
      },
    );
}

module.exports = {
  sourceLimit,
  assertLength,
  inlineTarget,
  readTargetSource,
  targetSourcesEqual,
  assertRange,
  readLine,
  readLineStart,
  readRange,
  serializeMessage,
  assertIncomingFrames,
};
