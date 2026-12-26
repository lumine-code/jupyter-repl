const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const etch = require("@lumine-code/etch");
const Kernel = require("../../lib/kernel");
const OutputStore = require("../../lib/store/output");
const ResultViewComponent = require("../../lib/components/result-view/result-view");

// A result bubble owns its execution lifecycle outright: queued -> running ->
// ok | error, driven only by the messages of its own execution. It never
// consults the kernel's execution state — which is what lets that state mean
// whatever the kernel process is doing, on a kernel other clients share.

// The transport is fed messages by hand. They pass the middleware's message
// validation, so they carry the full envelope a kernel would send.
function FakeTransport() {
  const KernelTransport = require("../../lib/kernel-transport");
  return new (class extends KernelTransport {
    constructor() {
      super({ language: "python", display_name: "Python 3" }, null);
      this.restarted = 0;
      this.setLifecycle("ready");
      this.setExecutionState("idle");
    }

    execute(code, onResults) {
      this.onResults = onResults;
    }

    executeWatch(code, onResults) {
      this.watchOnResults = onResults;
    }

    async restart() {
      this.restarted++;
      this.setLifecycle("restarting");
      this.emitDidResetComms("Kernel restarted");
      await Promise.resolve();
      this.setLifecycle("ready");
      return true;
    }

    deliver(message, channel) {
      this.onResults(message, channel);
    }

    deliverInput(executionCount) {
      this.deliver(
        {
          header: { msg_id: "in", msg_type: "execute_input" },
          parent_header: { msg_id: "execute_1", msg_type: "execute_request" },
          content: { execution_count: executionCount },
        },
        "iopub",
      );
    }

    deliverReply(status, executionCount) {
      this.deliver(
        {
          header: { msg_id: "re", msg_type: "execute_reply" },
          parent_header: { msg_id: "execute_1", msg_type: "execute_request" },
          content: { status, execution_count: executionCount },
        },
        "shell",
      );
    }

    deliverIdle() {
      this.deliver(
        {
          header: { msg_id: "st", msg_type: "status" },
          parent_header: { msg_id: "execute_1", msg_type: "execute_request" },
          content: { execution_state: "idle" },
        },
        "iopub",
      );
    }
  })();
}

describe("the execution lifecycle of a result store", () => {
  it("starts queued, runs on execute_input, and settles on the reply", () => {
    const store = new OutputStore();
    assert.equal(store.status, "queued");

    store.appendOutput({ data: 1, stream: "execution_count" });
    assert.equal(store.status, "running");

    store.appendOutput({ data: "ok", stream: "status" });
    assert.equal(store.status, "ok");
  });

  it("keeps a settled status when the execute_input notification arrives late", () => {
    // Shell and iopub are separate sockets, so for a fast cell the reply can
    // land before iopub delivers execute_input. The late start notification
    // must not drag a settled bubble back to a spinner it will never leave.
    const store = new OutputStore();
    store.appendOutput({ data: "ok", stream: "status" });
    store.appendOutput({ data: 1, stream: "execution_count" });

    assert.equal(store.status, "ok");
    assert.equal(store.executionCount, 1);
  });

  it("renders each stage without consulting any kernel", () => {
    const store = new OutputStore();
    const component = new ResultViewComponent({
      store,
      editor: null,
      destroy: () => {},
      showResult: true,
    });
    component.layout.updatePosition({
      editorWidth: 800,
      lineLength: 0,
      charWidth: 8,
      lineHeight: 16,
    });

    assert.equal(component.element.classList.contains("queued"), true);

    store.appendOutput({ data: 1, stream: "execution_count" });
    etch.updateSync(component);
    assert.equal(component.element.classList.contains("spinner"), true);

    store.appendOutput({ data: "error", stream: "status" });
    etch.updateSync(component);
    assert.equal(component.element.classList.contains("icon-x"), true);

    component.destroy();
  });
});

