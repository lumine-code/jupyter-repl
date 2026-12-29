const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { peekKernel, snapshot } = require("../../lib/kernels/kernel-availability");
const { Emitter } = require("lumine");

describe("passive kernel availability", () => {
  it("does not resolve any runtime ports when the store is cold", (t) => {
    const adapterKernel = t.mock.fn();
    const windowContext = t.mock.fn();
    assert.equal(peekKernel({ store: null, adapterKernel, windowContext }, { item: {} }), null);
    assert.equal(adapterKernel.mock.callCount(), 0);
    assert.equal(windowContext.mock.callCount(), 0);
  });

  it("distinguishes an unbound pane from kernels without a public session", (t) => {
    const unrelated = { pluginWrapper: null, getPluginWrapper: t.mock.fn() };
    const selected = { pluginWrapper: {} };
    const store = { runningKernels: [unrelated, selected], kernelMapping: new Map() };
    const resolve = (value) => peekKernel({ store }, { item: { getJupyterKernel: () => value } });
    assert.equal(resolve(null), null);
    assert.equal(resolve(undefined), null);
    assert.equal(resolve({}), null);
    assert.equal(resolve(selected.pluginWrapper), selected);
    assert.equal(resolve(unrelated), unrelated);
    assert.equal(unrelated.getPluginWrapper.mock.callCount(), 0);
  });

  it("uses the saved item instead of another window's current item without reading text or wrappers", (t) => {
    const first = { id: "main", transport: {}, language: "python", executionState: "idle" };
    const second = {
      id: "saved",
      transport: { ownsKernelProcess: false },
      language: "python",
      executionState: "busy",
      getPluginWrapper: t.mock.fn(),
    };
    const item = {};
    const store = { runningKernels: [first, second], kernelMapping: new Map() };
    const state = snapshot(
      peekKernel(
        {
          store,
          adapterKernel: (target) => (target === item ? second : null),
          windowContext: () => ({
            container: { getActivePaneItem: () => ({}) },
            lastKernel: first,
          }),
        },
        { item, window: {} },
      ),
    );
    assert.equal(state.id, "saved");
    assert.equal(state.capabilities.disconnect, true);
    assert.equal(Object.isFrozen(state), true);
    assert.equal(Object.isFrozen(state.capabilities), true);
    assert.equal(second.getPluginWrapper.mock.callCount(), 0);
  });

  it("does not parse source to resolve an editor's known binding", (t) => {
    const kernel = { id: "known", transport: {} };
    const editor = {
      id: 1,
      getPath: () => "/project/file.py",
      getText: t.mock.fn(() => {
        throw new Error("Unexpected parse");
      }),
    };
    assert.equal(
      peekKernel(
        {
          store: { runningKernels: [kernel], kernelMapping: new Map([[editor.getPath(), kernel]]) },
          adapterKernel: () => null,
          windowContext: () => null,
        },
        { editor },
      ),
      kernel,
    );
    assert.equal(editor.getText.mock.callCount(), 0);
  });

  it("uses cached mappings for a global-mode dialect without parsing configuration", (t) => {
    const kernel = { grammar: { name: "Python" } };
    const editor = { getGrammar: () => ({ name: "IPython" }) };
    t.mock.method(JSON, "parse", () => {
      throw new Error("Availability must not parse configuration");
    });
    assert.equal(
      peekKernel(
        {
          store: { globalMode: true, runningKernels: [kernel], kernelMapping: new Map() },
          adapterKernel: () => null,
          windowContext: () => null,
        },
        { editor },
      ),
      kernel,
    );
  });
});

describe("kernel availability service notifications", () => {
  let main, service, store, events, editor;
  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    main = (await lumine.packages.activatePackage("jupyter-repl")).mainModule;
    service = main.provideJupyterKernel();
    service.getRunningKernels();
    store = require("../../lib/store");
    events = new Emitter();
    editor = await lumine.workspace.open();
  });
  afterEach(async () => {
    store.runningKernels = [];
    events.dispose();
    await lumine.packages.deactivatePackage("jupyter-repl");
  });
  it("publishes cached state changes and stops observing a removed kernel", (t) => {
    const kernel = {
      id: "test",
      grammar: editor.getGrammar(),
      language: "python",
      executionState: "idle",
      transport: {},
      onDidChangeStatus: (callback) => events.on("status", callback),
      getPluginWrapper: t.mock.fn(globalThis.mockResult.value({})),
    };
    Object.setPrototypeOf(kernel, require("../../lib/kernel").prototype);
    t.mock.getter(store, "kernel", () => null);
    store.kernelMapping.set(`Unsaved Editor ${editor.id}`, kernel);
    const changed = t.mock.fn();
    const lease = service.onDidChangeKernelState(changed);
    assert.equal(changed.mock.callCount(), 0);
    store.runningKernels = [kernel];
    store._emitKernelsChanged();
    kernel.getPluginWrapper.mock.resetCalls();
    assert.equal(service.peekKernelState({ editor }).executionState, "idle");
    assert.ok(changed.mock.callCount() > 0);
    changed.mock.resetCalls();
    kernel.executionState = "busy";
    events.emit("status");
    assert.equal(changed.mock.callCount(), 1);
    assert.equal(service.peekKernelState({ editor }).executionState, "busy");
    assert.equal(kernel.getPluginWrapper.mock.callCount(), 0);
    store.runningKernels = [];
    store._emitKernelsChanged();
    changed.mock.resetCalls();
    events.emit("status");
    assert.equal(changed.mock.callCount(), 0);
    assert.equal(service.peekKernelState({ editor }), null);
    lease.dispose();
  });
});
