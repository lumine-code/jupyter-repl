const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { Emitter, Disposable } = require("lumine");
const KernelTransport = require("../../lib/kernel-transport");
const Kernel = require("../../lib/kernel");
const JupyterKernel = require("../../lib/plugin-api/jupyter-kernel");

class RequestTransport extends KernelTransport {
  supportsComms = false;
  requests = [];

  constructor() {
    super({ display_name: "Python", language: "python" }, { name: "Python" });
    this.setLifecycle("ready");
    this.setExecutionState("idle");
  }

  execute(code, receive) {
    const record = { code, receive, queued: false, cancelled: false };
    this.requests.push(record);
    return {
      cancelQueued: () => {
        if (!record.queued) return false;
        record.cancelled = true;
        return true;
      },
    };
  }

  executeWatch(code, receive, options) {
    const observation = this.execute(code, receive);
    this.requests.at(-1).options = options;
    return observation;
  }

  complete(code, receive) {
    const record = { code, receive };
    this.requests.push(record);
    return new Disposable(() => {
      record.receive = null;
    });
  }

  inspect(code, _cursor, receive) {
    return this.complete(code, receive);
  }

  reply(record, type, content, channel = "iopub") {
    record.receive?.(
      {
        header: { msg_id: "reply", msg_type: type },
        parent_header: {
          msg_id: "request",
          msg_type: type === "inspect_reply" ? "inspect_request" : "execute_request",
        },
        content,
      },
      channel,
    );
  }
}

