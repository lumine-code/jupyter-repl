const { isBlank } = require("./editor-text");

/**
 * Apply scroll behavior based on setting
 * @param {TextEditor} editor
 */
function applyScrollBehavior(editor) {
  const scrollMode = lumine.config.get("jupyter-repl.scrollOnMoveDown");

  switch (scrollMode) {
    case "center":
      editor.scrollToCursorPosition({ mode: "center" });
      break;
    case "zone":
      editor.scrollToZone();
      break;
    case "none":
    default:
      // Don't scroll
      break;
  }
}

function nextContentRow(editor, endRow) {
  const lastRow = editor.getLastBufferRow();
  let targetRow = endRow + 1;
  while (targetRow <= lastRow && isBlank(editor, targetRow)) targetRow++;
  return targetRow <= lastRow ? targetRow : null;
}

function moveToRow(editor, row) {
  editor.setCursorBufferPosition([row, 0], { autoscroll: false });
  applyScrollBehavior(editor);
}

function moveDown(editor, endRow) {
  const row = nextContentRow(editor, endRow);
  if (row === null) {
    editor.setCursorBufferPosition([editor.getLastBufferRow(), Infinity], { autoscroll: false });
    editor.insertNewline({ autoscroll: false });
    applyScrollBehavior(editor);
    return;
  }
  moveToRow(editor, row);
}

module.exports = { moveDown, nextContentRow, moveToRow };
