const fs = require("node:fs/promises");
const path = require("node:path");
const runtimeSource = require("../../runtime-source");

function pythonEditor(editor) {
  return (
    !editor?.isDestroyed?.() &&
    /^source\.python(?:\.|$)/.test(editor?.getGrammar?.().scopeName || "")
  );
}

function ready(kernel) {
  return (
    kernel &&
    !kernel.isDestroyed() &&
    kernel.language === "python" &&
    kernel.executionState === "idle" &&
    kernel.connectionState === "ready"
  );
}

function sourceMatches(editor, source) {
  if (!source.source) return true;
  const expected = source.source.replace(/\r\n/g, "\n").trimEnd().split("\n");
  const buffer = editor.getBuffer();
  const actual = [];
  for (let index = 0; index < expected.length; index++) {
    const row = source.line - 1 + index;
    const length = buffer.lineLengthForRow(row);
    if (length === undefined) return false;
    const partial = source.sourceTruncated && index === expected.length - 1;
    if (!partial && length !== expected[index].length) return false;
    actual.push(
      buffer.getTextInRange([
        [row, 0],
        [row, partial ? Math.min(length, expected[index].length) : length],
      ]),
    );
  }
  if (source.sourceTruncated) return actual.join("\n").startsWith(expected.join("\n"));
  return (
    actual.length === expected.length && actual.every((line, index) => line === expected[index])
  );
}

function capturePresentation(editor) {
  const workspace = lumine.workspace;
  let item = editor;
  let sourcePane = workspace.paneForItem(editor);
  if (!sourcePane) {
    const element = editor.getElement?.();
    const context = element && workspace.resolveCommandContext(element);
    if (!context?.item || !lumine.views.getView(context.item)?.contains?.(element)) return null;
    item = context.item;
    sourcePane = context.pane;
  }
  const container = sourcePane.getContainer();
  const window = container?.getWindow();
  if (!window) return null;
  const pane =
    container.getLocation() === "center" ? sourcePane : window.getEditorContainer().getActivePane();
  return pane
    ? {
        pane,
        activation: workspace.capturePaneActivation(pane),
        isCurrent: () =>
          !window.isDestroyed() &&
          !sourcePane.isDestroyed() &&
          !pane.isDestroyed() &&
          workspace.paneForItem(item) === sourcePane &&
          container.getWindow() === window &&
          sourcePane.getContainer() === container &&
          pane.getContainer()?.getWindow() === window,
      }
    : null;
}