describe("owned Jupyter requests", () => {
  let transport, kernel, session;
  beforeEach(() => {
    transport = new RequestTransport();
    kernel = new Kernel(transport);
    session = kernel.getPluginWrapper();
  });
  afterEach(() => kernel.destroy());

  it("publishes only the session handle and keeps identity after destruction", () => {
    const id = session.id;
    assert.equal(session._kernel, undefined);
    assert.equal(session.transport, undefined);
    assert.equal(JupyterKernel.getInternalKernel(session), kernel);
    assert.equal(JupyterKernel.isSession(session), true);
    kernel.destroy();
    assert.equal(session.id, id);
    assert.equal(JupyterKernel.getInternalKernel(session), null);
    assert.equal(session.displayName, "Python");
    assert.equal(session.isDestroyed(), true);
    assert.equal(session.connectionState, "dead");
  });

  it("lets subscribers observe synchronous outputs before completion", async (t) => {
    t.mock.method(kernel, "execute", (_code, receive) => {
      receive({ output_type: "stream", name: "stdout", text: "hello" });
      receive({ stream: "status", data: "ok" });
      receive({ output_type: "status", execution_state: "idle" });
      return { disposeObservation: t.mock.fn() };
    });
    const request = session.request({ type: "execute", purpose: "user", code: "print(1)" });
    const output = t.mock.fn();
    request.onDidOutput(output);
    assert.equal(kernel.execute.mock.callCount(), 0);
    assert.equal((await request.done).status, "ok");
    assert.deepEqual(
      output.mock.calls.map((call) => call.arguments),
      [
        [
          {
            output_type: "stream",
            name: "stdout",
            text: "hello",
          },
        ],
      ],
    );
  });

  it("cancels before sending when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const request = session.request({
      type: "execute",
      purpose: "user",
      code: "side_effect()",
      signal: controller.signal,
    });
    assert.equal((await request.done).status, "cancelled");
    assert.ok(transport.requests.length === 0);
  });

  it("removes a queued execution without interrupting another client's code", async (t) => {
    const request = session.request({ type: "execute", purpose: "user", code: "side_effect()" });
    await Promise.resolve();
    transport.requests[0].queued = true;
    const interrupt = t.mock.method(kernel, "interrupt", () => {});
    request.dispose();
    assert.equal((await request.done).status, "cancelled");
    assert.equal(transport.requests[0].cancelled, true);
    assert.ok(kernel._inFlight.size === 0);
    assert.equal(interrupt.mock.callCount(), 0);
  });

  it("stops observing sent code and still retires its protocol ledger on idle", async (t) => {
    const request = session.request({ type: "execute", purpose: "user", code: "slow()" });
    const output = t.mock.fn();
    request.onDidOutput(output);
    await Promise.resolve();
    const record = transport.requests[0];
    request.dispose();
    const outcome = await request.done;
    transport.reply(record, "stream", { name: "stdout", text: "late" });
    transport.reply(record, "execute_reply", { status: "ok" }, "shell");
    transport.reply(record, "status", { execution_state: "idle" });
    assert.equal(outcome.status, "cancelled");
    assert.deepEqual(outcome.outputs, []);
    assert.equal(output.mock.callCount(), 0);
    assert.ok(kernel._inFlight.size === 0);
  });

  it("keeps query idle suppression until detached code actually finishes", async () => {
    const request = session.request({ type: "execute", purpose: "query", code: "value" });
    await Promise.resolve();
    request.dispose();
    assert.equal(kernel._watchExecutionDepth, 1);
    assert.equal([...kernel._inFlight.values()][0].observer, null);
    transport.reply(transport.requests[0], "execute_reply", { status: "ok" }, "shell");
    transport.reply(transport.requests[0], "status", { execution_state: "idle" });
    assert.ok(kernel._watchExecutionDepth === 0);
    assert.ok(kernel._inFlight.size === 0);
  });

  it("forwards the background priority only for execute queries", async () => {
    const descriptor = { type: "execute", purpose: "query", code: "value", priority: "background" };
    assert.throws(() => session.request({ ...descriptor, purpose: "user" }), TypeError);
    assert.throws(() => session.request({ ...descriptor, type: "inspect" }), TypeError);
    const request = session.request(descriptor);
    await Promise.resolve();
    assert.deepEqual(transport.requests[0].options, { priority: "background" });
    request.dispose();
  });

  it("exposes count and duration as request state rather than output records", async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });

    const request = session.request({ type: "execute", purpose: "user", code: "1" });
    const states = [];
    request.onDidChange((state) => states.push(state));
    await Promise.resolve();
    transport.reply(transport.requests[0], "execute_input", { execution_count: 8 });
    t.mock.timers.tick(45);
    transport.reply(transport.requests[0], "execute_reply", { status: "ok" }, "shell");
    transport.reply(transport.requests[0], "status", { execution_state: "idle" });
    const result = await request.done;
    assert.equal(result.executionCount, 8);
    assert.equal(result.durationMs, 45);
    assert.deepEqual(result.outputs, []);
    assert.deepEqual(
      states.map((state) => state.status),
      ["running", "ok"],
    );
  });

  it("shares notebook output reduction and emits clear/update controls", async () => {
    const request = session.request({ type: "execute", purpose: "user", code: "display(value)" });
    const seen = [];
    request.onDidOutput((output) => seen.push(output.output_type));
    await Promise.resolve();
    const record = transport.requests[0];
    transport.reply(record, "stream", { name: "stdout", text: "discard" });
    transport.reply(record, "clear_output", { wait: true });
    transport.reply(record, "display_data", {
      data: { "text/plain": "old" },
      metadata: {},
      transient: { display_id: "display" },
    });
    transport.reply(record, "update_display_data", {
      data: { "text/plain": "new" },
      metadata: {},
      transient: { display_id: "display" },
    });
    transport.reply(record, "execute_reply", { status: "ok" }, "shell");
    transport.reply(record, "status", { execution_state: "idle" });
    assert.deepEqual(seen, ["stream", "clear_output", "display_data", "update_display_data"]);
    assert.deepEqual((await request.done).outputs, [
      {
        output_type: "display_data",
        data: { "text/plain": "new" },
        metadata: {},
        transient: { display_id: "display" },
      },
    ]);
  });

  it("streams without retaining another output history when collection is disabled", async () => {
    const request = session.request({
      type: "execute",
      purpose: "user",
      code: "stream_forever()",
      collectOutputs: false,
    });
    let observed = 0;
    request.onDidOutput(() => {
      observed++;
    });
    await Promise.resolve();
    const record = transport.requests[0];
    for (let index = 0; index < 1000; index++)
      transport.reply(record, "stream", { name: "stdout", text: "x".repeat(1000) });
    transport.reply(record, "error", { ename: "Interrupted", evalue: "Stopped", traceback: [] });
    transport.reply(record, "execute_reply", { status: "error" }, "shell");
    transport.reply(record, "status", { execution_state: "idle" });
    const outcome = await request.done;
    assert.equal(observed, 1001);
    assert.deepEqual(outcome.outputs, []);
    assert.equal(outcome.status, "error");
    assert.equal(outcome.error.ename, "Interrupted");
  });

  it("changes generation, retires old work and refuses an unavailable connection", async () => {
    const request = session.request({ type: "complete", purpose: "query", code: "value" });
    const generations = [];
    session.onDidChangeGeneration((generation) => generations.push(generation));
    await Promise.resolve();
    transport.emitDidResetComms("Kernel restarted");
    assert.equal((await request.done).status, "unavailable");
    assert.equal(transport.requests[0].receive, null);
    assert.equal(session.generation, request.generation + 1);
    assert.deepEqual(generations, [session.generation]);
    transport.setLifecycle("recovering");
    const unavailable = session.request({
      type: "execute",
      purpose: "user",
      code: "side_effect()",
    });
    assert.equal((await unavailable.done).status, "unavailable");
    assert.equal(transport.requests.length, 1);
  });

  it("preserves the inspect payload inside the request result data", async () => {
    const request = session.request({
      type: "inspect",
      purpose: "query",
      code: "value",
      cursorPos: 5,
    });
    await Promise.resolve();
    transport.reply(
      transport.requests[0],
      "inspect_reply",
      { data: { "text/plain": "docs" }, found: true, metadata: { origin: "kernel" } },
      "shell",
    );
    const result = await request.done;
    assert.equal(result.status, "ok");
    assert.deepEqual(result.data, {
      data: { "text/plain": "docs" },
      found: true,
      metadata: { origin: "kernel" },
    });
  });

  it("preserves precise transport outcomes emitted immediately after generation reset", async () => {
    const request = session.request({ type: "execute", purpose: "user", code: "side_effect()" });
    await Promise.resolve();
    transport.emitDidResetComms("Kernel restarted");
    const record = transport.requests[0];
    transport.reply(record, "error", {
      ename: "ExecutionOutcomeUnknown",
      evalue: "Unacknowledged execution",
      traceback: [],
    });
    transport.reply(record, "execute_reply", { status: "error" }, "shell");
    transport.reply(record, "status", { execution_state: "idle" });
    const result = await request.done;
    assert.equal(result.status, "unknown");
    assert.equal(result.error.ename, "ExecutionOutcomeUnknown");
  });

  it("invalidates requests on destruction and settles later requests without throwing", async () => {
    const emitter = new Emitter();
    const silent = new JupyterKernel({ id: "retired", emitter, complete() {} });
    const first = silent.request({
      type: "complete",
      purpose: "query",
      code: "value",
      timeoutMs: 0,
    });
    await Promise.resolve();
    emitter.emit("did-destroy");
    assert.equal((await first.done).status, "unavailable");
    const later = silent.request({ type: "complete", purpose: "query", code: "value" });
    assert.equal((await later.done).status, "unavailable");
    emitter.dispose();
  });
});
