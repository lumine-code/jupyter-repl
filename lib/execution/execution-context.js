function filePathForEditor(editor, path = editor?.getPath()) {
  return editor ? path || `Unsaved Editor ${editor.id}` : null;
}

function hasSourceGrammar(editor) {
  return Boolean(
    editor && !editor.isDestroyed?.() && editor.getGrammar?.() !== lumine.grammars.nullGrammar,
  );
}

function isPaneEditor(editor) {
  return (
    editor.id != null &&
    !editor.isJupyterNotebookSourceEditor &&
    lumine.workspace.getTextEditorForId(editor.id) === editor &&
    lumine.textEditors?.roleFor?.(editor) !== "fragment"
  );
}

// A pane editor owns its own session. An expression field, notebook cell or
// backing source inherits the session of its enclosing document instead.
function hostItemForEditor(editor) {
  if (editor.isDestroyed?.() || isPaneEditor(editor)) return null;
  const element = editor.element || editor.getElement?.();
  if (!element && !editor.isJupyterNotebookSourceEditor) return null;
  const owns = (item) => {
    if (!item || item === editor || item.isDestroyed?.()) return false;
    if (
      editor.isJupyterNotebookSourceEditor &&
      (item.getSourceEditor?.() === editor || item.sourceEditor === editor)
    )
      return true;
    const root = item.getElement?.() || item.element;
    return element && root?.contains?.(element);
  };
  if (element?.isConnected) {
    const { item } = lumine.workspace.resolveCommandContext(element);
    if (owns(item)) return item;
  }
  // An inactive notebook's source or fragment can be outside the live DOM.
  return lumine.workspace.getPaneItems().find(owns) ?? null;
}

// Resolve a requested editor independently of the sticky editor used by docks.
// Only the current editor in its own pane inherits the pane's kernel contract.
function kernelForEditor(editor, store = require("../store"), grammar, filePath) {
  if (!hasSourceGrammar(editor)) return null;
  if (
    editor === store.editor &&
    (!store.activePaneItem || store.activePaneItem === editor) &&
    (grammar === undefined || grammar === store.grammar)
  ) {
    return store.kernel || null;
  }
  grammar ??= store.getEmbeddedGrammar(editor);
  filePath ??= filePathForEditor(editor);
  if (!grammar || !filePath) return null;
  if (store.globalMode) {
    const { grammarToLanguage } = require("../utils");
    const language = grammarToLanguage(grammar);
    return (
      store.runningKernels.find((kernel) => grammarToLanguage(kernel.grammar) === language) || null
    );
  }
  const mapping = store.kernelMapping.get(filePath);
  return mapping instanceof Map ? mapping.get(grammar.name) || null : mapping || null;
}

async function captureEditorContext(
  store,
  editor,
  { grammar: requestedGrammar, signal, trackSelections = false } = {},
) {
  if (signal?.aborted || !hasSourceGrammar(editor)) return null;
  const sourceGrammar = editor.getGrammar?.();
  let boundPath = editor.getPath();
  const filePath = filePathForEditor(editor, boundPath);
  const buffer = editor.getBuffer?.();
  let pathRevision = buffer?.getPathRevision?.();
  const mode = buffer?.getLanguageMode();
  const resolveScopes =
    !requestedGrammar &&
    mode?.asynchronousSyntax &&
    require("../utils").isMultilanguageGrammar(sourceGrammar);
  const currentSelections =
    resolveScopes || trackSelections ? editor.captureSelectionState() : null;
  const revision = currentSelections ? buffer.getTextRevision() : null;
  const sourceCurrent = () =>
    !signal?.aborted &&
    !editor.isDestroyed?.() &&
    editor.getBuffer?.() === buffer &&
    editor.getGrammar?.() === sourceGrammar &&
    buffer?.getLanguageMode() === mode &&
    (revision === null || buffer.getTextRevision() === revision);
  let grammar = requestedGrammar;
  let syntaxToken;
  if (resolveScopes) {
    // The head determines the embedded language, even when reversing a
    // selection leaves its ordered start and end coordinates unchanged.
    const position = editor.getCursorBufferPosition().copy();
    const descriptors = await editor.getScopeDescriptorsForBufferPositions([position], { signal });
    if (
      !descriptors ||
      !sourceCurrent() ||
      editor.getPath() !== boundPath ||
      buffer.getPathRevision() !== pathRevision ||
      !currentSelections()
    )
      return null;
    const scopes = descriptors[0].getScopesArray();
    const embedded = scopes.find((scope, index) => index > 0 && scope.startsWith("source."));
    grammar =
      (embedded && lumine.grammars.grammarForScopeName(embedded.replace(".embedded", ""))) ||
      sourceGrammar;
    syntaxToken = buffer.getSyntaxSnapshotToken();
    if (syntaxToken == null) return null;
  } else {
    grammar ??= store.getEmbeddedGrammar(editor);
    if (!sourceCurrent()) return null;
  }
  const kernel = kernelForEditor(editor, store, grammar, filePath);
  const session = trackSelections ? kernel?.getPluginWrapper?.() : null;
  const generation = session?.generation;
  // An untitled source may acquire its first path before kernel selection.
  // A sticky kernel can otherwise hide a switch to an entirely different file.
  const isCurrent = () => {
    if (!sourceCurrent() || session?.generation !== generation) return false;
    const path = editor.getPath();
    const revision = buffer?.getPathRevision?.();
    if (!boundPath && path && !kernel && !resolveScopes) {
      if (revision !== pathRevision && revision !== pathRevision + 1) return false;
      boundPath = path;
      pathRevision = revision;
    }
    return (
      path === boundPath &&
      revision === pathRevision &&
      (!resolveScopes || buffer.getSyntaxSnapshotToken() === syntaxToken)
    );
  };
  return {
    editor,
    grammar,
    filePath,
    kernel,
    markers: store.markersMapping.get(editor.id) || null,
    // A prepared command still belongs to these selections. Once the service
    // accepts explicit blocks, its kernel and source outlive cursor movement.
    isCurrent: trackSelections ? () => isCurrent() && currentSelections() : isCurrent,
  };
}

module.exports = {
  filePathForEditor,
  kernelForEditor,
  captureEditorContext,
  hasSourceGrammar,
  isPaneEditor,
  hostItemForEditor,
};
