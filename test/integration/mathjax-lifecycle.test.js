const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { createRequire } = require("node:module");
const { CompositeDisposable, Disposable, Emitter } = require("lumine");

const PACKAGE_NAME = "jupyter-repl";
const PACKAGE_PATH = path.resolve(__dirname, "../..");
// A physical parent follows the package's current module generation even when
// this spec remains loaded across a package unload/reload.
const requirePackage = createRequire(path.join(PACKAGE_PATH, "package.json"));

describe("MathJax kernel warm-up", () => {
  let store, events, warmMathJax, disposeMathJax, current, destroyWindow;

  beforeEach((t) => {
    events = new Emitter();
    store = {
      subscriptions: new CompositeDisposable(),
      runningKernels: [],
      onDidAddKernel: (callback) => events.on("kernel", callback),
    };
    current = true;
    warmMathJax = t.mock.fn(globalThis.mockResult.value(Promise.resolve()));
    disposeMathJax = t.mock.fn();
    t.mock.method(lumine.window, "onWillDestroy", (callback) => {
      destroyWindow = callback;
      return new Disposable();
    });
  });

  afterEach(() => {
    store.subscriptions.dispose();
    events.dispose();
  });

  function observe() {
    requirePackage("./lib/workspace-observers").observeRuntime({
      store,
      isCurrent: () => current,
      disposeMcp() {},
      getKernelManager: () => null,
      warmMathJax,
      disposeMathJax,
    });
  }

  it("leaves MathJax cold while no kernel is running", async () => {
    observe();
    await Promise.resolve();
    assert.equal(warmMathJax.mock.callCount(), 0);
  });

  it("prepares one session for all kernels after the registration event", async () => {
    observe();
    events.emit("kernel", {});
    events.emit("kernel", {});
    assert.equal(warmMathJax.mock.callCount(), 0);
    await Promise.resolve();
    assert.equal(warmMathJax.mock.callCount(), 1);
  });

  it("also prepares MathJax for a kernel registered before runtime observers", async () => {
    store.runningKernels.push({});
    observe();
    await Promise.resolve();
    events.emit("kernel", {});
    await Promise.resolve();
    assert.equal(warmMathJax.mock.callCount(), 1);
  });

  it("keeps a failed speculative warm-up out of user notifications", async (t) => {
    warmMathJax.mock.mockImplementation(() => Promise.reject(new Error("Worker failed")));
    t.mock.method(lumine.notifications, "addError", () => {});
    t.mock.method(lumine.notifications, "addWarning", () => {});
    observe();
    events.emit("kernel", {});
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(warmMathJax.mock.callCount(), 1);
    assert.equal(lumine.notifications.addError.mock.callCount(), 0);
    assert.equal(lumine.notifications.addWarning.mock.callCount(), 0);
  });

  it("does not warm the session after the package generation changes", async () => {
    observe();
    events.emit("kernel", {});
    current = false;
    await Promise.resolve();
    assert.equal(warmMathJax.mock.callCount(), 0);
  });

  it("disposes the session and cancels pending warm-up when the window is destroyed", async () => {
    observe();
    events.emit("kernel", {});
    destroyWindow();
    assert.equal(disposeMathJax.mock.callCount(), 1);
    // Renderer teardown gives the store a fresh subscriptions container. The
    // queued warm-up must still observe the disposed runtime it came from.
    assert.equal(store.subscriptions.disposed, false);
    await Promise.resolve();
    assert.equal(warmMathJax.mock.callCount(), 0);
    events.emit("kernel", {});
    await Promise.resolve();
    assert.equal(warmMathJax.mock.callCount(), 0);
  });
});

describe("MathJax package lifetime", () => {
  let pack, store, createSession, session;

  beforeEach(async (t) => {
    if (lumine.packages.isPackageLoaded(PACKAGE_NAME)) {
      await lumine.packages.unloadPackage(PACKAGE_NAME);
    }
    session = {
      warm: t.mock.fn(async () => {}),
      renderLatexRuns: t.mock.fn(async () => []),
      dispose: t.mock.fn(),
    };
    createSession = t.mock.method(lumine.tools.math, "createSession", () => session);
    pack = await lumine.packages.startPackage(PACKAGE_PATH);
    store = requirePackage("./lib/store");
  });

  afterEach(async () => {
    if (lumine.packages.isPackageLoaded(PACKAGE_NAME)) {
      await lumine.packages.unloadPackage(PACKAGE_NAME);
    }
  });

  it("does not request a math session when activated without a kernel", () => {
    assert.equal(pack.mainActivated, true);
    assert.equal(createSession.mock.callCount(), 0);
  });

  it("uses the warmed session for LaTeX and releases it once on deactivation", async () => {
    store.emitter.emit("did-add-kernel", {});
    await Promise.resolve();
    await requirePackage("./lib/output/math-session").renderLatexRuns("$x$");
    assert.equal(createSession.mock.callCount(), 1);
    assert.deepEqual(createSession.mock.calls[0].arguments, [{ inlineBreaks: true }]);
    assert.equal(session.warm.mock.callCount(), 1);
    assert.equal(session.renderLatexRuns.mock.callCount(), 1);
    await lumine.packages.deactivatePackage(PACKAGE_NAME);
    assert.equal(session.dispose.mock.callCount(), 1);
  });

  it("disposes a session first used by kernel-free output", async () => {
    assert.equal(store.runningKernels.length, 0);
    await requirePackage("./lib/output/math-session").renderLatexRuns("$x$");
    assert.equal(createSession.mock.callCount(), 1);
    await lumine.packages.deactivatePackage(PACKAGE_NAME);
    assert.equal(session.dispose.mock.callCount(), 1);
  });

  it("does not retain the old warm-up observer across package generations", async () => {
    const oldStore = store;
    await lumine.packages.unloadPackage(PACKAGE_NAME);
    pack = await lumine.packages.startPackage(PACKAGE_PATH);
    store = requirePackage("./lib/store");
    oldStore.emitter.emit("did-add-kernel", {});
    await Promise.resolve();
    assert.equal(createSession.mock.callCount(), 0);
    store.emitter.emit("did-add-kernel", {});
    await Promise.resolve();
    assert.equal(createSession.mock.callCount(), 1);
    assert.equal(session.warm.mock.callCount(), 1);
  });
});
