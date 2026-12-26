const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("adapter command ownership", () => {
  let capture, panes, activePane, liveProviders, provider, integration, allTargets;

  function pane(id, owner = { id, isDestroyed: () => false }) {
    const element = document.createElement("div");
    const item = {
      owner,
      element,
      targets: new Map(),
      activeId: `${id}-first`,
      getElement: () => element,
      isDestroyed: () => item.destroyed === true,
      getSourceEditor: () => item.source,
    };
    for (const name of ["first", "second"]) {
      const cell = document.createElement("div");
      const targetId = `${id}-${name}`;
      cell.setAttribute("data-cell-id", targetId);
      const editor = { element: document.createElement("div"), fragment: true };
      cell.appendChild(editor.element);
      element.appendChild(cell);
      item.targets.set(targetId, { id: targetId, editor });
    }
    item.source = {
      element: document.createElement("div"),
      isJupyterNotebookSourceEditor: true,
    };
    element.appendChild(item.source.element);
    return item;
  }

  function adapterFor(item) {
    if (!panes.includes(item) || item.isDestroyed()) return null;
    return {
      getPaneItem: () => item,
      getKernelOwner: () => item.owner,
      getElement: () => item.element,
      getActiveTargetId: () => item.activeId,
      getKernelTarget: (id = item.activeId) => item.targets.get(id) || null,
      getRunTarget: (id) => item.targets.get(id) || null,
      getRunTargetIds: () => [...item.targets.keys()],
      getRunTargets: (scope) => {
        if (scope === "all") allTargets();
        return scope === "active"
          ? [item.targets.get(item.activeId)].filter(Boolean)
          : [...item.targets.values()];
      },
    };
  }

  function newProvider(t) {
    return {
      getActiveAdapter: t.mock.fn(() => adapterFor(activePane)),
      getAdapterForItem: t.mock.fn(adapterFor),
    };
  }

  const getAdapters = () => liveProviders;
  const shim = (scope) => scope.services()[0];

  beforeEach((t) => {
    ({ captureCommandAdapter: capture } = require("../../lib/adapter-command-context"));
    allTargets = t.mock.fn();
    panes = [pane("a"), pane("b")];
    activePane = panes[1];
    provider = newProvider(t);
    liveProviders = [provider];
    t.mock.method(lumine.workspace, "getPaneItems", () => panes);
    t.mock.method(lumine.textEditors, "roleFor", (editor) =>
      editor.fragment ? "fragment" : "file",
    );
    integration = {
      captureAdapterKernelContext(services, explicit = null) {
        const adapter =
          explicit || services.map((entry) => entry.getActiveAdapter?.()).find(Boolean);
        if (!adapter) return null;
        const target = adapter.getKernelTarget?.(adapter.getActiveTargetId?.());
        return {
          adapter,
          paneItem: adapter.getPaneItem(),
          owner: adapter.getKernelOwner(),
          target,
          editor: target?.editor || null,
          integrationGeneration: 1,
        };
      },
    };
  });

  it("retains the real live services getter for menu dispatch", () => {
    const scope = capture(getAdapters, integration, null);
    assert.equal(scope.services, getAdapters);
    assert.equal(scope.context.owner, panes[1].owner);
    activePane = panes[0];
    assert.equal(integration.captureAdapterKernelContext(scope.services()).owner, panes[0].owner);
  });

  it("routes a nonactive notebook's target instead of the active notebook", () => {
    const editor = panes[0].targets.get("a-first").editor;
    const scope = capture(getAdapters, integration, editor);

    assert.equal(scope.context.owner, panes[0].owner);
    assert.equal(scope.context.editor, editor);
    assert.equal(shim(scope).getActiveAdapter().getPaneItem(), panes[0]);
    assert.equal(allTargets.mock.callCount(), 0);
  });

  it("uses the captured notebook in command mode without consulting the active notebook", () => {
    const scope = capture(getAdapters, integration, null, panes[0]);
    assert.equal(scope.context.owner, panes[0].owner);
    assert.equal(shim(scope).getActiveAdapter().getPaneItem(), panes[0]);
    assert.equal(provider.getActiveAdapter.mock.callCount(), 0);
    assert.equal(allTargets.mock.callCount(), 0);
  });

  it("does not substitute the global notebook for an explicitly empty document context", () => {
    assert.equal(capture(getAdapters, integration, null, null), null);
    assert.equal(provider.getActiveAdapter.mock.callCount(), 0);
  });

  it("uses the addressed cell without changing the notebook's active cell", () => {
    activePane = panes[0];
    const editor = activePane.targets.get("a-second").editor;
    const scope = capture(getAdapters, integration, editor);
    const selected = shim(scope).getActiveAdapter();

    assert.equal(scope.context.target.id, "a-second");
    assert.equal(selected.getActiveTargetId(), "a-second");
    assert.equal(selected.getKernelTarget().editor, editor);
    assert.deepEqual(
      selected.getRunTargets("active").map((target) => target.id),
      ["a-second"],
    );
    assert.deepEqual(
      selected.getRunTargets("above").map((target) => target.id),
      ["a-first"],
    );
    assert.equal(activePane.activeId, "a-first");
    assert.equal(allTargets.mock.callCount(), 0);
  });

  it("recognizes the backing JSON editor and retains the adapter's active defaults", () => {
    const scope = capture(getAdapters, integration, panes[0].source);

    assert.equal(scope.context.owner, panes[0].owner);
    assert.equal(scope.context.target.id, "a-first");
    assert.equal(shim(scope).getActiveAdapter().getActiveTargetId(), "a-first");
    assert.equal(allTargets.mock.callCount(), 0);
  });

  it("does not use a fragment role as proof of notebook ownership", () => {
    const foreign = { element: document.createElement("div"), fragment: true };

    assert.deepEqual(capture(getAdapters, integration, foreign), { unowned: true });
    assert.equal(allTargets.mock.callCount(), 0);
  });

  it("leaves an ordinary unowned editor on the text execution path", () => {
    const foreign = { element: document.createElement("div") };

    assert.equal(capture(getAdapters, integration, foreign), null);
  });

  it("checks only the addressed pane editor when the active notebook does not own it", (t) => {
    const ordinary = { id: 501, element: document.createElement("div") };
    t.mock.method(lumine.workspace, "getTextEditorForId", () => ordinary);
    assert.equal(capture(getAdapters, integration, ordinary), null);
    assert.equal(lumine.workspace.getPaneItems.mock.callCount(), 0);
    assert.deepEqual(
      provider.getAdapterForItem.mock.calls.map((call) => call.arguments),
      [[ordinary]],
    );
  });

  it("revokes detached providers and reaches a replacement only through the live getter", (t) => {
    const scope = capture(getAdapters, integration, panes[0].targets.get("a-first").editor);
    const originalActiveCalls = provider.getActiveAdapter.mock.callCount();
    const originalItemCalls = provider.getAdapterForItem.mock.callCount();
    liveProviders = [];

    assert.equal(shim(scope).getActiveAdapter(), null);
    assert.equal(shim(scope).getAdapterForItem(panes[0]), null);
    const replacement = newProvider(t);
    liveProviders = [replacement];
    assert.equal(shim(scope).getActiveAdapter().getKernelOwner(), panes[0].owner);
    assert.ok(replacement.getAdapterForItem.mock.callCount() > 0);
    assert.equal(provider.getActiveAdapter.mock.callCount(), originalActiveCalls);
    assert.equal(provider.getAdapterForItem.mock.callCount(), originalItemCalls);
  });

  it("rehydrates a stable target in a surviving split of the same owner", () => {
    const first = panes[0];
    const scope = capture(getAdapters, integration, first.targets.get("a-second").editor);
    const split = pane("a", first.owner);
    first.destroyed = true;
    panes = [split, panes[1]];

    const current = shim(scope).getActiveAdapter();

    assert.equal(current.getPaneItem(), split);
    assert.equal(current.getKernelTarget().editor, split.targets.get("a-second").editor);
    assert.equal(shim(scope).getAdapterForItem(split).getKernelOwner(), first.owner);
  });

  it("does not substitute the active cell after its addressed target is deleted", () => {
    const scope = capture(getAdapters, integration, panes[0].targets.get("a-second").editor);
    panes[0].targets.delete("a-second");

    assert.equal(shim(scope).getActiveAdapter(), null);
    assert.equal(shim(scope).getAdapterForItem(panes[0]), null);
  });
});