describe("cross-socket message order", () => {
  it("settles the bubble whichever socket wins the race", () => {
    // A real kernel's reply travels on the shell socket and everything else
    // on iopub; nothing orders one stream against the other. Deliver the
    // reply first — the fast-cell case — and the store must still end ok.
    const transport = new FakeTransport();
    const kernel = new (require("../../lib/kernel"))(transport);
    const store = new OutputStore();
    kernel.execute("1", (result) => store.appendOutput(result));

    transport.deliverReply("ok", 1);
    transport.deliverInput(1);
    transport.deliverIdle();

    assert.equal(store.status, "ok");
    assert.ok(kernel._inFlight.size === 0);
    transport.destroy();
  });
});

describe("settling in-flight executions", () => {
  let transport;
  let kernel;
  let results;

  beforeEach(() => {
    transport = new FakeTransport();
    kernel = new (require("../../lib/kernel"))(transport);
    results = [];
    kernel.execute("1 + 1", (result) => results.push(result));
  });

  afterEach(() => {
    transport.destroy();
  });

  const statuses = () => results.filter((r) => r.stream === "status").map((r) => r.data);
  const idles = () =>
    results.filter((r) => r.output_type === "status" && r.execution_state === "idle");
  const errors = () => results.filter((r) => r.output_type === "error");

  it("restart settles the execution with an error, a status, and an idle", async () => {
    assert.equal(await kernel.restart(), true);

    assert.equal(errors().length, 1);
    assert.equal(errors()[0].evalue, "Kernel restarted");
    assert.deepEqual(statuses(), ["error"]);
    assert.equal(idles().length, 1);
    assert.ok(kernel._inFlight.size === 0);
    assert.equal(transport.restarted, 1);
  });

  it("shares the active restart with a synchronously reentrant observer", async () => {
    let reentrant;
    const session = kernel.getPluginWrapper();
    const generation = session.generation;
    const subscription = session.onDidChangeConnectionState((state) => {
      if (state === "ready") reentrant = session.restart();
    });

    const restart = session.restart();
    assert.equal(await restart, true);
    assert.equal(reentrant, restart);
    assert.equal(transport.restarted, 1);
    assert.equal(session.generation, generation + 1);
    assert.equal(session.connectionState, "ready");
    subscription.dispose();
  });

  it("settles middleware executions when a delayed restart retires the generation", async () => {
    const { promise: resume, resolve } = Promise.withResolvers();
    kernel.addMiddleware({
      async restart(next) {
        await resume;
        return next.restart();
      },
    });

    const restart = kernel.restart();
    assert.equal(transport.lifecycle, "ready");
    assert.ok(errors().length === 0);
    resolve();
    assert.equal(await restart, true);
    assert.equal(errors().length, 1);
    assert.equal(idles().length, 1);
  });

  it("keeps an execution alive when middleware declines the restart", async () => {
    kernel.addMiddleware({ restart: () => false });
    assert.equal(await kernel.restart(), false);
    assert.ok(transport.restarted === 0);
    assert.ok(errors().length === 0);

    transport.deliverReply("ok", 1);
    transport.deliverIdle();
    assert.deepEqual(statuses(), ["ok"]);
    assert.equal(idles().length, 1);
  });

  it("reserves shutdown before observers can restart or request another shutdown", async (testContext) => {
    transport.invalidatePendingRequests = () => transport.setLifecycle("shutting-down");
    const transportShutdown = testContext.mock.method(transport, "shutdown", async () => {});
    let restart;
    let reentrantShutdown;
    const session = kernel.getPluginWrapper();
    session.onDidChangeConnectionState((state) => {
      if (state !== "shutting-down") return;
      restart = session.restart();
      reentrantShutdown = session.shutdown();
    });

    const shutdown = session.shutdown();
    assert.equal(reentrantShutdown, shutdown);
    assert.equal(await restart, false);
    await shutdown;
    assert.ok(transport.restarted === 0);
    assert.equal(transportShutdown.mock.callCount(), 1);
  });

  it("a lost kernel process settles the execution the same way", () => {
    transport.emitDidLoseKernel("Kernel process exited");

    assert.equal(errors()[0].evalue, "Kernel process exited");
    assert.deepEqual(statuses(), ["error"]);
    assert.equal(idles().length, 1);
  });

  it("removes an attachment that the transport cannot safely reuse", async (testContext) => {
    const session = kernel.getPluginWrapper();
    const destroyed = testContext.mock.fn();
    session.onDidDestroy(destroyed);

    transport.emitDidLoseKernel("Remote restart did not settle", { detach: true });
    assert.deepEqual(
      errors().map((error) => error.evalue),
      ["Remote restart did not settle"],
    );
    assert.equal(session.isDestroyed(), true);
    assert.equal(destroyed.mock.callCount(), 1);
    assert.equal(await session.restart(), false);
  });

  it("ignores messages that straggle in after an abort", () => {
    kernel.abortInFlight("Kernel restarted");
    const settledCount = results.length;

    transport.deliverReply("ok", 1);
    transport.deliverIdle();

    assert.equal(results.length, settledCount);
  });

  it("a completed execution is not settled again", () => {
    transport.deliverInput(1);
    transport.deliverReply("ok", 1);
    transport.deliverIdle();
    assert.ok(kernel._inFlight.size === 0);
    const settledCount = results.length;

    kernel.abortInFlight("Kernel restarted");

    assert.equal(results.length, settledCount);
  });

  it("resolves an awaiting createResultAsync instead of hanging it", async () => {
    // Minimal editor stand-in: inline=false takes the no-bubble path, so only
    // the kernel wiring is exercised.
    const resolution = require("../../lib/result").createResultAsync(
      { editor: {}, kernel, markers: null },
      { code: "sleep(9999)", row: 0, cellType: "code", inline: false },
    );

    await Promise.resolve();
    assert.equal(kernel._inFlight.size, 2);
    kernel.restart();

    const { success } = await resolution;
    assert.equal(success, false);
  });
});

