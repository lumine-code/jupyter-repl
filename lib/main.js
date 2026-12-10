const { Emitter, CompositeDisposable, Disposable } = require("lumine");
const { setCellsService } = require("./code-manager-state");
const { consumeSuggestionList } = require("./services/consumed/suggestion-list");
const KernelAvailability = require("./kernel-availability");
const resultViewModulePath = require("node:path").join(
  __dirname,
  "components/result-view/index.js",
);
let storeInstance;
const windowKernelContexts = new Map();
let kernelAvailabilityOwner = null;
let kernelAvailabilityStore = null;
let kernelLanguageMappings = {};
const getStore = () => {
  storeInstance ||= require("./store");
  observeKernelAvailability(storeInstance);
  return storeInstance;
};
// Keep the package entry point independent of the store's workspace observers,
// marker registry and utility graph. The first editor/kernel operation crosses
// this boundary; property reads retain the old synchronous service shape.
const store = new Proxy(
  {},
  {
    get(_target, property) {
      const value = getStore()[property];
      return typeof value === "function" ? value.bind(getStore()) : value;
    },
    set(_target, property, value) {
      getStore()[property] = value;
      return true;
    },
  },
);
const OUTPUT_AREA_URI = "lumine://jupyter-repl/output-area";

function getUtils() {
  return require("./utils");
}

function observeKernelAvailability(session) {
  if (
    !kernelAvailabilityOwner ||
    kernelAvailabilityOwner.disposed ||
    kernelAvailabilityStore === session
  )
    return;
  kernelAvailabilityStore = session;
  const records = new Map();
  const changed = () => {
    emitter?.emit("did-change-kernel-state");
    lumine.commands.invalidateAvailability();
  };
  const synchronize = () => {
    for (const [kernel, lease] of records)
      if (!session.runningKernels.includes(kernel)) {
        lease.dispose();
        records.delete(kernel);
      }
    for (const kernel of session.runningKernels) {
      if (records.has(kernel)) continue;
      const lease = new CompositeDisposable();
      records.set(kernel, lease);
      for (const subscription of [
        kernel.onDidChangeStatus?.(changed),
        kernel.transport?.onDidChangeLifecycle?.(changed),
      ])
        if (subscription) lease.add(subscription);
    }
    changed();
  };
  kernelAvailabilityOwner.add(
    session.onDidChangeKernels(synchronize),
    session.onDidChangeCurrentKernel(changed),
    new Disposable(() => {
      for (const lease of records.values()) lease.dispose();
      records.clear();
    }),
  );
  synchronize();
}

function peekKernelState(context = {}) {
  if (!bootstrapSubscriptions) return null;
  if (context.window && !Object.hasOwn(context, "item") && !Object.hasOwn(context, "editor")) {
    const container = context.window.getEditorContainer();
    context = {
      ...context,
      item: container.getActivePaneItem(),
      editor: container.getActiveEmbeddedTextEditor(),
    };
  }
  return KernelAvailability.snapshot(
    KernelAvailability.peekKernel(
      {
        store: storeInstance,
        adapterKernel: (item) => adapterIntegration?.peekKernelForItem(item),
        windowContext: (window) => windowKernelContexts.get(window)?.context,
        languageMappings: kernelLanguageMappings,
      },
      context,
    ),
  );
}

const log = (...args) => getUtils().log(...args);
const hotReloadPackage = (...args) => getUtils().hotReloadPackage(...args);
const kernelSpecProvidesGrammar = (...args) => getUtils().kernelSpecProvidesGrammar(...args);

let Config;
let adapterIntegration;
let etchConfigured = false;
let adapterIntegrationActivated = false;
let resultContextMenuDisposable = null;
let activationGeneration = 0;
let bootstrapSubscriptions = null;
let autocompleteImplementation = null;
let hyperclickImplementation = null;
let hyperclickServiceFacade = null;
let ipythonSourceRegistration = null;
let mathJaxClient = null;

function warmMathJax() {
  return (mathJaxClient ||= require("./mathjax-client")).warmMathJax();
}

function disposeMathJax() {
  // LaTeX from a notebook can load the renderer without starting a kernel.
  // The module itself is cheap and cannot start a worker. Requiring it also
  // reaches clients loaded through the package's virtual module generation.
  (mathJaxClient ||= require("./mathjax-client")).disposeMathJax();
  mathJaxClient = null;
}

function getConfig() {
  return (Config ||= require("./config"));
}

function getAdapterIntegration() {
  return (adapterIntegration ||= require("./adapter-integration"));
}

function initialPackageBatchPending() {
  const packages = lumine.packages;
  return Boolean(
    packages?.activatePromise ||
    (packages?.hasLoadedInitialPackages?.() && !packages?.hasActivatedInitialPackages?.()),
  );
}

function getAutocompleteImplementation() {
  return (autocompleteImplementation ||=
    require("./services/provided/autocomplete").provideAutocomplete(store, {
      getKernelForEditor: (editor) => provideJupyterKernel().getKernelForEditor(editor),
    }));
}

function autocompleteKernelAvailable() {
  // Metadata checks and ordinary typing must not initialize the store or the
  // completion/renderer graph when this package has no running kernel.
  if (!bootstrapSubscriptions || !storeInstance?.runningKernels.length) return false;
  return storeInstance.runningKernels.some(
    (kernel) =>
      !kernel._destroyed &&
      !kernel.destroyed &&
      !kernel.transport?._destroyed &&
      kernel.executionState === "idle" &&
      (!kernel.transport?.lifecycle || kernel.transport.lifecycle === "ready"),
  );
}