function createHyperclickProvider({
  getKernelForEditor,
  getAdapterServices,
  getIPythonSourceSelection,
}) {
  let disposed = false;
  const requests = new Set();
  const adapters = () => {
    const found = [];
    for (const item of lumine.workspace.getPaneItems()) {
      for (const service of getAdapterServices()) {
        const adapter = service.getAdapterForItem?.(item);
        if (adapter) found.push(adapter);
      }
    }
    return found;
  };
  const kernelFor = getKernelForEditor;
  const resolve = async (kernel, source, isCurrent, presentation) => {
    const frame = { ...source, sourceLine: source.source?.split(/\r?\n/)[0], isCurrent };
    for (const adapter of adapters()) {
      const link = adapter.resolveSourceFrame?.(frame, kernel);
      if (link) return link;
    }
    // Executing a notebook also captures its fragment editor in the ordinary
    // REPL path. Its adapter must reveal the cell before that fallback can
    // mistake the fragment for an independent workspace pane.
    const inline = require("../../traceback-context").resolveSourceFrame(kernel, frame);
    if (inline) return inline;
    // A cached IPython cell is not an ordinary file, even when its compiler
    // gives it a temporary .py path. Never substitute that file for its cell.
    if (
      source.executionCount != null ||
      !kernel.capabilities.localSource ||
      !path.isAbsolute(source.filename || "") ||
      /[\0\r\n]/.test(source.filename) ||
      !Number.isSafeInteger(source.line) ||
      source.line < 1
    )
      return null;
    try {
      if (!(await fs.stat(source.filename)).isFile()) return null;
    } catch {
      return null;
    }
    const opened = lumine.workspace
      .getTextEditors()
      .find((editor) => editor.getPath() === source.filename);
    if (opened && !sourceMatches(opened, source)) return null;
    return {
      async open() {
        if (!isCurrent() || !presentation?.isCurrent()) return;
        const editor = await lumine.workspace.open(source.filename, {
          pane: presentation.pane,
          searchAllPanes: "window",
          activation: presentation.activation,
        });
        if (!editor || !isCurrent() || !presentation.isCurrent()) return;
        if (!editor.setCursorBufferPosition || !sourceMatches(editor, source)) {
          lumine.notifications.addWarning(
            "The source changed. Run the code again before following its definition.",
          );
          return;
        }
        editor.setCursorBufferPosition([source.line - 1, 0], { autoscroll: false });
        editor.scrollToBufferPosition([source.line - 1, 0], { mode: "zone" });
        lumine.views.getView(editor)?.focus?.();
      },
    };
  };
  const lookup = async (editor, range, capture, presentation) => {
    if (disposed || !pythonEditor(editor)) return null;
    const kernel = kernelFor(editor);
    if (!ready(kernel)) return null;
    const sourceText = editor.getBuffer().getTextSnapshot();
    const grammar = editor.getGrammar();
    const generation = kernel.generation;
    const role = lumine.textEditors.roleFor?.(editor);
    let sourceSelection = null;
    let projection = null;
    const current = () =>
      !disposed &&
      pythonEditor(editor) &&
      editor.getGrammar() === grammar &&
      editor.getBuffer().getTextSnapshot() === sourceText &&
      kernelFor(editor) === kernel &&
      kernel.generation === generation &&
      !kernel.isDestroyed() &&
      kernel.connectionState === "ready" &&
      lumine.textEditors.roleFor?.(editor) === role &&
      (!sourceSelection ||
        (getIPythonSourceSelection() === sourceSelection && projection?.isCurrent()));
    if (capture && !capture()) return null;
    const controller = new AbortController();
    requests.add(controller);
    const closing = editor.onDidDestroy?.(() => controller.abort());
    try {
      await editor.getBuffer().getLanguageMode().atGrammarSettlement?.();
      if (!current() || controller.signal.aborted || !ready(kernel)) return null;
      const expression = await editor.analyzeSyntax(
        require.resolve("../../source-analysis/hyperclick"),
        "expression",
        { range },
        { signal: controller.signal },
      );
      if (!expression) return null;
      if (
        grammar.scopeName === "source.python.ipy" &&
        lumine.textEditors.roleFor?.(editor) !== "fragment"
      ) {
        sourceSelection = getIPythonSourceSelection();
        if (!sourceSelection) return null;
        projection = await sourceSelection.service.project(editor, { signal: controller.signal });
        if (
          !projection?.isCurrent() ||
          !projection.isPythonRange(range) ||
          getIPythonSourceSelection() !== sourceSelection
        )
          return null;
      }
      if (!current()) return null;
      const source = await runtimeSource.queryRuntimeSource(kernel, expression, {
        signal: controller.signal,
        isCurrent: current,
      });
      if (!source || !current()) return null;
      const link = await resolve(kernel, { ...source, generation }, current, presentation);
      return link && current() ? { link, current, expression } : null;
    } catch {
      return null;
    } finally {
      closing?.dispose();
      requests.delete(controller);
    }
  };
  return {
    priority: 5,
    providerName: "jupyter-repl",
    disableForSelector:
      ".comment, .string, .constant.numeric, .keyword, .storage, .variable.parameter",
    async getSuggestionForWord(editor, _text, range) {
      const found = await lookup(editor, range);
      if (!found) return;
      return {
        range,
        async callback() {
          if (!found.current()) return;
          const presentation = capturePresentation(editor);
          try {
            // Names can be rebound by another client, including a silent run.
            // Resolve again on click rather than reuse the hover's target.
            const fresh = await lookup(editor, range, found.current, presentation);
            if (fresh && found.current()) return await fresh.link.open();
          } finally {
            presentation?.activation.dispose();
          }
        },
      };
    },
    dispose() {
      disposed = true;
      for (const controller of requests) controller.abort();
      requests.clear();
    },
  };
}

module.exports = { createHyperclickProvider };
