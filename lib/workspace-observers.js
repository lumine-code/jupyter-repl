const { CompositeDisposable, Disposable } = require("lumine");
const { filePathForEditor } = require("./execution/execution-context");
const { isMultilanguageGrammar, observeDebugSetting } = require("./utils");

function observeRuntime({
  store,
  isCurrent,
  disposeMcp,
  getKernelManager,
  warmMathJax,
  disposeMathJax,
}) {
  // One persistent worker serves every output view in this package generation.
  // Start it when a kernel arrives, while the kernel is still preparing output.
  const subscriptions = store.subscriptions;
  let mathJaxWarmed = false;
  const warm = () => {
    if (mathJaxWarmed || !isCurrent() || subscriptions.disposed) return;
    mathJaxWarmed = true;
    // Warm-up is speculative; a render handles a real failure or retries it.
    Promise.resolve()
      .then(() => {
        if (!isCurrent() || subscriptions.disposed) return;
        return warmMathJax();
      })
      .catch(() => {});
  };
  store.subscriptions.add(store.onDidAddKernel(warm), new Disposable(disposeMathJax));
  if (store.runningKernels.length > 0) warm();

  // The widget stylesheets are injected on the first widget render; this is
  // what takes them away again on deactivation.
  store.subscriptions.add(
    new Disposable(() => require("./components/result-view/widget-styles").disposeWidgetStyles()),
  );
  // The net under a teardown that never reached `deactivate` — a crashed
  // renderer being reloaded. A live zmq socket left for Node's environment
  // teardown makes zeromq fire callbacks into the dying environment, and libzmq
  // then aborts the whole renderer ("The editor has crashed"), so every kernel
  // connection is closed while JS can still run. An orderly unload deactivates
  // first, which destroys the kernels and leaves this loop nothing to do.
  store.subscriptions.add(
    lumine.window.onWillDestroy(() => {
      disposeMcp();
      // The UI goes first, and the order is load-bearing. Destroying a kernel
      // changes the current one, which the status bar answers with an
      // `etch.update` — and that only renders on the next animation frame, by
      // which time core's `destroy()` has run on past this emit and nulled
      // `lumine.workspace`. The queued render then reads `store.kernel`, which
      // asks `lumine.workspace.isTextEditor(...)`, and throws. Destroying the
      // component afterwards cannot undo it either: `etch.destroy` goes through
      // the same scheduler and never cancels an update already queued. Dropping
      // the subscriptions first means the update is never scheduled at all.
      store._activeItemKernelSubscription?.dispose();
      store._activeItemKernelSubscription = null;
      store.subscriptions.dispose();
      // `CompositeDisposable#add` is a silent no-op once disposed, and the
      // store outlives the window, so hand it a fresh one — see `Store#dispose`.
      store.subscriptions = new CompositeDisposable();

      // A transport still starting has no Kernel facade in runningKernels.
      // Its observers need the same immediate renderer-unload close path.
      getKernelManager()?.dispose(true);

      for (const kernel of store.runningKernels.slice()) {
        try {
          // Unload teardown: observers close immediately — nothing will run
          // later to self-close them, and one left armed aborts the renderer.
          kernel.destroy(true);
        } catch (error) {
          console.error("[jupyter-repl] Error destroying kernel on unload:", error);
        }
      }
    }),
  );
  let skipLanguageMappingsChange = false;
  store.subscriptions.add(
    lumine.config.onDidChange("jupyter-repl.languageMappings", ({ oldValue }) => {
      if (skipLanguageMappingsChange) {
        skipLanguageMappingsChange = false;
        return;
      }

      if (store.runningKernels.length !== 0) {
        skipLanguageMappingsChange = true;
        lumine.config.set("jupyter-repl.languageMappings", oldValue);
        lumine.notifications.addError("jupyter-repl", {
          description: "`languageMappings` cannot be updated while kernels are running",
          dismissable: false,
        });
      }
    }),
  );
}