function createAutocompleteFacade() {
  let retired = false;
  const facade = {
    scopeSelector: ".source",
    disableForScopeSelector: ".comment",
    // The built-in provider has an inclusion priority of 0.
    inclusionPriority: 1,
    excludeLowerPriority: false,
    getSuggestions(...args) {
      if (!facade.enabled) {
        autocompleteImplementation?.cancelSuggestions(args[0]?.editor);
        return null;
      }
      return getAutocompleteImplementation().getSuggestions(...args);
    },
    getSuggestionDetailsOnSelect(...args) {
      if (!facade.suggestionDetailsEnabled) {
        autocompleteImplementation?.cancelDetails();
        return null;
      }
      return getAutocompleteImplementation().getSuggestionDetailsOnSelect(...args);
    },
    timeout(...args) {
      if (!facade.enabled) return Promise.resolve(null);
      return getAutocompleteImplementation().timeout(...args);
    },
    retire() {
      retired = true;
    },
  };

  // ProviderManager reads these fields while registering and sorting providers.
  // Keep them as cheap live config views so metadata inspection never forces
  // the implementation module (or the Jupyter store) into the activation path.
  for (const [property, keyPath] of [
    ["suggestionPriority", "jupyter-repl.autocompleteSuggestionPriority"],
  ]) {
    Object.defineProperty(facade, property, {
      configurable: true,
      enumerable: true,
      get: () => lumine.config.get(keyPath),
    });
  }
  for (const [property, keyPath] of [
    ["enabled", "jupyter-repl.autocomplete"],
    ["suggestionDetailsEnabled", "jupyter-repl.showInspectorResultsInAutocomplete"],
  ]) {
    Object.defineProperty(facade, property, {
      enumerable: true,
      get: () => Boolean(!retired && lumine.config.get(keyPath) && autocompleteKernelAvailable()),
    });
  }
  return facade;
}

function ensureEtch() {
  if (etchConfigured) return;
  // Etch holds its scheduler per copy of the library, and this package
  // resolves its own copy. Configure it immediately before the first view is
  // created, keeping the renderer out of the bootstrap path.
  require("@lumine-code/etch").setScheduler(lumine.views);
  etchConfigured = true;
}

function ensureResultContextMenu() {
  if (resultContextMenuDisposable) return resultContextMenuDisposable;
  resultContextMenuDisposable = registerResultContextMenu();
  return resultContextMenuDisposable;
}

function getOutputServiceFacade() {
  return (outputServiceFacade ||= createLazyService(
    () => require("./output-service").outputService,
    { createOutputAccumulator: require("./output-accumulator") },
  ));
}

function createLazyService(load, lightweight = {}) {
  let value = null;
  let retired = false;
  const assertCurrent = () => {
    if (retired) throw new Error("The Jupyter service has been retired.");
  };
  const get = () => {
    assertCurrent();
    return (value ||= load());
  };
  return new Proxy(
    {},
    {
      get(_target, property) {
        if (property === "retire")
          return () => {
            if (retired) return;
            retired = true;
            value?.dispose?.();
          };
        assertCurrent();
        if (Object.hasOwn(lightweight, property)) return lightweight[property];
        return get()[property];
      },
      has(_target, property) {
        assertCurrent();
        if (Object.hasOwn(lightweight, property)) return true;
        return property in get();
      },
      ownKeys() {
        return Reflect.ownKeys(get());
      },
      getOwnPropertyDescriptor(_target, property) {
        assertCurrent();
        if (Object.hasOwn(lightweight, property))
          return Object.getOwnPropertyDescriptor(lightweight, property);
        const descriptor = Object.getOwnPropertyDescriptor(get(), property);
        return descriptor ? { ...descriptor, configurable: true } : undefined;
      },
    },
  );
}

/**
 * Jupyter Package
 * Provides interactive computing within Lumine using Jupyter kernels.
 * Supports code execution, watches, variable explorer, and notebook import.
 */

let emitter;
const kernelPickers = new Map();
let jupyterProvider;
let outputPane = null;
let imageEditorService = null;
let terminalService = null;
let terminalSpawnService = null;
let jupyterAdapterServices = [];
let jupyterAdapterEdges = new Map();
const serviceEdges = new Map();
const launcherEdges = [];
let jupyterCellsService = null;
let kernelManagerInstance = null;
let outputServiceFacade = null;
let kernelServiceFacade = null;
let autocompleteServiceFacade = null;
let executionServiceFacade = null;
let contextServiceFacade = null;
let runCommands = null;
let inputController = null;
function getInputController() {
  return (inputController ||= require("./workspace-commands").inputController.createInputController(
    {
      getProvider: provideJupyterKernel,
    },
  ));
}

function getRunCommands() {
  if (!runCommands) {
    const generation = activationGeneration;
    runCommands = require("./run-commands").createRunCommands({
      store,
      kernelManager,
      getExecution: provideJupyterExecution,
      getCellsService: getJupyterCellsService,
      getIntegration: getAdapterIntegration,
      getAdapters: () => jupyterAdapterServices,
      isCurrent: () => generation === activationGeneration,
    });
  }
  return runCommands;
}

let mcpToolsProvider = null;
let notebookService = null;
const getKernelManager = () => {
  if (kernelManagerInstance == null) {
    const { KernelManager } = require("./kernel-manager");
    kernelManagerInstance = new KernelManager();
  }
  return kernelManagerInstance;
};
const kernelManager = new Proxy(
  {},
  {
    get(_target, property) {
      const manager = getKernelManager();
      const value = manager[property];
      return typeof value === "function" ? value.bind(manager) : value;
    },
    set(_target, property, value) {
      getKernelManager()[property] = value;
      return true;
    },
  },
);

function adoptOutputPane(item) {
  outputPane = item;
  item.onDidDestroy(() => {
    if (outputPane === item) {
      outputPane = null;
    }
  });
  return item;
}

