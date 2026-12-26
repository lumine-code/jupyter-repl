const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { Emitter, CompositeDisposable } = require("lumine");
let JupyterProvider, store;

// `jupyter.kernel` is the seam the panels move across when they become their
// own packages, so it has to answer the questions a panel actually asks. Two
// of them it answered wrongly: asking for the active kernel when none was
// running threw rather than returning null, and subscribing returned nothing,
// so the documented example added undefined to a CompositeDisposable.

function fakeInternalKernel(name = "Python 3") {
  const wrapper = {
    displayName: name,
    language: "python",
    grammar: { name: "Python", scopeName: "source.python" },
  };
  return {
    displayName: name,
    grammar: wrapper.grammar,
    getPluginWrapper: () => wrapper,
    shutdown() {
      this.shutDown = true;
    },
    destroy() {
      this.destroyed = true;
    },
    // As the real Kernel does: ask, wait, then tear down regardless.
    async shutdownAndDestroy() {
      this.shutdown();
      this.destroy();
    },
  };
}

describe("real JupyterKernel wrapper teardown", () => {
  const JupyterKernel = require("../../lib/plugin-api/jupyter-kernel");

  // The monitor's shutdown button goes through the wrapper. Shutdown that
  // only sent the request left the dead kernel registered: still listed,
  // and with files still mapped to it, so the next run executed into the
  // corpse instead of starting a fresh kernel.
  it("shutdown releases the kernel, not just the process", async () => {
    const internal = {
      shutDown: false,
      destroyed: false,
      shutdown() {
        this.shutDown = true;
      },
      destroy() {
        this.destroyed = true;
      },
      async shutdownAndDestroy() {
        this.shutdown();
        this.destroy();
      },
    };
    const wrapper = new JupyterKernel(internal);

    await wrapper.shutdown();

    assert.equal(internal.shutDown, true);
    assert.equal(internal.destroyed, true);
  });

  it("names the kernel by the id the window gave it", () => {
    // displayName is the kernelspec's, so two Python 3 kernels share it, and
    // getConnectionFile() throws for one reached over a websocket.
    assert.equal(new JupyterKernel({ id: "kernel-3" }).id, "kernel-3");
  });

  it("returns a disposable destruction subscription", (t) => {
    const emitter = new Emitter();
    const wrapper = new JupyterKernel({ emitter });
    const destroyed = t.mock.fn();
    const subscription = wrapper.onDidDestroy(destroyed);
    const composite = new CompositeDisposable();

    assert.doesNotThrow(() => composite.add(subscription));
    emitter.emit("did-destroy");
    assert.ok(destroyed.mock.callCount() > 0);

    composite.dispose();
    emitter.dispose();
  });
});

