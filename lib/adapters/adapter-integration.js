const store = require("../store");
const AdapterDocumentRegistry = require("./adapter-document-registry");
const AdapterKernelBinding = require("./adapter-kernel-binding");
const AdapterTargetExecution = require("./adapter-target-execution");

let binding, execution;
const documents = new AdapterDocumentRegistry({
  store,
  workspace: () => lumine.workspace,
  getKernelGrammar: (adapter, kernelSpec) => binding.getAdapterKernelGrammar(adapter, kernelSpec),
  onDocumentClosed: ({ owner, key, kernel }) => {
    execution.cancelOwnerTargets(owner, null, "notebook closed");
    store.removeKernelKey(key);
    if (kernel && store.getFilesForKernel(kernel).length === 0)
      binding.disposeUnboundKernel(kernel);
  },
});
binding = new AdapterKernelBinding({
  store,
  documents,
  hasRunningTargets: (owner) => execution.hasRunningTargets(owner),
  cancelTargets: (...args) => execution.cancelAdapterTargets(...args),
  notifications: () => lumine.notifications,
  autoPickerEnabled: () => lumine.config.get("jupyter-repl.autoKernelPicker"),
  plainTextGrammar: () =>
    lumine.grammars.grammarForScopeName("text.plain") || lumine.grammars.nullGrammar,
  loadKernelPicker: () => require("../kernels/kernel-picker"),
  windowForContext: (context) =>
    context.window ??
    lumine.workspace.getWindowForElement(
      context.paneItem?.element ?? context.editor?.getElement?.(),
    ) ??
    lumine.workspace.getMainWindow(),
});
execution = new AdapterTargetExecution({
  store,
  documents,
  checkForKernel: (...args) => binding.checkForAdapterKernel(...args),
  getKernelForAdapter: (adapter) => binding.getKernelForAdapter(adapter),
  notifications: () => lumine.notifications,
});

function disposeAdapterIntegration() {
  // Invalidate contexts before picker/cancellation callbacks can resume work.
  documents.deactivate();
  const picker = binding.detachPicker();
  const observers = documents.detachObservers();
  const running = execution.detachRunning();
  const pending = binding.detachPending();
  const markers = execution.detachMarkers();
  // Every old resource has lost its registry entry before external disposal
  // can reactivate the integration and create resources for a new generation.
  binding.disposePicker(picker);
  documents.disposeObservers(observers);
  execution.cancelAll(running);
  binding.clearPending(pending);
  execution.clearMarkers(markers);
}

module.exports = {
  prepareAdapterTargets(adapter, scope, moveDown = false) {
    return scope === "editor"
      ? execution.getEditorRunTargets(adapter, moveDown)
      : execution.getRunTargets(adapter, scope);
  },
  runAdapterTargets: execution.runAdapterTargets.bind(execution),
  cancelProviderTargets: execution.cancelProviderTargets.bind(execution),
  startAdapterKernel: binding.startAdapterKernel.bind(binding),
  handleAdapterKernelCommand: binding.handleAdapterKernelCommand.bind(binding),
  signalAdapterKernel: binding.signalAdapterKernel.bind(binding),
  clearAdapterResults: execution.clearAdapterResults.bind(execution),
  getAdapterFocusedEditor: execution.getAdapterFocusedEditor.bind(execution),
  captureAdapterKernelContext: documents.captureAdapterKernelContext.bind(documents),
  bindAdapterKernel: binding.bindAdapterKernel.bind(binding),
  canChangeAdapterKernel: binding.canChangeAdapterKernel.bind(binding),
  disposeAdapterIntegration,
  activateAdapterIntegration: documents.activate.bind(documents),
  getKernelForAdapter: binding.getKernelForAdapter.bind(binding),
  peekKernelForItem: documents.peekKernelForItem.bind(documents),
  bindExistingAdapterKernel: binding.bindExistingAdapterKernel.bind(binding),
  runExplicitAdapterTarget: execution.runExplicitAdapterTarget.bind(execution),
};