function getOutputPane() {
  if (outputPane && !outputPane.destroyed) {
    return outputPane;
  }

  const existing = lumine.workspace
    .getPaneItems()
    .find((item) => item.getURI?.() === OUTPUT_AREA_URI);
  if (existing) {
    return adoptOutputPane(existing);
  }

  ensureEtch();
  const OutputPane = require("./panes/output-area");
  return adoptOutputPane(new OutputPane(store));
}

function destroyOutputPanes() {
  const items = lumine.workspace
    .getPaneItems()
    .filter((item) => item.getURI?.() === OUTPUT_AREA_URI);
  if (outputPane && !items.includes(outputPane)) {
    items.push(outputPane);
  }
  for (const item of items) {
    item.destroy();
  }
  outputPane = null;
}

function deserializeOutputPane() {
  return getOutputPane();
}

/**
 * Activates the package and registers kernel execution commands.
 */
function activate() {
  const generation = ++activationGeneration;
  runCommands = null;
  emitter = new Emitter();
  kernelAvailabilityOwner?.dispose();
  kernelAvailabilityOwner = new CompositeDisposable();
  kernelAvailabilityStore = null;
  kernelAvailabilityOwner.add(
    lumine.config.observe("jupyter-repl.languageMappings", (value) => {
      try {
        kernelLanguageMappings = value ? JSON.parse(value) : {};
      } catch {
        kernelLanguageMappings = {};
      }
      if (!kernelLanguageMappings || typeof kernelLanguageMappings !== "object")
        kernelLanguageMappings = {};
      lumine.commands.invalidateAvailability();
    }),
  );
  jupyterProvider = null;
  bootstrapSubscriptions?.dispose();
  bootstrapSubscriptions = new CompositeDisposable();
  adapterIntegrationActivated = false;
  if (jupyterAdapterServices.length > 0) {
    // A provider can arrive before this package's activation hook (service
    // delivery is synchronous). The integration module performs a workspace
    // sweep and is not part of the bootstrap contract, so let the current
    // package batch finish before starting it.
    const activateIntegration = () => {
      if (generation !== activationGeneration || adapterIntegrationActivated) return;
      if (jupyterAdapterServices.length === 0) return;
      getAdapterIntegration().activateAdapterIntegration();
      adapterIntegrationActivated = true;
    };
    if (initialPackageBatchPending()) queueMicrotask(activateIntegration);
    else activateIntegration();
  }
  // Store construction installs workspace observers and reads the active
  // pane/editor. Those observers are not needed to publish commands or lazy
  // services, so keep them out of the activation stopwatch. The microtask runs
  // before the next render while still allowing the whole package batch to
  // finish first.
  queueMicrotask(() => {
    if (generation !== activationGeneration) return;
    require("./workspace-observers").observeRuntime({
      store,
      isCurrent: () => generation === activationGeneration,
      disposeMcp: () => mcpToolsProvider?.dispose(),
      getKernelManager: () => kernelManagerInstance,
      warmMathJax,
      disposeMathJax,
    });
  });

  bootstrapSubscriptions.add(
    require("./workspace-commands").registerWorkspaceCommands({
      run,
      canRunSource,
      toggleKernelCommands,
      startZMQKernel,
      connectToWSKernel,
      connectToExistingKernel,
      handleKernelSignal,
      handleKernelCommand,
      kernelContextForEvent,
      getKernelState: (event) =>
        peekKernelState({
          window:
            event?.context?.window ??
            lumine.workspace.getFocusedWindow() ??
            lumine.workspace.getMainWindow(),
        }),
      runKernelCommand,
      clearResults,
      clearAndRestart,
      runAllInline,
      recalculateAllInline,
      runAllAboveInline,
      runAllBelowInline,
      recalculateAllAboveInline,
      withAttachableKernel,
      ensureTerminalService,
      ensureTerminalSpawnService,
      getTerminalService: () => terminalService,
      getTerminalSpawnService: () => terminalSpawnService,
      withResultView,
      resultAvailable,
      copyResult,
      openResultInEditor,
      debugToggle,
      showExamples: (event) => {
        if (generation !== activationGeneration || !bootstrapSubscriptions) return;
        return showExamples(event);
      },
      getConfig,
      shutdownAllKernels,
      hotReloadPackage,
    }),
  );

  bootstrapSubscriptions.add(
    lumine.workspace.onDidOpen(({ item }) => {
      if (generation !== activationGeneration || !bootstrapSubscriptions) return;
      require("./example-save-confirmation").protectExampleEditor(item);
    }),
    getInputController().activate(),
    lumine.workspace.addOpener((uri) => {
      if (uri === OUTPUT_AREA_URI) return getOutputPane();
    }),
    // Destroy any panes when the package deactivates.
    new Disposable(() => destroyOutputPanes()),
  );

  // The remaining registrations observe the current workspace and therefore
  // can wait until after commands and the opener are published.
  queueMicrotask(() => {
    if (generation !== activationGeneration) return;
    bootstrapSubscriptions.add(
      require("./workspace-observers").observeEditors({
        store,
        isCurrent: () => generation === activationGeneration,
        onKernelChanged: (kernel) => emitter.emit("did-change-kernel", kernel),
        ensureResultContextMenu,
      }),
    );
  });
}

