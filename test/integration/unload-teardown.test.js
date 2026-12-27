const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { Disposable } = require("lumine");

// Activate by path, not by name: resolving the name would need this checkout
// linked into the packages directory, which is a property of whoever runs the
// suite rather than of the suite.
const PACKAGE_PATH = path.join(__dirname, "../..");

// An orderly unload deactivates the package, which releases the kernels' zmq
// sockets. This is the net under one that never got there — a crashed renderer
// being reloaded. Left open, those sockets make zeromq run callbacks into an
// environment that is already tearing down, and libzmq aborts the renderer:
// the user sees "The editor has crashed" whenever they restart with a kernel
// still running.
describe("teardown with a running kernel", () => {
  let store;

  beforeEach(
    async () => {
      const textGrammarPackage = await lumine.packages.activatePackage("language-text");
      await textGrammarPackage.resourceLoadPromise;
      store = require("../../lib/store");
      // The package activates on its commands, so dispatch one to trigger it.
      const activation = lumine.packages.activatePackage(PACKAGE_PATH);
      lumine.commands.dispatch(lumine.views.getView(lumine.workspace), "jupyter-repl:debug-toggle");
      await activation;
    },
    { timeout: 30000 },
  );

  afterEach(async () => {
    store.runningKernels = [];
    await lumine.packages.deactivatePackage("jupyter-repl");
  });

  // `grammar` is what the package's editor-class autorun reads off a running
  // kernel; without it the store's own reaction throws before the assertion.
  function fakeKernel() {
    const kernel = { destroyed: 0, shutdowns: 0, grammar: { name: "Python" } };
    kernel.destroy = () => kernel.destroyed++;
    kernel.shutdown = () => kernel.shutdowns++;
    return kernel;
  }

  it("destroys running kernels when the window goes away", () => {
    const kernel = fakeKernel();
    store.runningKernels.push(kernel);

    lumine.emitter.emit("will-destroy");

    assert.equal(kernel.destroyed, 1);
  });

  // `destroy()` disconnects: for a WSKernel it disposes the client session and
  // leaves the kernel running on the server. `shutdown()` is the one that ends
  // the remote session, and closing a window must never do that — the kernel
  // outliving the editor is the whole point of running one remotely.
  it("disconnects from kernels without shutting them down", () => {
    const kernel = fakeKernel();
    store.runningKernels.push(kernel);

    lumine.emitter.emit("will-destroy");

    assert.equal(kernel.destroyed, 1);
    assert.equal(kernel.shutdowns, 0);
  });

  // Destroying a kernel changes the current one, and the status bar answers
  // that with `etch.update` — which renders on the next animation frame, after
  // core's `destroy()` has nulled `lumine.workspace`. Dropping the
  // subscriptions first is what keeps that update from ever being scheduled, so
  // the order is the assertion.
  it("disposes its subscriptions before destroying the kernels", () => {
    const order = [];
    store.subscriptions.add(new Disposable(() => order.push("subscriptions")));
    const kernel = fakeKernel();
    kernel.destroy = () => order.push("kernel");
    store.runningKernels.push(kernel);

    lumine.emitter.emit("will-destroy");

    assert.deepEqual(order, ["subscriptions", "kernel"]);
  });

  it("closes pending startup transports immediately after UI subscriptions", async (t) => {
    const { KernelManager } = require("../../lib/kernels/kernel-manager");
    let manager;
    t.mock.method(KernelManager.prototype, "getAllKernelSpecsForGrammar", function () {
      manager = this;
      return Promise.resolve([]);
    });
    const editor = await lumine.workspace.open();
    store.editor = editor;
    store.grammar = editor.getGrammar();
    await lumine.commands.dispatch(
      lumine.views.getView(lumine.workspace),
      "jupyter-repl:start-local-kernel",
    );
    const order = [];
    store.subscriptions.add(new Disposable(() => order.push("subscriptions")));
    manager._pendingStarts.add({ destroy: (forUnload) => order.push(["pending", forUnload]) });
    const kernel = fakeKernel();
    kernel.destroy = (forUnload) => order.push(["running", forUnload]);
    store.runningKernels.push(kernel);

    lumine.emitter.emit("will-destroy");

    assert.deepEqual(order, ["subscriptions", ["pending", true], ["running", true]]);
    assert.equal(manager._pendingStarts.size, 0);
  });

  // `CompositeDisposable#add` is a silent no-op once disposed, and the store
  // outlives the window, so the handler has to leave a usable one behind.
  it("leaves a fresh CompositeDisposable behind", () => {
    lumine.emitter.emit("will-destroy");

    let disposed = false;
    store.subscriptions.add(new Disposable(() => (disposed = true)));
    store.subscriptions.dispose();

    assert.equal(disposed, true);
  });

  it("destroys every kernel even when one throws", (t) => {
    const thrower = {
      grammar: { name: "Python" },
      destroy() {
        throw new Error("boom");
      },
    };
    const survivor = fakeKernel();
    store.runningKernels.push(thrower, survivor);
    t.mock.method(console, "error", () => {});

    lumine.emitter.emit("will-destroy");

    assert.equal(survivor.destroyed, 1);
  });
});