describe("settling in-flight watches", () => {
  // A watch is an execution too: a restart or a dead process must settle it,
  // or the consumer's one-fetch-at-a-time latch — and the kernel's own
  // watch-refetch hold — stay latched for the life of the window.
  let transport;
  let kernel;
  let results;

  const deliverWatchIdle = () =>
    transport.watchOnResults(
      {
        header: { msg_id: "ws", msg_type: "status" },
        parent_header: { msg_id: "w1", msg_type: "execute_request" },
        content: { execution_state: "idle" },
      },
      "iopub",
    );

  const deliverWatchReply = () =>
    transport.watchOnResults(
      {
        header: { msg_id: "wr", msg_type: "execute_reply" },
        parent_header: { msg_id: "w1", msg_type: "execute_request" },
        content: { status: "ok" },
      },
      "shell",
    );

  beforeEach(() => {
    transport = new FakeTransport();
    kernel = new (require("../../lib/kernel"))(transport);
    results = [];
    kernel.executeWatch("len(x)", (result) => results.push(result));
  });

  afterEach(() => {
    transport.destroy();
  });

  it("retires a completed watch like any execution", () => {
    assert.equal(kernel._inFlight.size, 1);

    deliverWatchReply();
    deliverWatchIdle();

    assert.ok(kernel._inFlight.size === 0);
    assert.ok(kernel._watchExecutionDepth === 0);
  });

  it("abortInFlight settles an outstanding watch", () => {
    kernel.abortInFlight("Kernel restarted");

    const errors = results.filter((r) => r.output_type === "error");
    const idles = results.filter((r) => r.output_type === "status" && r.execution_state === "idle");
    assert.equal(errors.length, 1);
    assert.equal(errors[0].evalue, "Kernel restarted");
    assert.equal(idles.length, 1);
    assert.ok(kernel._inFlight.size === 0);
  });

  it("a watch aborted between its reply and its idle still releases the hold", () => {
    // The reply marks the entry settled, and abortInFlight used to skip
    // settled entries outright — but the depth release rides exclusively on
    // an idle result, and the straggler guard drops whatever the transport
    // synthesizes later. Aborted in that window, the watch pinned
    // _watchExecutionDepth forever and every watch pane stopped refetching
    // for the life of the kernel.
    deliverWatchReply();
    assert.equal(kernel._watchExecutionDepth, 1);

    kernel.abortInFlight("Kernel restarted");

    assert.ok(kernel._watchExecutionDepth === 0);
    assert.ok(kernel._inFlight.size === 0);
  });

  it("an aborted watch releases the refetch hold", (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });

    let refetches = 0;
    kernel.onDidBecomeIdle(() => refetches++);

    kernel.abortInFlight("Kernel restarted");
    assert.ok(kernel._watchExecutionDepth === 0);

    // The next real idle refetches again instead of being held forever.
    transport.setExecutionState("busy");
    transport.setExecutionState("idle");
    t.mock.timers.tick(Kernel.WATCH_REFETCH_DEBOUNCE_MS + 50);
    assert.equal(refetches, 1);
  });

  it("settles the entries behind a consumer that throws mid-abort", () => {
    // Everything in the loop is already out of the map; a throw that aborted
    // it left the entries behind it unreachable by any future settle.
    const settled = [];
    kernel._inFlight.set("boom", {
      settled: false,
      idleSeen: false,
      onResults: () => {
        throw new Error("consumer blew up");
      },
    });
    kernel._inFlight.set("after", {
      settled: false,
      idleSeen: false,
      onResults: (result) => settled.push(result),
    });

    assert.doesNotThrow(() => kernel.abortInFlight("Kernel restarted"));

    assert.equal(
      settled.some((r) => r.output_type === "status"),
      true,
    );
    assert.ok(kernel._inFlight.size === 0);
  });

  it("ignores watch messages that straggle in after an abort", () => {
    kernel.abortInFlight("Kernel restarted");
    const settledCount = results.length;

    deliverWatchReply();
    deliverWatchIdle();

    assert.equal(results.length, settledCount);
    assert.ok(kernel._watchExecutionDepth === 0);
  });
});