function deactivate() {
  activationGeneration++;
  kernelAvailabilityOwner?.dispose();
  kernelAvailabilityOwner = null;
  kernelAvailabilityStore = null;
  disposeMathJax();
  inputController?.dispose();
  inputController = null;
  executionServiceFacade?.retire();
  contextServiceFacade?.retire();
  kernelServiceFacade?.retire();
  outputServiceFacade?.retire();
  autocompleteServiceFacade?.retire();
  hyperclickServiceFacade?.dispose();
  hyperclickImplementation?.dispose();
  hyperclickServiceFacade = null;
  hyperclickImplementation = null;
  ipythonSourceRegistration = null;
  mcpToolsProvider?.dispose();
  mcpToolsProvider = null;
  notebookService = null;
  bootstrapSubscriptions?.dispose();
  bootstrapSubscriptions = null;
  // Also cover a pane made by the startup deserializer if activation did not
  // finish far enough to register its teardown disposable.
  destroyOutputPanes();
  adapterIntegration?.disposeAdapterIntegration();
  adapterIntegration = null;
  adapterIntegrationActivated = false;
  jupyterAdapterServices = [];
  jupyterAdapterEdges.clear();
  serviceEdges.clear();
  etchConfigured = false;
  for (const record of kernelPickers.values()) {
    record.request++;
    record.lease.dispose();
    record.local?.destroy();
    record.existing?.destroy();
    record.remote?.destroy();
    record.examples?.destroy();
  }
  kernelPickers.clear();
  resultContextMenuDisposable = null;
  outputServiceFacade = null;
  kernelServiceFacade = null;
  autocompleteServiceFacade = null;
  autocompleteImplementation = null;
  executionServiceFacade = null;
  contextServiceFacade = null;
  runCommands = null;
  kernelManagerInstance?.dispose();
  kernelManagerInstance = null;
  require("./services/consumed/status-bar/status-bar").statusBarConsumer.dispose();
  for (const { context, lease } of windowKernelContexts.values()) {
    lease.dispose();
    context.dispose();
  }
  windowKernelContexts.clear();
  storeInstance?.dispose();
  for (const editor of lumine.workspace.getTextEditors()) {
    editor.element?.classList.remove("jupyter-kernel");
  }
  emitter?.dispose();
  emitter = null;
  jupyterProvider = null;
  imageEditorService = null;
  terminalService = null;
  terminalSpawnService = null;
  jupyterCellsService = null;
  setCellsService(null);
}

function provideJupyterKernel() {
  if (!kernelServiceFacade) {
    kernelServiceFacade = createLazyService(
      () => {
        const JupyterProvider = require("./plugin-api/jupyter-provider");
        if (!jupyterProvider) {
          jupyterProvider = new JupyterProvider(emitter, {
            getStore,
            peekKernelState,
            getAdapterServices: () => jupyterAdapterServices,
          });
        }
        return Object.freeze(
          Object.fromEntries(
            Object.getOwnPropertyNames(JupyterProvider.prototype)
              .filter((name) => name !== "constructor")
              .map((name) => [name, jupyterProvider[name].bind(jupyterProvider)]),
          ),
        );
      },
      {
        peekKernelState,
        onDidChangeKernelState: (callback) => emitter.on("did-change-kernel-state", callback),
      },
    );
  }
  return kernelServiceFacade;
}

function provideJupyterContext() {
  contextServiceFacade ||= createLazyService(() => {
    const generation = activationGeneration;
    return require("./context-service").createContextService({
      isCurrent: () => generation === activationGeneration && Boolean(bootstrapSubscriptions),
      getCellsService: getJupyterCellsService,
      getAdapterServices: () => jupyterAdapterServices,
    });
  });
  return contextServiceFacade;
}

function provideAutocomplete() {
  autocompleteServiceFacade ||= createAutocompleteFacade();
  return autocompleteServiceFacade;
}

function provideHyperclick() {
  if (!hyperclickServiceFacade) {
    let retired = false;
    hyperclickServiceFacade = {
      priority: 5,
      providerName: "jupyter-repl",
      elementSelector: ".structured-traceback .traceback-location",
      getSuggestionForElement(element, { signal } = {}) {
        if (retired || !bootstrapSubscriptions) return;
        return require("./traceback-targets").getSuggestionForElement(element, {
          signal,
          isCurrent: () => !retired && Boolean(bootstrapSubscriptions),
        });
      },
      disableForSelector:
        ".comment, .string, .constant.numeric, .keyword, .storage, .variable.parameter",
      getSuggestionForWord(editor, text, range) {
        if (
          retired ||
          !bootstrapSubscriptions ||
          !/^source\.python(?:\.|$)/.test(editor?.getGrammar?.().scopeName || "")
        )
          return;
        hyperclickImplementation ||=
          require("./services/provided/hyperclick").createHyperclickProvider({
            getKernelForEditor: (editor) => provideJupyterKernel().getKernelForEditor(editor),
            getAdapterServices: () => jupyterAdapterServices,
            getIPythonSource: () => ipythonSourceRegistration?.service || null,
          });
        return hyperclickImplementation.getSuggestionForWord(editor, text, range);
      },
      dispose() {
        retired = true;
      },
    };
  }
  return hyperclickServiceFacade;
}

function consumeIPythonSource(service) {
  const registration = { service };
  ipythonSourceRegistration = registration;
  return new Disposable(() => {
    if (ipythonSourceRegistration === registration) ipythonSourceRegistration = null;
  });
}

function consumeLauncher(service) {
  const edge = { service };
  launcherEdges.push(edge);
  return new Disposable(() => {
    const index = launcherEdges.indexOf(edge);
    if (index >= 0) launcherEdges.splice(index, 1);
  });
}

function provideJupyterExecution() {
  // The adapter list is handed over as a getter: adapters register and retire
  // while the service object lives on.
  executionServiceFacade ||= createLazyService(() =>
    require("./services/provided/execution").provideJupyterExecution({
      store,
      kernelManager,
      getAdapterServices: () => jupyterAdapterServices,
      onDidRemoveAdapter: (callback) => emitter.on("did-remove-adapter", callback),
    }),
  );
  return executionServiceFacade;
}

function consumeJupyterCells(service) {
  const edge = {};
  serviceEdges.set("cells", edge);
  jupyterCellsService = service;
  // The block detector holds its own reference: it clips blocks at cell
  // boundaries. Keep that reference in a tiny state module; requiring the
  // large code-manager implementation here used to add ~9ms to activation.
  setCellsService(service);
  return new Disposable(() => {
    if (serviceEdges.get("cells") !== edge) return;
    serviceEdges.delete("cells");
    jupyterCellsService = null;
    setCellsService(null);
  });
}

