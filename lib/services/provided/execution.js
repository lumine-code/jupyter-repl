const { cancelAutocomplete } = require("../consumed/suggestion-list");
const {
  captureEditorContext,
  filePathForEditor,
  kernelForEditor,
  hasSourceGrammar,
} = require("../../execution/execution-context");
const { createReceipt, refused } = require("../../execution/execution-receipt");

/** One explicit invocation contract for source, notebook, and session code. */
function provideJupyterExecution({ store, kernelManager, getAdapterServices, onDidRemoveAdapter }) {
  const pending = new Set();
  let active = true;
  const adapterRemoval = onDidRemoveAdapter?.((provider) => {
    for (const run of [...pending]) {
      if (run.adapterProvider === provider)
        run.finish({ status: "unavailable", reason: "notebook adapter provider retired" });
    }
  });
  return {
    async execute(request = {}) {
      if (!active) return refused("execution provider retired");
      const { item, editor, owner, signal, scope = "active", moveDown = false } = request;
      if (
        signal?.aborted ||
        owner?.isDestroyed?.() ||
        item?.isDestroyed?.() ||
        editor?.isDestroyed?.()
      )
        return refused("execution owner unavailable");
      if (request.session) {
        const session = request.session;
        const kernel = require("../../plugin-api/jupyter-kernel").getInternalKernel(session);
        if (
          !kernel ||
          session.isDestroyed() ||
          !store.runningKernels.includes(kernel) ||
          request.generation !== session.generation ||
          typeof request.code !== "string"
        )
          return refused("requested session is unavailable or changed");
        let run;
        run = createReceipt({ owner, signal, onSettled: () => pending.delete(run) });
        pending.add(run);
        const start = async () => {
          if (!active || !run.isAlive()) return;
          if (session.isDestroyed() || session.generation !== request.generation)
            return run.finish({ status: "unavailable", reason: "requested session changed" });
          run.sessionSubmitted = true;
          const outcome = await require("../../output/result").createKernelResultAsync(
            kernel,
            request.code,
            null,
            { signal: run.signal, expectedGeneration: request.generation },
          );
          run.finish(outcome);
        };
        void start().catch((error) => run.finish({ status: "error", error }));
        return run.receipt;
      }
      const adapters = getAdapterServices();
      const provider = item && adapters.find((service) => service.getAdapterForItem?.(item));
      const adapter = provider?.getAdapterForItem(item);
      if (adapter) {
        const targetOwner = adapter.getKernelOwner?.();
        if (owner && owner !== targetOwner) return refused("notebook owner changed");
        let run;
        run = createReceipt({
          owner: targetOwner || item,
          signal,
          onSettled: () => pending.delete(run),
        });
        pending.add(run);
        run.adapterProvider = provider;
        const integration = require("../../adapters/adapter-integration");
        const kernel = integration.getKernelForAdapter(adapter);
        const session = kernel?.getPluginWrapper?.();
        let expectedGeneration = session?.generation;
        const current = () =>
          active &&
          run.isAlive() &&
          getAdapterServices().includes(provider) &&
          !targetOwner?.isDestroyed?.() &&
          (!kernel || integration.getKernelForAdapter(adapter) === kernel);
        const start = async () => {
          if (!current())
            return run.finish({ status: "cancelled", reason: "notebook binding changed" });
          if (!request.autocompleteCancelled) {
            const targetEditor = request.targets?.length === 1 ? request.targets[0]?.editor : null;
            const suggestionEditor =
              editor ??
              targetEditor ??
              integration.captureAdapterKernelContext(adapters, adapter)?.editor;
            cancelAutocomplete(suggestionEditor);
          }
          if (request.clear) integration.clearAdapterResults(adapters, adapter);
          if (request.restart && kernel) {
            if (!(await kernel.restart()))
              return run.finish({ status: "unavailable", reason: "kernel restart failed" });
            expectedGeneration = session?.generation;
          }
          if (!current())
            return run.finish({ status: "cancelled", reason: "notebook binding changed" });
          if (session?.generation !== expectedGeneration)
            return run.finish({ status: "cancelled", reason: "kernel generation changed" });
          integration.runAdapterTargets(adapters, kernelManager, {
            scope,
            moveDown,
            adapter,
            adapterProvider: provider,
            targets: request.targets,
            expectedGeneration,
            isCurrent: current,
            onComplete: run.finish,
            signal: run.signal,
          });
        };
        void start().catch((error) => run.finish({ status: "error", error }));
        return run.receipt;
      }
      if (item && item !== editor) return refused("no adapter owns the item");
      if (!hasSourceGrammar(editor) || !Array.isArray(request.blocks) || !request.blocks.length)
        return refused("no executable source");
      const blocks = request.blocks
        .filter((block) => block?.cellType === "code" || block?.cellType === "markdown")
        .map((block) => ({ ...block }));
      try {
        require("../../execution/source-budget").assertLength(
          blocks.reduce((sum, block) => sum + (block.code?.length ?? 0), 0),
        );
      } catch (error) {
        return refused(error.message);
      }
      if (!blocks.length) return { accepted: true, done: Promise.resolve({ status: "ok" }) };
      const buffer = editor.getBuffer();
      let revision = buffer.getTextRevision();
      const captured = await captureEditorContext(store, editor, {
        grammar: request.grammar,
        signal,
      });
      if (
        !active ||
        !captured ||
        !captured.isCurrent() ||
        buffer.getTextRevision() !== revision ||
        captured.kernel?._destroyed ||
        captured.kernel?.destroyed
      )
        return refused("source context unavailable");
      let expectedKernel = captured.kernel;
      let session = expectedKernel?.getPluginWrapper?.();
      let expectedGeneration = session?.generation;
      let run;
      let grammarSubscription;
      run = createReceipt({
        owner: editor,
        signal,
        onSettled: () => {
          pending.delete(run);
          grammarSubscription?.dispose();
        },
      });
      grammarSubscription = editor.onDidChangeGrammar?.(() => {
        if (!hasSourceGrammar(editor))
          run.finish({ status: "cancelled", reason: "source grammar disabled" });
      });
      pending.add(run);
      const grammar = captured.grammar;
      const current = () =>
        active &&
        run.isAlive() &&
        captured.isCurrent() &&
        buffer.getTextRevision() === revision &&
        !expectedKernel?._destroyed &&
        !expectedKernel?.destroyed &&
        session?.generation === expectedGeneration &&
        kernelForEditor(editor, store, grammar) === expectedKernel;
      const dispatch = async (kernel, selected) => {
        if (!current()) return { status: "cancelled", success: false };
        const markers =
          store.markersMapping.get(editor.id) || store.newMarkerStore(editor.id, editor);
        const result = require("../../output/result");
        if (selected.length === 1) {
          const outcome = await result.createResultAsync(
            { editor, kernel, markers, isCurrent: current },
            { ...selected[0], signal: run.signal, expectedGeneration },
          );
          return outcome;
        }
        return result.createResultBatch(
          { editor, kernel, markers, expectedGeneration, isCurrent: current },
          selected.map((block) => ({ ...block, signal: run.signal })),
        );
      };
      const start = async () => {
        let kernel = captured.kernel;
        if (!request.autocompleteCancelled) cancelAutocomplete(editor);
        if (!current()) return run.finish({ status: "cancelled", reason: "source changed" });
        if (moveDown) {
          // Run-and-move can intentionally append a newline at EOF.
          require("../../code-manager").moveDown(editor, blocks.at(-1).row);
          revision = buffer.getTextRevision();
        }
        if (request.clear) {
          const markers = store.markersMapping.get(editor.id);
          require("../../output/result").clearResults({ kernel, markers });
        }
        if (request.restart && kernel) {
          if (!(await kernel.restart()))
            return run.finish({ status: "unavailable", reason: "kernel restart failed" });
          expectedGeneration = session?.generation;
        }
        if (!current()) return run.finish({ status: "cancelled", reason: "source changed" });
        const firstCode = blocks.findIndex((block) => block.cellType === "code");
        if (firstCode !== -1 && !kernel) {
          if (!grammar || !captured.filePath)
            return run.finish({ status: "unavailable", reason: "no kernel grammar" });
          if (firstCode > 0) {
            const leading = await dispatch(null, blocks.slice(0, firstCode));
            if (!leading.success) return run.finish(leading);
            if (!current()) return run.finish({ status: "cancelled", reason: "source changed" });
          }
          kernel = await kernelManager.startKernelFor(
            grammar,
            editor,
            filePathForEditor(editor),
            null,
            {
              signal: run.signal,
              isCurrent: current,
            },
          );
          if (!kernel)
            return run.finish({ status: "cancelled", reason: "kernel selection cancelled" });
          expectedKernel = kernel;
          session = kernel.getPluginWrapper?.();
          expectedGeneration = session?.generation;
          if (!current()) return run.finish({ status: "cancelled", reason: "source changed" });
          return run.finish(await dispatch(kernel, blocks.slice(firstCode)));
        }
        run.finish(await dispatch(kernel, blocks));
      };
      void start().catch((error) => run.finish({ status: "error", error }));
      return run.receipt;
    },
    dispose() {
      active = false;
      adapterRemoval?.dispose();
      for (const run of [...pending])
        if (!run.sessionSubmitted)
          run.finish({ status: "unavailable", reason: "provider retired" });
    },
  };
}

module.exports = { provideJupyterExecution };