// Everything from iopub reaches the callback already in notebook format, and
// the kernel's own control messages are the ones carrying `stream`. Collecting
// on `result.data` — as this did — kept only execute_result and display_data:
// a stream output holds its content in `text` and an error output in
// ename/evalue/traceback, so everything printed and every traceback went
// missing, while the execution_count control message was pushed as output.
describe("Jupyter session execution requests", () => {
  const JupyterKernel = require("../../lib/plugin-api/jupyter-kernel");

  let internal, wrapper, emit;

  const STREAM = { output_type: "stream", name: "stdout", text: "hello\n" };
  const RESULT = { output_type: "execute_result", data: { "text/plain": "42" } };
  const ERROR = {
    output_type: "error",
    ename: "ValueError",
    evalue: "no",
    traceback: ["Traceback…", "ValueError: no"],
  };

  beforeEach(() => {
    internal = {
      execute(code, onResults) {
        emit = onResults;
      },
    };
    wrapper = new JupyterKernel(internal);
  });

  it("keeps what the code printed", async () => {
    const request = wrapper.request({ type: "execute", purpose: "user", code: "print('hello')" });
    const answer = request.done;
    await Promise.resolve();
    emit({ data: 1, stream: "execution_count" });
    emit(STREAM);
    emit({ data: "ok", stream: "status" });
    emit({ output_type: "status", execution_state: "idle" });

    const { status, outputs, executionCount } = await answer;
    assert.equal(status, "ok");
    assert.deepEqual(outputs, [STREAM]);
    assert.equal(executionCount, 1);
  });

  it("keeps a rich result alongside a stream", async () => {
    const request = wrapper.request({
      type: "execute",
      purpose: "user",
      code: "print('hello'); 42",
    });
    const answer = request.done;
    await Promise.resolve();
    emit(STREAM);
    emit(RESULT);
    emit({ data: "ok", stream: "status" });
    emit({ output_type: "status", execution_state: "idle" });

    assert.deepEqual((await answer).outputs, [STREAM, RESULT]);
  });

  it("keeps the traceback, and reports the error on its own", async () => {
    const request = wrapper.request({
      type: "execute",
      purpose: "user",
      code: "raise ValueError('no')",
    });
    const answer = request.done;
    await Promise.resolve();
    emit(ERROR);
    emit({ data: "error", stream: "status" });
    emit({ output_type: "status", execution_state: "idle" });

    const { status, outputs, error } = await answer;
    assert.equal(status, "error");
    assert.deepEqual(outputs, [ERROR]);
    assert.deepEqual(error, {
      ename: "ValueError",
      evalue: "no",
      traceback: ["Traceback…", "ValueError: no"],
    });
  });

  it("does not mistake the execution count for output", async () => {
    const request = wrapper.request({ type: "execute", purpose: "user", code: "1" });
    const answer = request.done;
    await Promise.resolve();
    emit({ data: 7, stream: "execution_count" });
    emit({ data: "ok", stream: "status" });
    emit({ output_type: "status", execution_state: "idle" });

    const { outputs, executionCount } = await answer;
    assert.deepEqual(outputs, []);
    assert.equal(executionCount, 7);
  });

  it("collects late IOPub output when the shell reply arrives first", async () => {
    let settled = false;
    const request = wrapper.request({
      type: "execute",
      purpose: "user",
      code: "print('hello'); 42",
    });
    const answer = request.done;
    await Promise.resolve();
    answer.then(() => {
      settled = true;
    });
    emit({ data: "ok", stream: "status" });
    await Promise.resolve();
    assert.equal(settled, false);

    emit({ data: 8, stream: "execution_count" });
    emit(STREAM);
    emit(RESULT);
    emit({ output_type: "status", execution_state: "idle" });

    const result = await answer;
    assert.equal(result.status, "ok");
    assert.deepEqual(result.outputs, [STREAM, RESULT]);
    assert.equal(result.executionCount, 8);
  });

  it("keeps an error that arrives after its shell reply", async () => {
    const request = wrapper.request({
      type: "execute",
      purpose: "user",
      code: "raise ValueError('no')",
    });
    const answer = request.done;
    await Promise.resolve();
    emit({ data: "error", stream: "status" });
    emit(ERROR);
    emit({ output_type: "status", execution_state: "idle" });

    assert.equal((await answer).error.ename, "ValueError");
    assert.deepEqual((await answer).outputs, [ERROR]);
  });

  it("also settles when the IOPub idle arrives before the reply", async () => {
    const request = wrapper.request({ type: "execute", purpose: "user", code: "1" });
    const answer = request.done;
    await Promise.resolve();
    emit(RESULT);
    emit({ output_type: "status", execution_state: "idle" });
    emit({ data: "ok", stream: "status" });

    assert.deepEqual((await answer).outputs, [RESULT]);
  });

  it("releases its timeout when sending throws synchronously", async (t) => {
    t.mock.method(internal, "execute", () => {
      throw new Error("middleware failed");
    });
    t.mock.method(window, "clearTimeout");

    const request = wrapper.request({
      type: "execute",
      purpose: "user",
      code: "1",
      timeoutMs: 5000,
    });
    const result = await request.done;
    assert.equal(result.status, "error");
    assert.equal(result.error.evalue, "middleware failed");

    assert.ok(window.clearTimeout.mock.callCount() > 0);
  });

  describe("when the kernel never replies", () => {
    beforeEach(() => {});

    // Without a timeout the promise stays pending for the life of the window,
    // which is what `while True:` in a cell used to do to every caller.
    it("gives up, keeping whatever arrived", async () => {
      const request = wrapper.request({
        type: "execute",
        purpose: "user",
        code: "while True: pass",
        timeoutMs: 20,
      });
      const answer = request.done;
      await Promise.resolve();
      emit(STREAM);

      const { status, outputs } = await answer;
      assert.equal(status, "timeout");
      assert.deepEqual(outputs, [STREAM]);
    });

    it("does not give up on a kernel that answers in time", async () => {
      const request = wrapper.request({
        type: "execute",
        purpose: "user",
        code: "1",
        timeoutMs: 5000,
      });
      const answer = request.done;
      await Promise.resolve();
      emit({ data: "ok", stream: "status" });
      emit({ output_type: "status", execution_state: "idle" });

      assert.equal((await answer).status, "ok");
    });

    // The execution runs on after the timeout — that is what a timeout means
    // here — but nothing will read this array again. The runaway loop a
    // timeout exists for would fill it until the kernel was restarted.
    it("stops collecting output once it has given up", async () => {
      const request = wrapper.request({
        type: "execute",
        purpose: "user",
        code: "while True: print(1)",
        timeoutMs: 20,
      });
      const answer = request.done;
      await Promise.resolve();
      emit(STREAM);
      const { outputs } = await answer;
      assert.equal(outputs.length, 1);

      for (let i = 0; i < 100; i++) {
        emit(STREAM);
      }

      assert.equal(outputs.length, 1);
    });

    // A late reply must not resolve a promise that already settled as a
    // timeout, nor undo the guard above.
    it("ignores a reply that arrives after it gave up", async () => {
      const request = wrapper.request({
        type: "execute",
        purpose: "user",
        code: "slow()",
        timeoutMs: 20,
      });
      const answer = request.done;
      await Promise.resolve();
      const settled = await answer;
      assert.equal(settled.status, "timeout");

      emit(STREAM);
      emit({ data: "ok", stream: "status" });

      assert.equal(settled.outputs.length, 0);
      assert.equal((await answer).status, "timeout");
    });
  });
});