function getJupyterCellsService() {
  return jupyterCellsService;
}

function provideJupyterOutput() {
  // Required lazily: the render tree behind it is most of this package's UI
  // code, and nothing needs it until a consumer connects or a result renders.
  return getOutputServiceFacade();
}

function consumeJupyterNotebook(service) {
  const edge = {};
  serviceEdges.set("notebook", edge);
  notebookService = service;
  return new Disposable(() => {
    if (serviceEdges.get("notebook") !== edge) return;
    serviceEdges.delete("notebook");
    notebookService = null;
  });
}

function provideMcpTools() {
  mcpToolsProvider ||= require("./workspace-commands").mcpTools.createMcpTools({
    getStore: () => store,
    getNotebookService: () => notebookService,
    getAdapterServices: () => jupyterAdapterServices,
    getIntegration: () => {
      const integration = getAdapterIntegration();
      if (!adapterIntegrationActivated && jupyterAdapterServices.length > 0) {
        integration.activateAdapterIntegration();
        adapterIntegrationActivated = true;
      }
      return integration;
    },
  });
  return mcpToolsProvider.tools;
}

function getWindowKernelContext(window) {
  let record = windowKernelContexts.get(window);
  if (!record) {
    const WindowKernelContext = require("./window-kernel-context");
    const context = new WindowKernelContext(getStore(), window);
    const lease = window.onWillDestroy(() => {
      windowKernelContexts.delete(window);
      context.dispose();
      lease.dispose();
    });
    record = { context, lease };
    windowKernelContexts.set(window, record);
  }
  return record.context;
}

function consumeStatusBar(service) {
  return service.observeWindows(
    (scopedStatusBar, context) => consumeWindowStatusBar.call(this, scopedStatusBar, context),
    { windows: "all" },
  );
}

function consumeWindowStatusBar(statusBar, context) {
  let disposed = false;
  let registration = null;
  queueMicrotask(() => {
    if (disposed) return;
    registration =
      require("./services/consumed/status-bar/status-bar").statusBarConsumer.addStatusBar(
        getWindowKernelContext(context.window),
        statusBar,
        { beforeRender: ensureEtch, window: context.window },
      );
  });
  return new Disposable(() => {
    disposed = true;
    registration?.dispose();
  });
}

function consumeImageEditor(service) {
  const edge = {};
  serviceEdges.set("image", edge);
  imageEditorService = service;
  return new Disposable(() => {
    if (serviceEdges.get("image") !== edge) return;
    serviceEdges.delete("image");
    imageEditorService = null;
  });
}

function consumeJupyterAdapter(service) {
  const generation = activationGeneration;
  const edge = {};
  jupyterAdapterEdges.set(edge, service);
  jupyterAdapterServices = [...new Set(jupyterAdapterEdges.values())];
  lumine.commands.invalidateAvailability();
  const activateIntegration = () => {
    if (
      generation !== activationGeneration ||
      adapterIntegrationActivated ||
      !jupyterAdapterServices.includes(service)
    )
      return;
    getAdapterIntegration().activateAdapterIntegration();
    adapterIntegrationActivated = true;
  };
  // The adapter facade is available synchronously; the integration module's
  // workspace sweep can wait one microtask. This keeps the provider's
  // activation stopwatch free of the optional kernel-routing graph while
  // preserving the service edge immediately.
  if (initialPackageBatchPending()) queueMicrotask(activateIntegration);
  else activateIntegration();
  return new Disposable(() => {
    if (!jupyterAdapterEdges.delete(edge)) return;
    jupyterAdapterServices = [...new Set(jupyterAdapterEdges.values())];
    lumine.commands.invalidateAvailability();
    if (!jupyterAdapterServices.includes(service)) {
      // Revocation belongs to this provider edge, even when its documents
      // remain alive. An unused edge must not initialize the routing graph.
      adapterIntegration?.cancelProviderTargets(service);
      emitter?.emit("did-remove-adapter", service);
    }
  });
}

function getImageEditorService() {
  return imageEditorService;
}

function consumeTerminal(service) {
  const edge = {};
  serviceEdges.set("terminal", edge);
  terminalService = service;
  return new Disposable(() => {
    if (serviceEdges.get("terminal") !== edge) return;
    serviceEdges.delete("terminal");
    terminalService = null;
  });
}

async function ensureTerminalService() {
  if (!terminalService) {
    await lumine.packages.requestService("terminal", "^1.0.0");
  }
  return terminalService;
}

function consumeTerminalSpawn(service) {
  const edge = {};
  serviceEdges.set("terminal-spawn", edge);
  terminalSpawnService = service;
  return new Disposable(() => {
    if (serviceEdges.get("terminal-spawn") !== edge) return;
    serviceEdges.delete("terminal-spawn");
    terminalSpawnService = null;
  });
}

async function ensureTerminalSpawnService() {
  if (!terminalSpawnService) {
    await lumine.packages.requestService("terminal-spawn", "^1.0.0");
  }
  return terminalSpawnService;
}