describe("the kernel-wide idle signal", () => {
  let transport;
  let kernel;
  let refetches;

  beforeEach(() => {
    transport = new FakeTransport();
    kernel = new (require("../../lib/kernel"))(transport);
    refetches = 0;
    kernel.onDidBecomeIdle(() => refetches++);
  });

  afterEach(() => {
    transport.destroy();
  });

  it("coalesces a burst of any client's idles into one refetch", (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });

    // A chatty console produces busy/idle pairs many times a second; watches
    // and the variable explorer only need the state after the last one.
    transport.setExecutionState("busy");
    transport.setExecutionState("idle");
    transport.setExecutionState("busy");
    transport.setExecutionState("idle");

    assert.ok(refetches === 0);
    t.mock.timers.tick(Kernel.WATCH_REFETCH_DEBOUNCE_MS + 50);
    assert.equal(refetches, 1);
  });

  it("does not let a watch refetch re-trigger the watches", (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });

    // The watch execution's own busy/idle transition arrives while the watch
    // is outstanding; refetching on it would run the watches off their own
    // completions, without end.
    kernel.executeWatch("len(x)", () => {});
    transport.setExecutionState("busy");
    transport.setExecutionState("idle");
    t.mock.timers.tick(Kernel.WATCH_REFETCH_DEBOUNCE_MS + 50);
    assert.ok(refetches === 0);

    // The watch completes; the next real idle refetches again.
    transport.watchOnResults(
      {
        header: { msg_id: "ws", msg_type: "status" },
        parent_header: { msg_id: "w1", msg_type: "execute_request" },
        content: { execution_state: "idle" },
      },
      "iopub",
    );
    transport.setExecutionState("busy");
    transport.setExecutionState("idle");
    t.mock.timers.tick(Kernel.WATCH_REFETCH_DEBOUNCE_MS + 50);
    assert.equal(refetches, 1);
  });

  it("freezes the finished span for any client's cell", (testContext) => {
    let now = 1000;
    testContext.mock.method(Date, "now", () => now);

    transport.setExecutionState("busy");
    now = 3500;
    transport.setExecutionState("idle");

    assert.equal(transport.lastExecutionTime, "2.500 sec");
  });
});

