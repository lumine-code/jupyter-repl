const fs = require("node:fs/promises");
const path = require("node:path");
const { CompositeDisposable, SourceRequest, waitWithSignal } = require("lumine");
const runtimeSource = require("../../execution/runtime-source");
const { sourceLimit } = require("../../execution/source-budget");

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
  const container = sourcePane?.getContainer();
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
  const requests = new CompositeDisposable();
  const resolve = async (kernel, source, isCurrent, presentation, signal) => {
    const frame = { ...source, sourceLine: source.source?.split(/\r?\n/)[0], isCurrent };
    const services = getAdapterServices();
    if (services.length) {
      for (const item of lumine.workspace.getPaneItems()) {
        for (const service of services) {
          const link = service.getAdapterForItem?.(item)?.resolveSourceFrame?.(frame, kernel);
          if (link) return link;
        }
      }
    }
    // Executing a notebook also captures its fragment editor in the ordinary
    // REPL path. Its adapter must reveal the cell before that fallback can
    // mistake the fragment for an independent workspace pane.
    const inline = require("../../traceback/traceback-context").resolveSourceFrame(kernel, frame);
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
    const stat = await fs.stat(source.filename);
    if (signal.aborted || !stat.isFile() || !isCurrent()) return null;
    const [opened] = lumine.workspace.getTextEditorsForPath(source.filename, { exact: true });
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
  const lookup = async (editor, range, { signal: caller, presentation } = {}) => {
    if (requests.disposed || caller?.aborted || !pythonEditor(editor)) return null;
    const kernel = getKernelForEditor(editor);
    if (!ready(kernel)) return null;
    const generation = kernel.generation;
    const role = lumine.textEditors.roleFor?.(editor);
    const grammar = editor.getGrammar();
    const request = new SourceRequest(editor, requests);
    const sessionEvents = new CompositeDisposable(
      kernel.onDidChangeGeneration(() => request.dispose()),
      kernel.onDidChangeConnectionState((state) => {
        if (state !== "ready") request.dispose();
      }),
    );
    const signal = caller ? AbortSignal.any([request.signal, caller]) : request.signal;
    const wait = (task) => waitWithSignal(task, signal);
    let sourceSelection = null;
    let projection = null;
    // A cached suggestion outlives the hover request. Keep its source identity
    // for the next click without retaining subscriptions or an entire snapshot.
    const current = () =>
      !requests.disposed &&
      request.matchesSource() &&
      getKernelForEditor(editor) === kernel &&
      kernel.generation === generation &&
      !kernel.isDestroyed() &&
      kernel.connectionState === "ready" &&
      lumine.textEditors.roleFor?.(editor) === role &&
      (!sourceSelection ||
        (getIPythonSourceSelection() === sourceSelection && projection?.isCurrent()));
    const pending = () => !signal.aborted && current();
    try {
      // analyzeSyntax owns syntax settlement, including shared parser readiness.
      const expression = await wait(
        editor.analyzeSyntax(
          require.resolve("../../source-analysis/hyperclick"),
          "expression",
          { range, maxSourceUnits: sourceLimit() },
          { signal },
        ),
      );
      if (!expression || !pending() || !ready(kernel)) return null;
      if (grammar.scopeName === "source.python.ipy" && role !== "fragment") {
        sourceSelection = getIPythonSourceSelection();
        if (!sourceSelection) return null;
        projection = await wait(sourceSelection.service.project(editor, { signal }));
        if (!pending() || !projection.isPythonRange(range)) return null;
      }
      const source = await wait(
        runtimeSource.queryRuntimeSource(kernel, expression, { signal, isCurrent: pending }),
      );
      if (!source || !pending()) return null;
      const link = await wait(
        resolve(kernel, { ...source, generation }, current, presentation, signal),
      );
      return link && pending() ? { link, current } : null;
    } catch {
      return null;
    } finally {
      sessionEvents.dispose();
      request.dispose();
    }
  };
  return {
    priority: 5,
    providerName: "jupyter-repl",
    disableForSelector:
      ".comment, .string, .constant.numeric, .keyword, .storage, .variable.parameter",
    async getSuggestionForWord(editor, _text, range, { signal } = {}) {
      const found = await lookup(editor, range, { signal });
      if (!found || signal?.aborted) return;
      const { current } = found;
      return {
        range,
        async callback() {
          if (!current()) return;
          const presentation = capturePresentation(editor);
          try {
            // Names can be rebound by another client, including a silent run.
            // Resolve again on click rather than reuse the hover's target.
            const fresh = await lookup(editor, range, { presentation });
            if (fresh && current()) return await fresh.link.open();
          } finally {
            presentation?.activation.dispose();
          }
        },
      };
    },
    dispose() {
      requests.dispose();
    },
  };
}

module.exports = { createHyperclickProvider };