async function kernelPickerContext(event) {
  const generation = activationGeneration;
  const window =
    event?.context?.window ??
    lumine.workspace.getFocusedWindow() ??
    lumine.workspace.getMainWindow();
  const integration = getAdapterIntegration();
  let adapterContext;
  if (event?.context) {
    const item = event.context.documentItem;
    const adapter = jupyterAdapterServices
      .map((service) => service.getAdapterForItem?.(item))
      .find(Boolean);
    adapterContext = adapter
      ? integration.captureAdapterKernelContext(jupyterAdapterServices, adapter)
      : null;
  } else adapterContext = integration.captureAdapterKernelContext(jupyterAdapterServices);
  if (adapterContext) return { ...adapterContext, window, activationGeneration: generation };
  const editor = event?.context ? event.context.embeddedEditor : store.editor;
  const context = await require("./execution-context").captureEditorContext(getStore(), editor);
  if (!context || generation !== activationGeneration || !bootstrapSubscriptions) return null;
  context.markers ??= getStore().newMarkerStore(editor.id, editor);
  return { ...context, window, activationGeneration: generation };
}

function pickerRecord(window) {
  let record = kernelPickers.get(window);
  if (!record) {
    record = { request: 0, local: null, existing: null, remote: null, examples: null };
    record.lease = window.onWillDestroy(() => {
      kernelPickers.delete(window);
      record.request++;
      record.local?.destroy();
      record.existing?.destroy();
      record.remote?.destroy();
      record.examples?.destroy();
      record.lease.dispose();
    });
    kernelPickers.set(window, record);
  }
  return record;
}

async function connectToExistingKernel(event) {
  const context = await kernelPickerContext(event);
  if (!context || context.activationGeneration !== activationGeneration || !bootstrapSubscriptions)
    return;
  const integration = getAdapterIntegration();
  if (context.adapter && !integration.canChangeAdapterKernel(context)) return;
  const record = pickerRecord(context.window);
  if (!record.existing) {
    const ExistingKernelPicker = require("./existing-kernel-picker");
    record.existing = new ExistingKernelPicker(context.window);
  }
  return record.existing.toggle(context);
}

async function handleKernelCommand({ command, payload }, context) {
  const { kernel, markers } = context;
  log("handleKernelCommand:", [
    { command, payload },
    { kernel, markers },
  ]);

  if (!kernel) {
    const message = "No running kernel for grammar or editor found";
    lumine.notifications.addError(message);
    return;
  }

  if (
    [
      "open-jupyter-console",
      "spawn-jupyter-console",
      "copy-console-command",
      "interrupt-kernel",
      "rename-kernel",
    ].includes(command) &&
    isKernelConnectionQuarantined(kernel)
  ) {
    notifyKernelConnectionUnavailable();
    return;
  }

  if (command === "open-jupyter-console") {
    await ensureTerminalService();
    await require("./launch-jupyter").openJupyterConsole(terminalService, context);
    return;
  }

  if (command === "spawn-jupyter-console") {
    await ensureTerminalSpawnService();
    return require("./launch-jupyter").spawnJupyterConsole(terminalSpawnService, context);
  }
  if (command === "copy-console-command") {
    require("./launch-jupyter").copyJupyterConsoleCommand(context);
    return;
  }

  if (command === "interrupt-kernel") {
    return kernel.interrupt();
  } else if (command === "restart-kernel") {
    return kernel.restart();
  } else if (command === "shutdown-kernel") {
    if (markers) {
      markers.clear();
    }
    // Note that destroy alone does not shut down a WSKernel
    return kernel.shutdownAndDestroy();
  } else if (command === "rename-kernel") {
    const session = kernel.getPluginWrapper();
    if (session.capabilities.rename) {
      return getInputController().renameSession(session);
    } else {
      lumine.notifications.addWarning("Rename is only available for remote kernels");
    }
  } else if (command === "disconnect-kernel") {
    const session = kernel.getPluginWrapper();
    if (session.capabilities.disconnect) {
      if (markers) {
        markers.clear();
      }
      return session.disconnect();
    } else {
      lumine.notifications.addWarning(
        "Disconnect is only available for remote kernels. Use 'Shutdown Kernel' for local kernels.",
      );
    }
  }
}

function runKernelCommand(event) {
  const window =
    event?.context?.window ??
    lumine.workspace.getFocusedWindow() ??
    lumine.workspace.getMainWindow();
  const current = getWindowKernelContext(window).capture();
  const captured = event?.detail?.kernelContext ?? current;
  if (!captured.kernel || captured.kernel !== current.kernel) {
    lumine.notifications.addWarning("The kernel selection changed; open kernel commands again.");
    return;
  }
  const available = require("./services/consumed/status-bar/kernel-command-items")(
    captured.kernel,
    { includeCopy: true },
  );
  const command = event?.detail?.command;
  if (!available.some((item) => item.command === command)) return;
  if (["interrupt-kernel", "restart-kernel", "shutdown-kernel"].includes(command)) {
    return handleKernelSignal(command, event, captured);
  }
  return handleKernelCommand({ command }, captured);
}

function isKernelConnectionQuarantined(kernel) {
  const state = kernel?.transport?.lifecycle ?? kernel?.executionState;
  return ["loading", "recovering", "unresponsive", "restarting", "shutting-down"].includes(state);
}

function notifyKernelConnectionUnavailable() {
  lumine.notifications.addWarning("Jupyter console connection blocked", {
    detail:
      "Opening another client could release an uncertain execution. Restart or shut down the kernel first.",
    dismissable: true,
  });
}

function canRunSource(event) {
  const context = event?.context;
  const editor =
    lumine.workspace.getTextEditorForElement(event?.target, { includeMini: false }) ??
    context?.embeddedEditor ??
    context?.editor;
  if (editor) return require("./execution-context").hasSourceGrammar(editor);
  const item = context?.documentItem;
  return Boolean(
    item &&
    !item.isDestroyed?.() &&
    !item._destroyed &&
    jupyterAdapterServices.some((service) => service.handlesItem?.(item) === true),
  );
}

function kernelContextForEvent(event) {
  const window =
    event?.context?.window ??
    lumine.workspace.getFocusedWindow() ??
    lumine.workspace.getMainWindow();
  return getWindowKernelContext(window).capture();
}