describe("per-execution durations", () => {
  it("measures each execution from its own start", (testContext) => {
    const transport = new FakeTransport();
    const kernel = new (require("../../lib/kernel"))(transport);

    let now = 1000;
    testContext.mock.method(Date, "now", () => now);

    const first = kernel.execute("a", () => {});
    const firstTransportCallback = transport.onResults;
    const second = kernel.execute("b", () => {});
    const secondTransportCallback = transport.onResults;

    // First cell starts at t=2000, second at t=5000, first replies at t=6000:
    // the first cell took 4000 ms and must not be measured from the second's
    // start, which the old shared clock would have done.
    now = 2000;
    firstTransportCallback(
      {
        header: { msg_id: "i1", msg_type: "execute_input" },
        parent_header: { msg_id: "e1", msg_type: "execute_request" },
        content: { execution_count: 1 },
      },
      "iopub",
    );
    now = 5000;
    secondTransportCallback(
      {
        header: { msg_id: "i2", msg_type: "execute_input" },
        parent_header: { msg_id: "e2", msg_type: "execute_request" },
        content: { execution_count: 2 },
      },
      "iopub",
    );
    now = 6000;
    firstTransportCallback(
      {
        header: { msg_id: "r1", msg_type: "execute_reply" },
        parent_header: { msg_id: "e1", msg_type: "execute_request" },
        content: { status: "ok", execution_count: 1 },
      },
      "shell",
    );

    assert.equal(first.durationMs, 4000);
    assert.equal(second.durationMs, null);

    transport.destroy();
  });
});

