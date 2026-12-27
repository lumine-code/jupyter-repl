const { captureEditorContext, kernelForEditor, hasSourceGrammar } = require("./execution-context");
const { captureCommandAdapter } = require("../adapters/adapter-command-context");
const { cancelAutocomplete } = require("../services/consumed/suggestion-list");
const { terminateEditorPendingState } = require("../utils");

// A command owns its editor, kernel and cursor range before it starts waiting.
// The workspace's active context remains free to change while that work runs.
function createRunCommands({
  store,
  getExecution,
  getCellsService,
  getIntegration,
  getAdapters,
  isCurrent,
}) {
  async function commandContext(event, autocompleteCancelled = false) {
    const targetEditor = lumine.workspace.getTextEditorForElement(event?.target, {
      includeMini: false,
    });
    const invokingEditor = targetEditor ?? event?.context?.embeddedEditor ?? event?.context?.editor;
    const editor =
      invokingEditor ??
      (event?.context
        ? null
        : (lumine.workspace.getFocusedTextEditor({ includeMini: false }) ?? store.editor));
    if (editor && !hasSourceGrammar(editor)) return { context: null, adapterScope: null };
    terminateEditorPendingState(editor);
    const adapterScope = captureCommandAdapter(
      getAdapters,
      getIntegration(),
      targetEditor,
      event?.context ? (event.context.documentItem ?? null) : undefined,
    );
    if (adapterScope?.unowned) {
      lumine.notifications.addWarning("No notebook adapter owns the target editor.");
      return { context: null, adapterScope: null };
    }
    if (!autocompleteCancelled)
      cancelAutocomplete(invokingEditor ?? (adapterScope ? adapterScope.context.editor : editor));
    const context = adapterScope
      ? null
      : await captureEditorContext(store, editor, { trackSelections: true });
    return { context, adapterScope };
  }

  function current(context) {
    return Boolean(
      context &&
      isCurrent() &&
      context.isCurrent() &&
      kernelForEditor(context.editor, store, context.grammar) === context.kernel &&
      !context.kernel?._destroyed &&
      !context.kernel?.destroyed,
    );
  }

  function adapterRun(scope, moveDown, adapterScope) {
    if (!adapterScope) return null;
    const adapter = adapterScope.context.adapter;
    const targets = getIntegration().prepareAdapterTargets(
      adapter,
      scope,
      scope === "editor" && moveDown,
    );
    return getExecution().execute({
      item: adapter.getPaneItem(),
      owner: adapter.getKernelOwner(),
      targets,
      scope,
      moveDown: scope !== "editor" && moveDown,
      autocompleteCancelled: true,
    });
  }

  async function run(moveDown = false, event = null) {
    const { context, adapterScope } = await commandContext(event);
    const notebook = adapterRun("editor", moveDown, adapterScope);
    if (notebook) return notebook;
    if (!current(context)) return;
    const blocks = await require("./run-source").selectionBlocks(
      context.editor,
      getCellsService,
      context,
    );
    if (!current(context) || !blocks.length) return;
    return getExecution().execute({
      editor: context.editor,
      grammar: context.grammar,
      blocks,
      moveDown,
      autocompleteCancelled: true,
    });
  }

  async function runNext(event) {
    const { context, adapterScope } = await commandContext(event);
    const notebook = adapterContextFor(adapterScope);
    const adapter = notebook?.adapter;
    const target = adapter?.getRunTarget?.(adapter.getActiveTargetId());
    const editor = adapterScope ? target?.editor : context?.editor;
    if (!hasSourceGrammar(editor) || (target?.type && target.type !== "code")) return;
    if (!notebook && !current(context)) return;

    const sourceCurrent = require("lumine").SourceRequest.capture(editor);
    const analysis = context ?? {
      kernel: notebook.kernel,
      isCurrent: editor.captureSelectionState(),
    };
    const plan = await require("./run-source").nextBlock(editor, getCellsService, analysis, {
      notebook: Boolean(notebook),
    });
    if (!plan || !sourceCurrent() || !analysis.isCurrent()) return;
    if (notebook) {
      if (
        !adapterCurrent(notebook, adapterScope) ||
        adapter.getRunTarget(target.id)?.editor !== editor
      )
        return;
    } else if (!current(context)) return;

    require("../source-analysis/cursor-motion").moveToRow(editor, plan.row);
    if (!plan.blocks.length || !sourceCurrent() || !isCurrent()) return;
    if (!notebook) {
      // Resolve embedded grammars at the destination, after moving the cursor.
      return getExecution().execute({ editor, blocks: plan.blocks, autocompleteCancelled: true });
    }
    const { inlineTarget } = require("./source-budget");
    return getExecution().execute({
      item: adapter.getPaneItem(),
      owner: notebook.owner,
      scope: "editor",
      targets: plan.blocks.map((block) => inlineTarget(target, block)),
      autocompleteCancelled: true,
    });
  }

  function rangeFor(context, scope) {
    const row = context.editor.getCursorBufferPosition().row;
    const last = context.editor.getLastBufferRow();
    return [scope === "below" ? row : 0, scope === "above" ? row : last];
  }

  function adapterContextFor(adapterScope) {
    if (!adapterScope) return null;
    const integration = getIntegration();
    const context = integration.captureAdapterKernelContext(adapterScope.services());
    return context
      ? { ...context, kernel: integration.getKernelForAdapter(context.adapter) }
      : null;
  }

  function adapterCurrent(context, adapterScope) {
    const active = getIntegration().captureAdapterKernelContext(adapterScope.services());
    return Boolean(
      isCurrent() &&
      active &&
      active.owner === context.owner &&
      active.integrationGeneration === context.integrationGeneration &&
      getIntegration().getKernelForAdapter(active.adapter) === context.kernel &&
      !context.owner?.isDestroyed?.() &&
      !context.kernel?._destroyed &&
      !context.kernel?.destroyed,
    );
  }

  async function runRange(context, scope, restart = false) {
    if (!current(context)) return;
    const blocks = await require("./run-source").inlineBlocks(
      context.editor,
      ...rangeFor(context, scope),
      getCellsService,
      context,
    );
    if (!current(context)) return;
    return getExecution().execute({
      editor: context.editor,
      grammar: context.grammar,
      blocks,
      restart,
      clear: restart,
      autocompleteCancelled: true,
    });
  }

  async function runInline(scope, event = null, autocompleteCancelled = false) {
    const { context, adapterScope } = await commandContext(event, autocompleteCancelled);
    const notebook = adapterRun(scope, false, adapterScope);
    if (notebook) return notebook;
    return runRange(context, scope);
  }

  async function recalculate(scope, event = null) {
    const { context, adapterScope } = await commandContext(event);
    if (adapterScope) {
      const adapter = adapterScope.context.adapter;
      const targets = getIntegration().prepareAdapterTargets(adapter, scope);
      return getExecution().execute({
        item: adapter.getPaneItem(),
        owner: adapter.getKernelOwner(),
        targets,
        scope,
        restart: true,
        clear: true,
        autocompleteCancelled: true,
      });
    }
    return runRange(context, scope, true);
  }

  async function clearResults(event = null) {
    const { context, adapterScope } = await commandContext(event, true);
    if (adapterScope && getIntegration().clearAdapterResults(adapterScope.services())) return;
    if (current(context)) require("../output/result").clearResults(context);
  }

  async function clearAndRestart(event = null) {
    const { context, adapterScope } = await commandContext(event);
    const adapterContext = adapterContextFor(adapterScope);
    if (adapterContext) {
      if (!adapterCurrent(adapterContext, adapterScope)) return;
      getIntegration().clearAdapterResults(adapterScope.services());
      return adapterContext.kernel?.restart();
    }
    if (!current(context)) return;
    require("../output/result").clearResults(context);
    return context.kernel?.restart();
  }

  return {
    run,
    runNext,
    clearResults,
    clearAndRestart,
    runAllInline: (event, cancelled) => runInline("all", event, cancelled),
    runAllAboveInline: (event, cancelled) => runInline("above", event, cancelled),
    runAllBelowInline: (event) => runInline("below", event),
    recalculateAllInline: (event) => recalculate("all", event),
    recalculateAllAboveInline: (event) => recalculate("above", event),
  };
}

module.exports = { createRunCommands };