function withAttachableKernel(action, event) {
  const context = kernelContextForEvent(event);
  const { kernel } = context;
  if (!kernel) {
    lumine.notifications.addWarning("No running kernel for the current editor");
    return;
  }
  if (isKernelConnectionQuarantined(kernel)) {
    notifyKernelConnectionUnavailable();
    return;
  }
  return action(context);
}

function handleKernelSignal(command, event, captured = null) {
  const context = event?.context ?? lumine.workspace.resolveCommandContext(event);
  const handled = handleAdapterKernelSignal(command, context);
  if (handled !== false) return handled;
  const window =
    context.window ?? lumine.workspace.getFocusedWindow() ?? lumine.workspace.getMainWindow();
  return handleKernelCommand({ command }, captured ?? getWindowKernelContext(window).capture());
}

function toggleKernelCommands(event) {
  const window =
    event?.context?.window ??
    lumine.workspace.getFocusedWindow() ??
    lumine.workspace.getMainWindow();
  const context = getWindowKernelContext(window);
  if (!context.kernel) {
    lumine.notifications.addWarning("No running kernel for the current editor");
    return;
  }

  ensureEtch();
  return require("./services/consumed/status-bar/status-bar").statusBarConsumer.showKernelCommands(
    context.capture(),
    handleKernelCommand,
    window,
  );
}

function handleAdapterKernelSignal(command, context) {
  const item = context.documentItem ?? context.window?.getEditorContainer().getActivePaneItem();
  const adapter = jupyterAdapterServices
    .map((service) => service.getAdapterForItem?.(item))
    .find(Boolean);
  if (!adapter) return false;
  const handled = getAdapterIntegration().handleAdapterKernelCommand(
    jupyterAdapterServices,
    command,
    adapter,
  );
  return handled;
}

function clearResults(event = null) {
  return getRunCommands().clearResults(event);
}

/**
 * Run an action against the result bubble a command means. A dispatch from
 * the bubble's own context menu or close overlay carries the bubble in its
 * target; the command palette falls back to the bubble on the active
 * editor's cursor row. No editor at all fails silently — that absence is on
 * screen — while an editor whose cursor line has no result says so, since
 * the palette gave no other clue.
 */
function resultEditorForEvent(event) {
  return (
    lumine.workspace.getTextEditorForElement(event?.target, { includeMini: false }) ??
    (event?.context
      ? (event.context.embeddedEditor ?? event.context.editor ?? null)
      : lumine.workspace.getActiveTextEditor())
  );
}

function peekResultView(event) {
  const direct = require.cache[resultViewModulePath]?.exports?.resultViewForNode(event?.target);
  if (direct && !direct.destroyed) return direct;
  const editor = resultEditorForEvent(event);
  if (!editor || editor.isDestroyed?.()) return null;
  const row = editor.getCursorBufferPosition().row;
  let onRow = null;
  for (const view of storeInstance?.markersMapping.get(editor.id)?.bubblesByRow.get(row) ?? [])
    if (!view.destroyed) onRow = view;
  return onRow;
}

function resultAvailable(event, kind) {
  const view = peekResultView(event);
  if (!view) return false;
  const component = view.component;
  if (kind === "image") return component?.hasImage === true;
  if (kind === "expand") return Boolean(component?.expanded || component?.showExpandButton);
  if (kind === "resize") return component?.resizedWidth != null || component?.resizedHeight != null;
  return true;
}

function withResultView(event, action) {
  const view = peekResultView(event);
  if (!view) {
    if (!resultEditorForEvent(event)) return;
    lumine.notifications.addWarning("No result on the current line");
    return;
  }
  action(view);
}

function copyResult(view) {
  const actions = require("./components/result-view/output-actions");
  actions.copyToClipboard(view.component.refs.display, view.getActionOutputs());
}

function openResultInEditor(view) {
  const actions = require("./components/result-view/output-actions");
  actions.openInEditor(view.component.refs.display, view.getActionOutputs());
}

/**
 * The bubble's actions, offered where the bubble is: its context menu. Every
 * item resolves the clicked bubble and shows itself only when it applies —
 * no image, no save; nothing scrollable, no expand — which is what the
 * toolbar's conditional buttons used to express with permanent height.
 */
function registerResultContextMenu() {
  const viewFor = (event) => require("./components/result-view").resultViewForNode(event.target);
  const copyable = (event) => {
    const view = viewFor(event);
    return Boolean(
      view &&
      require("./components/result-view/output-actions").hasCopyableContent(
        view.getActionOutputs(),
      ),
    );
  };
  return lumine.contextMenu.add({
    ".jupyter-repl.marker": [
      { type: "separator" },
      {
        label: "Copy Result",
        command: "jupyter-repl:copy-result",
        shouldDisplay: copyable,
      },
      {
        label: "Open Result in Editor",
        command: "jupyter-repl:open-result-in-editor",
        shouldDisplay: copyable,
      },
      {
        label: "Save Image As…",
        command: "jupyter-repl:save-result-image",
        shouldDisplay: (event) => Boolean(viewFor(event)?.component.hasImage),
      },
      {
        label: "Expand Result",
        command: "jupyter-repl:toggle-result-expansion",
        shouldDisplay: (event) => {
          const component = viewFor(event)?.component;
          return Boolean(component && component.showExpandButton && !component.expanded);
        },
      },
      {
        label: "Collapse Result",
        command: "jupyter-repl:toggle-result-expansion",
        shouldDisplay: (event) => Boolean(viewFor(event)?.component.expanded),
      },
      {
        // The only way back from the grip: a dragged size is deliberately not
        // remembered anywhere, but the bubble it was dragged on outlives the
        // drag, and a result pulled down to nothing needs an undo.
        label: "Reset Result Size",
        command: "jupyter-repl:reset-result-size",
        shouldDisplay: (event) => {
          const component = viewFor(event)?.component;
          return Boolean(
            component && (component.resizedWidth != null || component.resizedHeight != null),
          );
        },
      },
      {
        label: "Close Result",
        command: "jupyter-repl:close-result",
      },
      { type: "separator" },
    ],
  });
}