describe("jupyter.kernel service", () => {
  let emitter;
  let provider;
  let previousKernels;

  beforeEach(() => {
    JupyterProvider = require("../../lib/plugin-api/jupyter-provider");
    store = require("../../lib/store");
    emitter = new Emitter();
    provider = new JupyterProvider(emitter);
    previousKernels = store.runningKernels;
    store.runningKernels = [];
  });

  afterEach(() => {
    store.runningKernels = previousKernels;
    emitter.dispose();
  });

  it("reports no active kernel as null rather than throwing", () => {
    // A panel asks this before anything is running, every time.
    assert.doesNotThrow(() => provider.getActiveKernel());
    assert.equal(provider.getActiveKernel(), null);
  });

  it("hands out the plugin wrapper for the active kernel", () => {
    const internal = fakeInternalKernel();
    Object.defineProperty(store, "kernel", { get: () => internal, configurable: true });

    assert.equal(provider.getActiveKernel(), internal.getPluginWrapper());

    delete store.kernel;
  });

  it("returns a disposable subscription that stops firing", () => {
    const seen = [];
    const subscription = provider.onDidChangeKernel((kernel) => seen.push(kernel));

    // The documented example composes this; undefined would throw here.
    const composite = new CompositeDisposable();
    assert.doesNotThrow(() => composite.add(subscription));

    const internal = fakeInternalKernel();
    emitter.emit("did-change-kernel", internal);
    emitter.emit("did-change-kernel", null);
    assert.deepEqual(seen, [internal.getPluginWrapper(), null]);

    composite.dispose();
    emitter.emit("did-change-kernel", internal);
    assert.equal(seen.length, 2);
  });

  it("observes the active kernel: current value first, changes after", () => {
    const internal = fakeInternalKernel();
    Object.defineProperty(store, "kernel", { get: () => internal, configurable: true });

    const seen = [];
    const subscription = provider.observeActiveKernel((kernel) => seen.push(kernel));

    // The current value replays immediately — a consumer that renders state
    // must not depend on subscribing before the first change.
    assert.deepEqual(seen, [internal.getPluginWrapper()]);

    emitter.emit("did-change-kernel", null);
    assert.deepEqual(seen, [internal.getPluginWrapper(), null]);

    subscription.dispose();
    delete store.kernel;
  });

  it("lists the running kernels as wrappers", () => {
    const one = fakeInternalKernel("Python 3");
    const two = fakeInternalKernel("R");
    store.runningKernels = [one, two];

    assert.deepEqual(provider.getRunningKernels(), [
      one.getPluginWrapper(),
      two.getPluginWrapper(),
    ]);
  });

  it("announces kernels arriving and leaving", () => {
    const added = [];
    const removed = [];
    const subscriptions = new CompositeDisposable(
      provider.onDidAddKernel((kernel) => added.push(kernel)),
      provider.onDidRemoveKernel((kernel) => removed.push(kernel)),
    );

    const internal = fakeInternalKernel();
    store.emitter.emit("did-add-kernel", internal);
    store.emitter.emit("did-remove-kernel", internal);

    assert.deepEqual(added, [internal.getPluginWrapper()]);
    assert.deepEqual(removed, [internal.getPluginWrapper()]);
    subscriptions.dispose();
  });

  it("maps a wrapper back to the files its kernel serves", (t) => {
    const internal = fakeInternalKernel();
    store.runningKernels = [internal];
    t.mock.method(
      store,
      "getFilesForKernel",
      (
        (value) => () =>
          value
      )(["/tmp/a.py"]),
    );

    assert.deepEqual(provider.getFilesForKernel(internal.getPluginWrapper()), ["/tmp/a.py"]);
    // A wrapper this window does not know about has no files, and no throw.
    assert.deepEqual(provider.getFilesForKernel({}), []);
  });

  it("shuts every kernel down when asked", async () => {
    const one = fakeInternalKernel("Python 3");
    const two = fakeInternalKernel("R");
    store.runningKernels = [one, two];

    provider.shutdownAllKernels();
    await Promise.resolve();

    assert.equal(one.shutDown, true);
    assert.equal(one.destroyed, true);
    assert.equal(two.destroyed, true);
  });
});