describe("execution cleanup when callbacks or middleware fail", () => {
  let transport;
  let kernel;

  beforeEach(() => {
    transport = new FakeTransport();
    kernel = new (require("../../lib/kernel"))(transport);
  });

  afterEach(() => kernel.destroy());

  it("removes an execution rejected synchronously by middleware", () => {
    kernel.addMiddleware({
      execute() {
        throw new Error("middleware failed");
      },
    });

    assert.throws(
      () => kernel.execute("1", () => {}),
      (error) => error instanceof Error && error.message === "middleware failed",
    );
    assert.ok(kernel._inFlight.size === 0);
  });

  it("releases the watch hold when the transport throws while sending", (testContext) => {
    testContext.mock.method(transport, "executeWatch", () => {
      throw new Error("send failed");
    });

    assert.throws(
      () => kernel.executeWatch("x", () => {}),
      (error) => error instanceof Error && error.message === "send failed",
    );
    assert.ok(kernel._watchExecutionDepth === 0);
    assert.ok(kernel._inFlight.size === 0);
  });

  it("retires a finished execution even if its final callback throws", () => {
    kernel.execute("1", (result) => {
      if (result.output_type === "status") throw new Error("consumer failed");
    });
    transport.deliverReply("ok", 1);

    assert.throws(
      () => transport.deliverIdle(),
      (error) => error instanceof Error && error.message === "consumer failed",
    );
    assert.ok(kernel._inFlight.size === 0);
  });

  it("delivers terminal watch messages after a consumer rejects its abort error", (testContext) => {
    testContext.mock.method(console, "error", () => {});
    const seen = [];
    kernel.executeWatch("x", (result) => {
      if (result.output_type === "error") throw new Error("consumer failed");
      seen.push(result);
    });

    kernel.abortInFlight("Kernel restarted");

    assert.ok(
      ((items, expected) => items.some((item) => isDeepStrictEqual(item, expected)))(seen, {
        data: "error",
        stream: "status",
      }),
    );
    assert.ok(
      ((items, expected) => items.some((item) => isDeepStrictEqual(item, expected)))(seen, {
        output_type: "status",
        execution_state: "idle",
      }),
    );
    assert.ok(kernel._watchExecutionDepth === 0);
    assert.ok(kernel._inFlight.size === 0);
  });

  it("does not let one broken watch prevent the other panels from refetching", (testContext) => {
    testContext.mock.method(console, "error", () => {});
    kernel.onDidBecomeIdle(() => {
      throw new Error("watch failed");
    });
    const refetch = testContext.mock.fn();
    kernel.onDidBecomeIdle(refetch);

    kernel._callWatchCallbacks();

    assert.ok(refetch.mock.callCount() > 0);
  });

  it("settles a result even when its external output hook throws on terminal messages", async (testContext) => {
    testContext.mock.method(lumine.notifications, "addError", () => {});
    const answer = require("../../lib/result").createResultAsync(
      { editor: {}, kernel, markers: null },
      {
        code: "1",
        row: 0,
        cellType: "code",
        inline: false,
        onResult() {
          throw new Error("adapter output failed");
        },
      },
    );

    await Promise.resolve();
    assert.doesNotThrow(() => transport.deliverReply("ok", 1));
    assert.doesNotThrow(() => transport.deliverIdle());

    assert.equal((await answer).success, false);
    assert.ok(kernel._inFlight.size === 0);
    assert.equal(lumine.notifications.addError.mock.callCount(), 1);
  });

  it("settles after a renderer fails while preserving delivery to other recipients", async (testContext) => {
    testContext.mock.method(lumine.notifications, "addError", () => {});
    const onResult = testContext.mock.fn();
    const answer = require("../../lib/result").createResultAsync(
      { editor: {}, kernel, markers: {} },
      {
        code: "1",
        row: 0,
        cellType: "code",
        globalOutputStore: null,
        pendingResult: {
          appendOutput() {
            throw new Error("renderer failed");
          },
        },
        onResult,
      },
    );
    await Promise.resolve();
    transport.deliver(
      {
        header: { msg_id: "stream", msg_type: "stream" },
        parent_header: { msg_id: "execute_1", msg_type: "execute_request" },
        content: { name: "stdout", text: "before renderer failure" },
      },
      "iopub",
    );
    transport.deliverReply("ok", 1);
    transport.deliverIdle();

    assert.equal((await answer).success, false);
    assert.equal(onResult.mock.callCount(), 2);
    assert.equal(lumine.notifications.addError.mock.callCount(), 1);
  });
});

describe("kernel input request lifetime", () => {
  let transport, kernel, input;
  beforeEach((testContext) => {
    transport = new FakeTransport();
    transport.inputReply = testContext.mock.fn();
    kernel = new Kernel(transport);
    kernel.getPluginWrapper().onDidRequestInput((request) => {
      input = request;
    });
    kernel.execute("input()", () => {});
    transport.deliver(
      {
        header: { msg_id: "prompt", msg_type: "input_request" },
        parent_header: { msg_id: "execute_1", msg_type: "execute_request" },
        content: { prompt: "Name: ", password: false },
      },
      "stdin",
    );
  });
  afterEach(() => kernel.destroy());
  it("retires input on restart and refuses replies to the replacement process", (testContext) => {
    const closed = testContext.mock.fn();
    input.onDidClose(closed);
    kernel.restart();
    input.reply("late input");
    assert.equal(closed.mock.callCount(), 1);
    assert.ok(kernel._inputRequests.size === 0);
    assert.equal(transport.inputReply.mock.callCount(), 0);
  });
  it("retires input when interruption finishes its execution", (testContext) => {
    const closed = testContext.mock.fn();
    input.onDidClose(closed);
    transport.deliverReply("error", 1);
    transport.deliverIdle();
    assert.equal(closed.mock.callCount(), 1);
    assert.ok(kernel._inputRequests.size === 0);
  });
  it("sends an answer once and releases the input request", () => {
    input.reply("answer");
    input.reply("answer");
    assert.deepEqual(
      transport.inputReply.mock.calls.map((call) => call.arguments),
      [["answer"]],
    );
    assert.ok(kernel._inputRequests.size === 0);
  });
});