function run(moveDown = false, event = null) {
  return getRunCommands().run(moveDown, event);
}

function startAdapterLocalKernel(context) {
  return getAdapterIntegration().startAdapterKernel(jupyterAdapterServices, kernelManager, context);
}

async function refreshKernelPickerSpecs(grammar) {
  const kernelSpecs = await kernelManager.updateKernelSpecs(grammar, true);
  return grammar
    ? kernelSpecs.filter((kernelSpec) => kernelSpecProvidesGrammar(kernelSpec, grammar))
    : [];
}

async function startZMQKernel(event) {
  const context = await kernelPickerContext(event);
  if (!context || context.activationGeneration !== activationGeneration || !bootstrapSubscriptions)
    return;
  if (context.adapter) return startAdapterLocalKernel(context);
  const record = pickerRecord(context.window);
  if (record.local?.selectListHost?.isVisible()) {
    record.request++;
    record.local.selectListHost.cancel();
    return;
  }
  if (!context.editor || !context.grammar || !context.filePath || !context.markers) return;
  const request = ++record.request;
  return kernelManager.getAllKernelSpecsForGrammar(context.grammar).then((kernelSpecs) => {
    if (
      request !== record.request ||
      context.window.isDestroyed() ||
      context.editor.isDestroyed?.()
    )
      return;
    if (record.local) record.local.kernelSpecs = kernelSpecs;
    else {
      const KernelPicker = require("./kernel-picker");
      record.local = new KernelPicker(kernelSpecs, { window: context.window });
    }
    record.local.onConfirmed = (kernelSpec) => {
      if (request !== record.request || context.editor.isDestroyed?.()) return;
      context.markers.clear();
      const filePath = context.editor.getPath?.() || context.filePath;
      kernelManager.startKernel(kernelSpec, context.grammar, context.editor, filePath);
    };
    record.local.onUpdate = () => refreshKernelPickerSpecs(context.grammar);
    return record.local.toggle(context);
  });
}

async function connectToWSKernel(event) {
  const integration = getAdapterIntegration();
  const context = await kernelPickerContext(event);
  if (!context || context.activationGeneration !== activationGeneration || !bootstrapSubscriptions)
    return;
  if (context.adapter && !integration.canChangeAdapterKernel(context)) return;
  const record = pickerRecord(context.window);
  if (!record.remote) {
    const WSKernelPicker = require("./ws-kernel-picker");
    record.remote = new WSKernelPicker(
      (transport, chosenContext) => {
        const Kernel = require("./kernel");
        const kernel = new Kernel(transport);
        if (chosenContext?.adapter) {
          return integration.bindAdapterKernel(chosenContext, kernel, { owned: true });
        }
        const { editor, grammar, filePath, markers } = chosenContext || {};
        if (!editor || !grammar || !filePath || !markers) {
          if (transport.ownsKernelProcess === false) kernel.destroy();
          else kernel.shutdownAndDestroy();
          return;
        }
        markers.clear();
        store.newKernel(kernel, editor.getPath?.() || filePath, editor, grammar);
      },
      { window: context.window },
    );
  }
  return record.remote.toggle(
    context.adapter ? null : (kernelSpec) => kernelSpecProvidesGrammar(kernelSpec, context.grammar),
    context,
  );
}

function debugToggle() {
  lumine.config.set("jupyter-repl.debug", !lumine.config.get("jupyter-repl.debug"));
}

function clearAndRestart(event = null) {
  return getRunCommands().clearAndRestart(event);
}

function runAllInline(event = null, autocompleteCancelled = false) {
  return getRunCommands().runAllInline(event, autocompleteCancelled);
}

function recalculateAllInline(event = null) {
  return getRunCommands().recalculateAllInline(event);
}

function runAllAboveInline(event = null, autocompleteCancelled = false) {
  return getRunCommands().runAllAboveInline(event, autocompleteCancelled);
}

function recalculateAllAboveInline(event = null) {
  return getRunCommands().recalculateAllAboveInline(event);
}

function runAllBelowInline(event = null) {
  return getRunCommands().runAllBelowInline(event);
}

function showExamples(event) {
  const window =
    event?.context?.window ??
    lumine.workspace.getFocusedWindow() ??
    lumine.workspace.getMainWindow();
  const record = pickerRecord(window);
  if (!record.examples) {
    const ExampleList = require("./example-list");
    record.examples = new ExampleList(window, () => launcherEdges.at(-1)?.service);
  }
  return record.examples.show();
}

function shutdownAllKernels() {
  for (let kernel of store.runningKernels) {
    kernel.shutdownAndDestroy();
  }
}

module.exports = {
  provideBackgroundTips() {
    return {
      packageName: "jupyter-repl",
      tips: [
        "You can run the line or the selection under the cursor in a Jupyter kernel with {{ 'jupyter-repl:run' | keystroke }}",
      ],
    };
  },

  activate,
  deactivate,
  deserializeOutputPane,
  getOutputPane,
  provideJupyterKernel,
  provideJupyterContext,
  provideAutocomplete,
  provideHyperclick,
  provideJupyterOutput,
  provideJupyterExecution,
  provideMcpTools,
  consumeSuggestionList,
  consumeJupyterNotebook,
  consumeStatusBar,
  consumeImageEditor,
  consumeJupyterAdapter,
  consumeJupyterCells,
  consumeIPythonSource,
  consumeLauncher,
  getImageEditorService,
  getJupyterCellsService,
  consumeTerminal,
  consumeTerminalSpawn,
  run,
  runAllInline,
};
