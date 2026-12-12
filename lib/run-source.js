const { readRange, assertRange } = require("./source-budget");
const { Point, Range } = require("lumine");
const codeManager = require("./code-manager");
const { hasSourceGrammar } = require("./execution-context");
const { headerAt, headerSource, lastRow, intersectRanges } = require("./cell-magic");

function cellServiceFor(editor, getService) {
  const service = getService();
  if (
    typeof service?.getCellDescriptors === "function" &&
    typeof service.getExecutionBlocks === "function"
  )
    return service;
  if (editor.getGrammar().scopeName !== "source.python.ipy") return null;
  lumine.notifications.addWarning("Enable jupyter-cells to run a mixed IPython document.");
  return false;
}

async function stableCapture(editor, context, prepare) {
  const buffer = editor.getBuffer();
  const revision = buffer.getTextRevision();
  const mode = buffer.getLanguageMode();
  // The command context owns the first Save As of an untitled editor.
  const pathRevision = context.isCurrent ? null : buffer.getPathRevision();
  const stable = () =>
    editor.getBuffer() === buffer &&
    buffer.getTextRevision() === revision &&
    buffer.getLanguageMode() === mode &&
    (pathRevision === null || buffer.getPathRevision() === pathRevision);
  const current = () => !editor.isDestroyed() && stable() && (context.isCurrent?.() ?? true);
  try {
    const blocks = await prepare(current);
    if (editor.isDestroyed()) return [];
    if (!stable()) {
      lumine.notifications.addWarning("Source changed while preparing execution. Run again.");
      return [];
    }
    return context.isCurrent?.() === false ? [] : blocks;
  } catch (error) {
    if (
      error.code !== "ERR_JUPYTER_SOURCE_LIMIT" &&
      error.code !== "ERR_TEXT_MATERIALIZATION_LIMIT"
    )
      throw error;
    lumine.notifications.addWarning("Execution source is too large", {
      detail: error.message,
      dismissable: true,
    });
    return [];
  }
}

function selectionBlocks(editor, getService, context) {
  if (!hasSourceGrammar(editor)) return Promise.resolve([]);
  const captured = captureAnalysisContext(editor, context);
  const selections = editor.getSelections().map((selection) => {
    const range = selection.getBufferRange();
    return { range, point: selection.isReversed() ? range.start : range.end };
  });
  return stableCapture(editor, captured, () =>
    captureSelections(editor, getService, selections, captured),
  );
}

function captureAnalysisContext(editor, context = {}) {
  if (Object.hasOwn(context, "kernel")) return context;
  return { ...context, kernel: require("./execution-context").kernelForEditor(editor) };
}

async function captureSelections(editor, getService, selections, context) {
  const current = context.isCurrent ?? editor.captureSelectionState();
  const cells = cellServiceFor(editor, getService);
  if (cells === false) return [];
  const analysis = { ...context, cellsService: cells };
  const blocks = [];
  for (const { range, point } of selections) {
    if (!current()) return [];
    if (!range.isEmpty()) {
      assertRange(editor, range);
      if (cells) {
        blocks.push(...(await cells.getExecutionBlocks(editor, range)));
        continue;
      }
    }
    let cell;
    if (cells) {
      [cell] = await cells.getCellDescriptors(editor, range);
      if (!current()) return [];
      if (cell?.range.isEmpty()) continue;
      if (cell && (cell.cellType !== "code" || headerAt(editor, cell.range))) {
        assertRange(editor, cell.range);
        blocks.push(...(await cells.getExecutionBlocks(editor, cell.range)));
        continue;
      }
    }
    const block = await codeManager.findCodeBlock(
      editor,
      {
        isEmpty: () => range.isEmpty(),
        getBufferRange: () => range,
        cursor: { getBufferPosition: () => point, getBufferRow: () => point.row },
      },
      analysis,
    );
    if (!block || !block.code) continue;
    if (cells && block.range) {
      if (!current()) return [];
      const selected = cell ? intersectRanges(block.range, cell.range) : block.range;
      if (selected && !selected.isEmpty())
        blocks.push(...(await cells.getExecutionBlocks(editor, selected)));
    } else {
      blocks.push({ code: block.code, row: block.row, cellType: "code" });
    }
  }
  return current() ? blocks : [];
}

function inlineBlocks(editor, startRow, endRow, getService, context) {
  if (!hasSourceGrammar(editor)) return Promise.resolve([]);
  const captured = captureAnalysisContext(editor, context);
  return stableCapture(editor, captured, (current) =>
    captureInline(editor, startRow, endRow, getService, captured, current),
  );
}

async function captureInline(editor, startRow, endRow, getService, context, current) {
  const cells = cellServiceFor(editor, getService);
  if (cells === false || editor.isDestroyed()) return [];
  const buffer = editor.getBuffer();
  const scanRange = new Range([startRow, 0], buffer.clipPosition([endRow + 1, 0]));
  assertRange(editor, scanRange);
  const descriptors = cells
    ? await cells.getCellDescriptors(editor, scanRange)
    : [{ range: scanRange, cellType: "code" }];
  if (!current()) return [];
  // Syntax analysis below can refresh the snapshot backing the cells service's
  // synchronous cache. Capture every cell boundary while that cache still
  // belongs to the descriptors, before awaiting any per-cell analysis.
  const plannedCells = descriptors.map((cell) => ({
    cell,
    completeRange: cells?.getCell(editor, new Point(cell.range.start.row, 0)) || buffer.getRange(),
  }));
  const blocks = [];
  for (const { cell, completeRange } of plannedCells) {
    if (cell.range.isEmpty()) continue;
    const magic = headerAt(editor, completeRange);
    if (cell.cellType !== "code" || magic) {
      if (cells) {
        blocks.push(...(await cells.getExecutionBlocks(editor, cell.range)));
        if (!current()) return [];
      } else if (magic) {
        const body =
          intersectRanges(cell.range, new Range(magic.bodyStart, buffer.getEndPosition())) ||
          new Range(magic.bodyStart, magic.bodyStart);
        blocks.push({
          code: headerSource(editor, magic) + readRange(editor, body),
          row: body.isEmpty() ? magic.row : lastRow(body),
          cellType: "code",
        });
      }
      continue;
    }
    let row = cell.range.start.row;
    const finalRow = lastRow(cell.range);
    if (buffer.getLanguageMode().asynchronousSyntax) {
      const planned = await codeManager.findCodeBlocksInRange(editor, row, finalRow, {
        ...context,
        cellRange: completeRange,
      });
      if (!current()) return [];
      for (const block of planned) {
        const range = block.range && intersectRanges(block.range, completeRange);
        if (range && !range.isEmpty() && block.code)
          blocks.push({
            code: codeManager.normalizeString(readRange(editor, range)),
            row: lastRow(range),
            cellType: "code",
          });
      }
      continue;
    }
    while (row <= finalRow) {
      if (codeManager.isBlank(editor, row)) {
        row++;
        continue;
      }
      const block = codeManager.findCodeBlockAtRow(editor, row, {
        ...context,
        cellsService: cells,
      });
      if (block?.row > finalRow) break;
      const range = block?.range ? intersectRanges(block.range, completeRange) : null;
      if (range && !range.isEmpty() && block.code) {
        blocks.push({
          code: codeManager.normalizeString(readRange(editor, range)),
          row: lastRow(range),
          cellType: "code",
        });
        row = Math.max(row + 1, lastRow(range) + 1);
      } else {
        row++;
      }
    }
  }
  return blocks;
}

module.exports = { selectionBlocks, inlineBlocks };