describe("introspection through the plugin API", () => {
  const JupyterKernel = require("../../lib/plugin-api/jupyter-kernel");

  // The transports settle their own requests when a kernel goes away, but two
  // cases are past their reach: a websocket connection that drops without
  // JupyterLab disposing its futures, and a plugin middleware that never calls
  // the callback it was handed. Left unbounded, either leaves the promise
  // pending for the life of the window — and service consumers await it.
  function silentKernel() {
    return { complete() {}, inspect() {} };
  }

  it("resolves a completion that is never answered", async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });

    const kernel = new JupyterKernel(silentKernel());
    const pending = kernel.request({
      type: "complete",
      purpose: "query",
      code: "np.a",
      timeoutMs: 50,
    }).done;
    await Promise.resolve();

    t.mock.timers.tick(50);
    await Promise.resolve();

    assert.equal((await pending).status, "timeout");
    assert.deepEqual((await pending).data, { matches: [] });
  });

  it("resolves an inspection that is never answered", async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });

    const kernel = new JupyterKernel(silentKernel());
    const pending = kernel.request({
      type: "inspect",
      purpose: "query",
      code: "np.array",
      cursorPos: 8,
      timeoutMs: 50,
    }).done;
    await Promise.resolve();

    t.mock.timers.tick(50);
    await Promise.resolve();

    assert.equal((await pending).status, "timeout");
    assert.deepEqual((await pending).data, { data: {}, found: false });
  });

  it("defaults to a timeout even when none is asked for", async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });

    const kernel = new JupyterKernel(silentKernel());
    const pending = kernel.request({ type: "complete", purpose: "query", code: "np.a" }).done;
    await Promise.resolve();

    t.mock.timers.tick(JupyterKernel.INTROSPECT_TIMEOUT_MS);
    await Promise.resolve();

    assert.equal((await pending).status, "timeout");
    assert.deepEqual((await pending).data, { matches: [] });
  });

  it("hands back the kernel's own answer when it arrives first", async () => {
    const kernel = new JupyterKernel({
      complete: (code, callback) => callback({ matches: ["np.array"] }),
    });

    const result = await kernel.request({ type: "complete", purpose: "query", code: "np.a" }).done;
    assert.equal(result.status, "ok");
    assert.deepEqual(result.data, { matches: ["np.array"] });
  });

  it("ignores an answer that arrives after the timeout", async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });

    let answer = null;
    const kernel = new JupyterKernel({
      complete: (code, callback) => {
        answer = callback;
      },
    });
    const pending = kernel.request({
      type: "complete",
      purpose: "query",
      code: "np.a",
      timeoutMs: 50,
    }).done;
    await Promise.resolve();

    t.mock.timers.tick(50);
    await Promise.resolve();
    answer({ matches: ["too late"] });

    assert.equal((await pending).status, "timeout");
    assert.deepEqual((await pending).data, { matches: [] });
  });

  it("waits indefinitely when the timeout is turned off", async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });

    // `execute`'s default, for a caller that knows what it is waiting for.
    let settled = false;
    const kernel = new JupyterKernel(silentKernel());

    kernel
      .request({ type: "complete", purpose: "query", code: "np.a", timeoutMs: 0 })
      .done.then(() => {
        settled = true;
      });
    t.mock.timers.tick(JupyterKernel.INTROSPECT_TIMEOUT_MS * 10);
    await Promise.resolve();

    assert.equal(settled, false);
  });
});