function observeEditors({ store, isCurrent, onKernelChanged, ensureResultContextMenu }) {
  // Only a committed binding can give a pane editor the kernel keymap.
  // Notebook adapters can register a provisional mapping before startup.
  const markedEditors = new Map();
  let running = new Set(store.runningKernels);
  function isLive(binding) {
    if (!(binding instanceof Map)) return running.has(binding);
    for (const [name, kernel] of binding) {
      if (running.has(kernel) && kernel.grammar?.name === name) return true;
    }
    return false;
  }

  function mark(editor) {
    if (markedEditors.has(editor) || editor.isDestroyed()) return;
    const element = editor.element;
    markedEditors.set(editor, element);
    element.classList.add("jupyter-kernel");
  }

  function unmark(editor) {
    markedEditors.get(editor)?.classList.remove("jupyter-kernel");
    markedEditors.delete(editor);
  }

  function updateEditorKernelClass(editor) {
    if (!isCurrent() || editor.isDestroyed()) return;
    if (running.size && isLive(store.kernelMapping.get(filePathForEditor(editor)))) mark(editor);
    else unmark(editor);
  }

  function updateEditorKernelClasses() {
    if (!isCurrent()) return;
    running = new Set(store.runningKernels);
    const stale = new Set(markedEditors.keys());
    for (const [file, binding] of store.kernelMapping) {
      if (!isLive(binding)) continue;
      const unsaved = /^Unsaved Editor (\d+)$/.exec(file);
      if (unsaved) {
        const editor = lumine.workspace.getTextEditorForId(unsaved[1]);
        if (editor && !editor.getPath()) {
          stale.delete(editor);
          mark(editor);
        }
      } else {
        for (const editor of lumine.workspace.getTextEditorsForPath(file, { exact: true })) {
          stale.delete(editor);
          mark(editor);
        }
      }
    }
    for (const editor of stale) unmark(editor);
  }

  // The store keeps the last source editor when focus moves to a panel.
  // Cursor work belongs only to the current visit to that editor.
  const subscriptions = store.subscriptions;
  let cursor;
  let activeEditor;
  function trackCursor(editor) {
    cursor?.dispose();
    cursor = null;
    activeEditor = editor;
    if (!editor || editor.isDestroyed() || !isMultilanguageGrammar(editor.getGrammar())) return;
    let timer;
    const binding = new CompositeDisposable(new Disposable(() => clearTimeout(timer)));
    cursor = binding;
    const current = () =>
      !binding.disposed && isCurrent() && store.editor === editor && !editor.isDestroyed();
    binding.add(
      editor.onDidChangeCursorBufferPosition(() => {
        if (!current()) return;
        clearTimeout(timer);
        timer = setTimeout(() => {
          if (current()) store.setGrammar(editor);
        }, 75);
      }),
    );
  }

  subscriptions.add(
    new Disposable(() => trackCursor(null)),
    // Saving an untitled file can remap its kernel while the editor
    // observer is still visiting the initial set of open tabs.
    store.onDidChangeKernels(updateEditorKernelClasses),
    // Track only the center container, so activating a dock (e.g. tree-view)
    // does not clear the external kernel context of a notebook pane item.
    lumine.workspace.getCenter().onDidChangeActivePaneItem((item) => {
      store.updateActivePaneItem(item);
    }),
    lumine.workspace.observeActiveTextEditor((editor) => {
      if (subscriptions.disposed || !isCurrent()) return;
      trackCursor(editor);
      // Keep the last source editor as the active context when focus moves to a
      // non-editor center item (e.g. the jupyter-explorer pane). Otherwise the
      // active editor (and therefore store.kernel) would become null and panels
      // like jupyter-variables / jupyter-explorer would lose the running kernel.
      if (editor) {
        store.updateEditor(editor);
        if (store.globalMode) updateEditorKernelClass(editor);
      }
    }),
  );
  store.subscriptions.add(
    lumine.workspace.observeTextEditors((editor) => {
      const editorSubscriptions = new CompositeDisposable();
      editorSubscriptions.add(
        editor.onDidChangeGrammar(() => {
          if (editorSubscriptions.disposed || !isCurrent()) return;
          if (activeEditor === editor) trackCursor(editor);
          if (store.editor === editor) store.setGrammar(editor);
        }),
      );

      editorSubscriptions.add(
        editor.onDidDestroy(() => {
          if (activeEditor === editor) trackCursor(null);
          unmark(editor);
          editorSubscriptions.dispose();
          store.subscriptions.remove(editorSubscriptions);
          // We keep the last editor sticky (see observeActiveTextEditor), so when
          // that editor is destroyed fall back to the current active editor to
          // avoid holding a stale reference.
          if (store.editor === editor) {
            store.updateEditor(lumine.workspace.getActiveTextEditor() || null);
          }
        }),
      );
      editorSubscriptions.add(
        editor.onDidChangeTitle(() => {
          if (store.editor === editor) store.forceEditorUpdate();
        }),
      );
      // Apply the `jupyter-kernel` class to this editor in case its file already
      // has a running kernel (e.g. reopened in a new pane), and keep it current
      // when the editor's path changes on save.
      updateEditorKernelClass(editor);
      editorSubscriptions.add(editor.onDidChangePath(() => updateEditorKernelClass(editor)));

      store.subscriptions.add(editorSubscriptions);
    }),
  );
  store.subscriptions.add(store.onDidChangeCurrentKernel(onKernelChanged));

  // Result bubbles are not part of the bootstrap surface. Register their
  // context menu after the activation batch, when the result-view modules are
  // actually allowed to enter the module cache without charging this package.
  queueMicrotask(() => {
    if (!isCurrent() || store.subscriptions.disposed) return;
    store.subscriptions.add(observeDebugSetting());
    const disposable = ensureResultContextMenu();
    store.subscriptions.add(disposable);
  });
  return new Disposable(() => {
    for (const editor of markedEditors.keys()) unmark(editor);
  });
}

module.exports = { observeRuntime, observeEditors };
