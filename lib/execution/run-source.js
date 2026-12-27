const { readRange, assertRange } = require("./source-budget");
const { Point, Range } = require("lumine");
const codeManager = require("../code-manager");
const { nextContentRow } = require("../source-analysis/cursor-motion");
const { hasSourceGrammar } = require("./execution-context");
const { headerAt, headerSource, lastRow, intersectRanges } = require("../cell-magic");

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

async function stableCapture(editor, context, prepare, unavailable = []) {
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
    const result = await prepare(current);
    if (editor.isDestroyed()) return unavailable;
    if (!stable()) {
      lumine.notifications.addWarning("Source changed while preparing execution. Run again.");
      return unavailable;
    }
    return context.isCurrent?.() === false ? unavailable : result;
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
    return unavailable;
  }
}

function captureAnalysisContext(editor, context = {}) {
  if (Object.hasOwn(context, "kernel")) return context;
  return { ...context, kernel: require("./execution-context").kernelForEditor(editor) };
}

// Resolve the extent before reading a typed cell. Stepping past a raw, Markdown
// or magic cell needs only its boundary, never its entire body.
async function blockAt(editor, row, analysis, current, step = false) {
  const cells = analysis.cellsService;
  let cell;
  if (cells) {
    const point = new Point(row, 0);
    [cell] = await cells.getCellDescriptors(editor, new Range(point, point));
    if (!current()) return null;
    if (cell?.range.isEmpty()) return { row, empty: true };
    if (step && cell && cell.range.start.row > row) {
      // The marker is not a statement. Stop on empty cells instead of
      // advancing through them into unrelated code.
      const body = nextContentRow(editor, cell.range.start.row - 1);
      if (body === null || body > lastRow(cell.range)) return { row, empty: true };
      row = body;
    }
    if (cell && (cell.cellType !== "code" || headerAt(editor, cell.range))) {
      return { row, range: cell.range };
    }
  }
  const block = await codeManager.findCodeBlockAtRow(editor, row, analysis);
  if (!current() || !block?.code) return null;
  if (cells && block.range) {
    const range = cell ? intersectRanges(block.range, cell.range) : block.range;
    return range && !range.isEmpty() ? { row, range } : null;
  }
  return { row, range: block.range, block: { code: block.code, row: block.row, cellType: "code" } };
}

async function executionBlocks(editor, cells, resolved) {
  if (!resolved || resolved.empty) return [];
  if (resolved.block) return [resolved.block];
  assertRange(editor, resolved.range);
  return cells.getExecutionBlocks(editor, resolved.range);
}

function selectionBlocks(editor, getService, context) {
  if (!hasSourceGrammar(editor)) return Promise.resolve([]);
  const captured = captureAnalysisContext(editor, context);
  const selected = captured.isCurrent ? null : editor.captureSelectionState();
  const selections = editor.getSelectedBufferRanges();
  return stableCapture(editor, captured, async (stable) => {
    const current = () => stable() && (!selected || selected());
    const cells = cellServiceFor(editor, getService);
    if (cells === false) return [];
    const analysis = { ...captured, cellsService: cells };
    const blocks = [];
    for (const range of selections) {
      if (!current()) return [];
      if (range.isEmpty()) {
        const resolved = await blockAt(editor, range.start.row, analysis, current);
        if (!current()) return [];
        blocks.push(...(await executionBlocks(editor, cells, resolved)));
      } else if (cells) {
        assertRange(editor, range);
        blocks.push(...(await cells.getExecutionBlocks(editor, range)));
      } else {
        const code = codeManager.normalizeString(readRange(editor, range));
        const row = codeManager.escapeBlankRows(editor, range.start.row, lastRow(range));
        if (code) blocks.push({ code, row, cellType: "code" });
      }
    }
    return current() ? blocks : [];
  });
}

// Plan one step after the bottom selection, leaving the live cursor alone
// until both source and selection have survived asynchronous analysis.
function nextBlock(editor, getService, context, { notebook = false } = {}) {
  const range = editor.getSelectionsOrderedByBufferPosition().at(-1).getBufferRange();
  return stableCapture(
    editor,
    context,
    async (current) => {
      let end = lastRow(range);
      if (end >= editor.getLastBufferRow()) return null;
      const cells = notebook ? null : cellServiceFor(editor, getService);
      if (cells === false) return null;
      // Without a cell index a magic at the top owns the entire editor.
      if (
        !cells &&
        (notebook || editor.getGrammar().scopeName.startsWith("source.python")) &&
        headerAt(editor)
      )
        return null;
      const analysis = { ...context, cellsService: cells };
      if (range.isEmpty() && (cells || !codeManager.isBlank(editor, end))) {
        const here = await blockAt(editor, end, analysis, current);
        if (!current()) return null;
        if (here?.range) end = Math.max(end, lastRow(here.range));
        else if (here?.block) end = Math.max(end, here.block.row);
      }
      const row = nextContentRow(editor, end);
      if (row === null) return null;
      const next = await blockAt(editor, row, analysis, current, true);
      if (!current() || !next || next.range?.start.row <= end) return null;
      return { row: next.row, blocks: await executionBlocks(editor, cells, next) };
    },
    null,
  );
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

module.exports = { selectionBlocks, nextBlock, inlineBlocks };
