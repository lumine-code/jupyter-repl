const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const ZMQKernel = require("../../lib/zmq-kernel");
const Kernel = require("../../lib/kernel");
const JupyterKernel = require("../../lib/plugin-api/jupyter-kernel");

const SESSION = "11111111-1111-1111-1111-111111111111";

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function settleMicrotasks() {
  for (let turn = 0; turn < 10; turn++) await Promise.resolve();
}

function fakeSocket() {
  return {
    sent: [],
    listeners: new Map(),
    closed: false,
    connect() {},
    on(event, callback) {
      const callbacks = this.listeners.get(event) || [];
      callbacks.push(callback);
      this.listeners.set(event, callbacks);
      return this;
    },
    emit(event, value) {
      for (const callback of [...(this.listeners.get(event) || [])]) callback(value);
    },
    removeAllListeners() {
      this.listeners.clear();
    },
    close() {
      this.closed = true;
    },
    async send(message, isStale = null) {
      if (!isStale?.()) this.sent.push(message);
    },
  };
}

function bareKernel() {
  const kernel = Object.create(ZMQKernel.prototype);
  kernel._destroyed = false;
  kernel.lifecycle = "ready";
  kernel.executionState = "idle";
  kernel.sessionId = SESSION;
  kernel.kernelSpec = { display_name: "Python 3" };
  kernel.displayName = "Python 3";
  kernel.connection = {
    signature_scheme: "hmac-sha256",
    key: "secret",
    transport: "tcp",
    ip: "127.0.0.1",
    shell_port: 12345,
  };
  kernel.executionCallbacks = {};
  kernel._shellQueue = [];
  kernel._activeShellRequest = null;
  kernel._connectionGeneration = 1;
  kernel._quarantinedRequestIds = new Set();
  kernel._readyProbeIds = new Set();
  kernel._reportedExecutionState = "idle";
  kernel._reportedIdleSince = Date.now();
  kernel._reportedStatusParent = null;
  kernel.shellSocket = fakeSocket();
  kernel.states = [];
  kernel.setExecutionState = function (state) {
    this.executionState = state;
    this.states.push(state);
  };
  kernel.setExecutionCount = () => {};
  kernel.setExecutionStartTime = () => {};
  kernel.setLastExecutionTime = () => {};
  kernel.recoverySockets = [];
  kernel._createRecoverySocket = () => {
    const socket = fakeSocket();
    kernel.recoverySockets.push(socket);
    return socket;
  };
  return kernel;
}

function status(requestId, state, requestType = "execute_request", session = SESSION) {
  return {
    header: { msg_id: `${requestId}_${state}`, msg_type: "status" },
    parent_header: { session, msg_id: requestId, msg_type: requestType },
    content: { execution_state: state },
  };
}

function reply(requestId, requestType = "execute_request", session = SESSION) {
  return {
    header: {
      msg_id: `${requestId}_reply`,
      msg_type: requestType.replace(/_request$/, "_reply"),
    },
    parent_header: { session, msg_id: requestId, msg_type: requestType },
    content: { status: "ok" },
  };
}

function request(kernel, requestType, requestId, callback = () => {}, suppressStatus = true) {
  const message = kernel._createMessage(requestType, requestId);
  message.content = requestType === "execute_request" ? { code: "counter += 1" } : {};
  kernel._sendShellMessage(message, requestId, callback, suppressStatus);
}

function stubReplacementGeneration(kernel) {
  kernel._killProcessTree = async () => {};
  kernel._launchFreshGeneration = async () => ({
    config: kernel.connection,
    connectionFile: null,
    spawn: {},
  });
  kernel.monitorNotifications = () => {};
  kernel.connect = (done) => done();
  kernel._executeStartupCode = () => {};
}

describe("the local shell request coordinator", () => {
  let kernel;

  beforeEach((t) => {
    kernel = bareKernel();
    t.mock.method(
      lumine.notifications,
      "addError",
      (
        (value) => () =>
          value
      )({ dismiss() {} }),
    );
  });

  afterEach(() => {
    kernel._stopAckWatchdog();
    kernel._clearRecovery();
  });

  it("puts only one ordinary shell request on the wire at a time", async () => {
    request(kernel, "complete_request", "complete_1");
    request(kernel, "execute_request", "execute_1", () => {}, false);

    assert.equal(kernel.shellSocket.sent.length, 1);
    assert.equal(kernel._activeShellRequest, "complete_1");

    kernel.onIOMessage(status("complete_1", "busy", "complete_request"));
    kernel.onShellMessage(reply("complete_1", "complete_request"));
    kernel.onIOMessage(status("complete_1", "idle", "complete_request"));
    await settleMicrotasks();

    assert.equal(kernel.shellSocket.sent.length, 2);
    assert.equal(kernel._activeShellRequest, "execute_1");
  });

  it("removes a disposed queued observation before it can reach the socket", async () => {
    request(kernel, "execute_request", "active", () => {}, false);
    request(kernel, "execute_request", "cancelled", () => {}, false);
    const observation = kernel._shellRequests().observation("cancelled");
    assert.equal(observation.cancelQueued(), true);
    assert.equal(kernel.executionCallbacks.cancelled, undefined);
    kernel.onShellMessage(reply("active"));
    kernel.onIOMessage(status("active", "idle"));
    await settleMicrotasks();
    assert.equal(kernel.shellSocket.sent.length, 1);
    assert.deepEqual(kernel._shellQueue, []);
  });

  it("drops a sent observer while keeping the ledger until both terminal halves", async () => {
    const seen = [];
    request(kernel, "complete_request", "active", (message) => seen.push(message));
    const entry = kernel.executionCallbacks.active;
    kernel._shellRequests().observation("active").dispose();
    assert.equal(kernel.executionCallbacks.active, entry);
    kernel.onShellMessage(reply("active", "complete_request"));
    assert.equal(kernel.executionCallbacks.active, entry);
    kernel.onIOMessage(status("active", "idle", "complete_request"));
    await settleMicrotasks();
    assert.deepEqual(seen, []);
    assert.equal(kernel.executionCallbacks.active, undefined);
  });

  it("leaves no queued status when the last user run is cancelled behind a query", () => {
    request(kernel, "complete_request", "query");
    request(kernel, "execute_request", "user", () => {}, false);
    assert.equal(kernel.executionState, "queued");
    kernel.onIOMessage(status("query", "busy", "complete_request"));
    kernel._shellRequests().observation("user").dispose();
    assert.equal(kernel.executionState, "idle");
  });

  it("supersedes queued autocomplete requests before they reach ZMQ", () => {
    request(kernel, "complete_request", "complete_1");
    const second = [];
    request(kernel, "complete_request", "complete_2", (message) => second.push(message));
    request(kernel, "complete_request", "complete_3");

    assert.equal(kernel.shellSocket.sent.length, 1);
    assert.equal(kernel.executionCallbacks.complete_2, undefined);
    assert.equal(second[0].content.ename, "ExecutionCancelled");
    assert.deepEqual(kernel._shellQueue, ["complete_3"]);
  });

  it("bounds an alternating autocomplete and inspection flood", async () => {
    request(kernel, "complete_request", "complete_active");
    for (let index = 0; index < 20; index++) {
      request(kernel, "complete_request", `complete_${index}`);
      request(kernel, "inspect_request", `inspect_${index}`);
    }

    assert.equal(kernel.shellSocket.sent.length, 1);
    assert.deepEqual(
      Object.keys(kernel.executionCallbacks).sort(),
      ["complete_active", "complete_19", "inspect_19"].sort(),
    );
    assert.deepEqual(kernel._shellQueue, ["complete_19", "inspect_19"]);

    for (const [requestId, requestType] of [
      ["complete_active", "complete_request"],
      ["complete_19", "complete_request"],
      ["inspect_19", "inspect_request"],
    ]) {
      kernel.onIOMessage(status(requestId, "busy", requestType));
      kernel.onShellMessage(reply(requestId, requestType));
      kernel.onIOMessage(status(requestId, "idle", requestType));
      await settleMicrotasks();
    }
    assert.deepEqual(kernel.executionCallbacks, {});
    assert.deepEqual(kernel._shellQueue, []);
  });

  it("recovers a stranded request through a fresh connection without replaying code", async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });

    const received = [];
    request(
      kernel,
      "execute_request",
      "execute_1",
      (message, channel) => received.push([message.header.msg_type, channel]),
      false,
    );
    kernel._startAckWatchdog();

    t.mock.timers.tick(ZMQKernel.ACK_PROBE_AFTER_MS + ZMQKernel.ACK_POLL_INTERVAL_MS);

    assert.equal(kernel.lifecycle, "recovering");
    assert.equal(kernel.recoverySockets.length, 1);
    assert.equal(kernel.shellSocket.sent.length, 1);
    assert.equal(kernel.recoverySockets[0].sent[0].content.code, undefined);

    kernel.onIOMessage(status("execute_1", "busy"));
    kernel.onShellMessage(reply("execute_1"));
    kernel.onIOMessage(status("execute_1", "idle"));
    const probe = kernel._recovery.probes[0];
    probe.socket.emit("message", reply(probe.id, "kernel_info_request", probe.session));
    kernel.onIOMessage(status(probe.id, "idle", "kernel_info_request", probe.session));
    await settleMicrotasks();

    assert.equal(kernel.lifecycle, "ready");
    assert.equal(kernel._recovery, null);
    assert.ok(
      ((items, expected) => items.some((item) => isDeepStrictEqual(item, expected)))(received, [
        "execute_reply",
        "shell",
      ]),
    );
    assert.equal(
      received.some(([type]) => type === "error"),
      false,
    );
    assert.equal(kernel.shellSocket.sent.length, 1);
  });

  it("returns a recovered suppressed completion to idle after the probe barrier", async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });

    request(kernel, "complete_request", "complete_1", () => {}, true);
    kernel._startAckWatchdog();
    t.mock.timers.tick(ZMQKernel.ACK_PROBE_AFTER_MS + ZMQKernel.ACK_POLL_INTERVAL_MS);

    kernel.onIOMessage(status("complete_1", "busy", "complete_request"));
    kernel.onShellMessage(reply("complete_1", "complete_request"));
    kernel.onIOMessage(status("complete_1", "idle", "complete_request"));
    const probe = kernel._recovery.probes[0];
    kernel.onIOMessage(status(probe.id, "busy", "kernel_info_request", probe.session));
    probe.socket.emit("message", reply(probe.id, "kernel_info_request", probe.session));
    kernel.onIOMessage(status(probe.id, "idle", "kernel_info_request", probe.session));
    await settleMicrotasks();

    assert.equal(kernel.lifecycle, "ready");
    assert.equal(kernel.executionState, "idle");
  });

  it("does not treat the probe reply alone as recovery", (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });

    request(kernel, "execute_request", "execute_1", () => {}, false);
    kernel._startAckWatchdog();
    t.mock.timers.tick(ZMQKernel.ACK_PROBE_AFTER_MS + ZMQKernel.ACK_POLL_INTERVAL_MS);

    const probe = kernel._recovery.probes[0];
    const statesBeforeProbe = kernel.states.slice();
    probe.socket.emit("message", reply(probe.id, "kernel_info_request", probe.session));
    kernel.onIOMessage(status(probe.id, "idle", "kernel_info_request", probe.session));

    assert.equal(kernel.lifecycle, "recovering");
    assert.equal(kernel._recovery.targetProgress, false);
    assert.deepEqual(kernel.states, statesBeforeProbe);
  });

  it("quarantines a missing probe without relabelling the completed target", async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });

    const received = [];
    request(kernel, "execute_request", "execute_1", (message) => received.push(message), false);
    kernel._startAckWatchdog();
    t.mock.timers.tick(ZMQKernel.ACK_PROBE_AFTER_MS + ZMQKernel.ACK_POLL_INTERVAL_MS);

    kernel.onIOMessage(status("execute_1", "busy"));
    kernel.onShellMessage(reply("execute_1"));
    kernel.onIOMessage(status("execute_1", "idle"));
    t.mock.timers.tick(ZMQKernel.RECOVERY_RETRY_MS);
    t.mock.timers.tick(ZMQKernel.RECOVERY_RETRY_MS);
    await settleMicrotasks();

    assert.equal(kernel.lifecycle, "unresponsive");
    assert.equal(
      received.some((message) => message.content?.ename),
      false,
    );
    assert.ok(lumine.notifications.addError.mock.callCount() > 0);
  });

  it("keeps a known target outcome when the probe reply arrives without its idle", async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });

    const received = [];
    request(kernel, "execute_request", "execute_1", (message) => received.push(message), false);
    kernel._startAckWatchdog();
    t.mock.timers.tick(ZMQKernel.ACK_PROBE_AFTER_MS + ZMQKernel.ACK_POLL_INTERVAL_MS);

    kernel.onIOMessage(status("execute_1", "busy"));
    kernel.onShellMessage(reply("execute_1"));
    kernel.onIOMessage(status("execute_1", "idle"));
    const probe = kernel._recovery.probes[0];
    probe.socket.emit("message", reply(probe.id, "kernel_info_request", probe.session));
    await settleMicrotasks();
    t.mock.timers.tick(ZMQKernel.RECOVERY_RETRY_MS);
    t.mock.timers.tick(ZMQKernel.RECOVERY_RETRY_MS);

    assert.equal(kernel.lifecycle, "unresponsive");
    assert.equal(
      received.some((message) => message.content?.ename),
      false,
    );
  });

  it("runs at most two probes and rejects new work while recovery is active", (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });

    request(kernel, "execute_request", "execute_1", () => {}, false);
    kernel._startAckWatchdog();
    t.mock.timers.tick(ZMQKernel.ACK_PROBE_AFTER_MS + ZMQKernel.ACK_POLL_INTERVAL_MS);

    const rejected = [];
    request(kernel, "execute_request", "execute_2", (message) => rejected.push(message), false);
    assert.equal(
      rejected.find((message) => message.content?.ename)?.content.ename,
      "KernelUnresponsive",
    );
    assert.equal(kernel.shellSocket.sent.length, 1);

    t.mock.timers.tick(ZMQKernel.RECOVERY_RETRY_MS);
    t.mock.timers.tick(ZMQKernel.RECOVERY_RETRY_MS);
    assert.equal(kernel.recoverySockets.length, 2);
  });

  it("bounds a recovery probe that reports busy but never replies", (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });

    request(kernel, "execute_request", "execute_1", () => {}, false);
    kernel._startAckWatchdog();
    t.mock.timers.tick(ZMQKernel.ACK_PROBE_AFTER_MS + ZMQKernel.ACK_POLL_INTERVAL_MS);
    const probe = kernel._recovery.probes[0];
    kernel.onIOMessage(status(probe.id, "busy", "kernel_info_request", probe.session));

    t.mock.timers.tick(ZMQKernel.RECOVERY_TIMEOUT_MS);

    assert.equal(kernel.lifecycle, "unresponsive");
  });

  it("cannot be wedged in recovering by a throwing cancellation callback", (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });

    t.mock.method(console, "error", () => {});
    request(kernel, "execute_request", "execute_1", () => {}, false);
    request(kernel, "complete_request", "complete_1", () => {
      throw new Error("plugin blew up");
    });
    kernel._startAckWatchdog();

    t.mock.timers.tick(ZMQKernel.ACK_PROBE_AFTER_MS + ZMQKernel.ACK_POLL_INTERVAL_MS);

    assert.equal(kernel.lifecycle, "recovering");
    assert.notEqual(kernel._recovery, null);
    assert.equal(kernel.recoverySockets.length, 1);
    assert.ok(console.error.mock.callCount() > 0);
  });

  it("quarantines an unresolved execution and refuses every later send", (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });

    const received = [];
    request(
      kernel,
      "execute_request",
      "execute_1",
      (message, channel) => received.push([message, channel]),
      false,
    );
    kernel._startAckWatchdog();
    t.mock.timers.tick(ZMQKernel.ACK_PROBE_AFTER_MS + ZMQKernel.ACK_POLL_INTERVAL_MS);
    t.mock.timers.tick(ZMQKernel.RECOVERY_TIMEOUT_MS);

    assert.equal(kernel.lifecycle, "unresponsive");
    assert.equal(kernel.executionState, "unresponsive");
    assert.equal(
      received.find(([message]) => message.content?.ename)?.[0].content.ename,
      "ExecutionOutcomeUnknown",
    );
    assert.equal(kernel.shellSocket.sent.length, 1);

    const rejected = [];
    request(kernel, "execute_request", "execute_2", (message) => rejected.push(message), false);
    assert.equal(kernel.shellSocket.sent.length, 1);
    assert.equal(
      rejected.find((message) => message.content?.ename)?.content.ename,
      "KernelUnresponsive",
    );
    assert.equal(lumine.notifications.addError.mock.callCount(), 1);

    const stateCount = kernel.states.length;
    kernel.onIOMessage(status("execute_1", "busy"));
    assert.equal(kernel.states.length, stateCount);
  });

  it("restarts into a fresh connection generation and discards every old socket", async () => {
    const oldSession = kernel.sessionId;
    const oldProcess = { pid: 123, exitCode: null, signalCode: null };
    const oldSockets = [kernel.shellSocket, fakeSocket(), fakeSocket()];
    kernel.ioSocket = oldSockets[1];
    kernel.stdinSocket = oldSockets[2];
    kernel.kernelProcess = oldProcess;
    kernel.connectionFile = "C:\\missing-old-kernel.json";
    kernel.options = { cwd: "C:\\workspace", cleanupConnectionFile: false };
    const killed = [];
    kernel._killProcessTree = async (child) => killed.push(child);
    const freshProcess = { pid: 456, stdout: { on() {} }, stderr: { on() {} }, on() {} };
    kernel._launchFreshGeneration = async () => ({
      config: {
        signature_scheme: "hmac-sha256",
        key: "fresh",
        transport: "tcp",
        ip: "127.0.0.1",
        shell_port: 22345,
      },
      connectionFile: "C:\\fresh-kernel.json",
      spawn: freshProcess,
    });
    kernel.monitorNotifications = () => {};
    let connected = 0;
    kernel.connect = (done) => {
      connected++;
      done();
    };
    let startup = 0;
    kernel._executeStartupCode = () => startup++;

    await kernel._replaceConnectionGeneration();

    assert.deepEqual(killed, [oldProcess]);
    assert.equal(
      oldSockets.every((socket) => socket.closed),
      true,
    );
    assert.equal(kernel._connectionGeneration, 2);
    assert.notEqual(kernel.sessionId, oldSession);
    assert.equal(kernel.connection.shell_port, 22345);
    assert.equal(kernel.connectionFile, "C:\\fresh-kernel.json");
    assert.equal(kernel.kernelProcess, freshProcess);
    assert.equal(connected, 1);
    assert.equal(startup, 1);
  });

  it("waits for socket close, then process-tree death, before launching", async () => {
    const closed = deferred();
    const killed = deferred();
    const events = [];
    kernel.options = {};
    kernel.kernelProcess = { pid: 123, exitCode: null, signalCode: null };
    kernel.connectionFile = null;
    kernel._clearState = () => Promise.resolve();
    kernel._releaseSockets = () => {
      events.push("close");
      return closed.promise;
    };
    kernel._killProcessTree = () => {
      events.push("kill");
      return killed.promise;
    };
    kernel._launchFreshGeneration = async () => {
      events.push("launch");
      return {
        config: kernel.connection,
        connectionFile: "fresh.json",
        spawn: { stdout: { on() {} }, stderr: { on() {} }, on() {} },
      };
    };
    kernel.monitorNotifications = () => {};
    kernel.connect = (done) => done();
    kernel._executeStartupCode = () => {};

    const restarting = kernel._replaceConnectionGeneration();
    assert.deepEqual(events, ["close"]);

    closed.resolve();
    await settleMicrotasks();
    assert.deepEqual(events, ["close", "kill"]);

    killed.resolve();
    await settleMicrotasks();
    assert.deepEqual(events, ["close", "kill", "launch"]);
    assert.equal(await restarting, true);
  });

  it("does not respawn when destruction wins during teardown", async () => {
    const closed = deferred();
    const events = [];
    kernel.options = {};
    kernel.kernelProcess = { pid: 123, exitCode: null, signalCode: null };
    kernel.connectionFile = null;
    kernel._clearState = () => Promise.resolve();
    kernel._releaseSockets = () => closed.promise;
    kernel._killProcessTree = async () => events.push("kill");
    kernel._launchFreshGeneration = async () => {
      events.push("launch");
      throw new Error("must not launch");
    };

    const restarting = kernel._replaceConnectionGeneration();
    kernel._destroyed = true;
    closed.resolve();

    assert.equal(await restarting, false);
    assert.deepEqual(events, ["kill"]);
  });

  it("does not launch a new generation when the old process tree survives", async (t) => {
    const oldProcess = { pid: 123, exitCode: null, signalCode: null };
    kernel.options = {};
    kernel.kernelProcess = oldProcess;
    kernel.connectionFile = null;
    kernel._clearState = () => Promise.resolve();
    kernel._releaseSockets = async () => {};
    kernel._killProcessTree = async () => {
      throw new Error("tree still alive");
    };
    kernel._launchFreshGeneration = t.mock.fn();

    const restarted = await kernel._socketRestart();

    assert.equal(restarted, false);
    assert.equal(kernel._launchFreshGeneration.mock.callCount(), 0);
    assert.equal(kernel.kernelProcess, oldProcess);
    assert.equal(kernel.lifecycle, "unresponsive");
  });

  it("settles a failed readiness wait and permits a later restart", async () => {
    kernel.options = {};
    kernel.kernelProcess = { pid: 123, exitCode: null, signalCode: null };
    kernel.connectionFile = null;
    kernel._clearState = () => Promise.resolve();
    kernel._releaseSockets = async () => {};
    kernel._killProcessTree = async () => {};
    kernel._launchFreshGeneration = async () => ({
      config: kernel.connection,
      connectionFile: "fresh.json",
      spawn: { stdout: { on() {} }, stderr: { on() {} }, on() {} },
    });
    kernel.monitorNotifications = () => {};
    const connected = deferred();
    kernel.connect = () => connected.resolve();

    const first = kernel._socketRestart();
    await connected.promise;
    kernel._connectionOwner().rejectInitialization(new Error("new process died"));

    assert.equal(await first, false);
    await Promise.resolve();
    assert.equal(kernel._restartPromise, null);

    kernel.connect = (done) => done();
    kernel._executeStartupCode = () => {};
    assert.equal(await kernel._socketRestart(), true);
  });

  it("classifies sent and queued executions correctly during a manual restart", () => {
    const active = [];
    const queued = [];
    request(kernel, "execute_request", "execute_1", (message) => active.push(message), false);
    request(kernel, "execute_request", "execute_2", (message) => queued.push(message), false);

    kernel._clearState("Kernel restarted", false, true);

    assert.equal(
      active.find((message) => message.content?.ename)?.content.ename,
      "ExecutionOutcomeUnknown",
    );
    assert.equal(
      queued.find((message) => message.content?.ename)?.content.ename,
      "ExecutionCancelled",
    );
  });

  it("quiesces the transport before restart settlements can reenter execution", async () => {
    stubReplacementGeneration(kernel);
    const oldSocket = kernel.shellSocket;
    const reentrant = [];
    request(kernel, "execute_request", "execute_1", () => {}, false);
    request(kernel, "complete_request", "complete_1", (message) => {
      if (message.content?.ename) {
        request(
          kernel,
          "execute_request",
          "execute_late",
          (result) => reentrant.push(result),
          false,
        );
      }
    });

    const restarting = kernel.restart();

    assert.equal(kernel.lifecycle, "restarting");
    assert.equal(oldSocket.sent.length, 1);
    assert.equal(
      reentrant.find((message) => message.content?.ename)?.content.ename,
      "ExecutionCancelled",
    );
    assert.equal(kernel.executionCallbacks.execute_late, undefined);
    assert.equal(await restarting, true);
  });

  it("preserves precise restart outcomes through the public kernel facade", async () => {
    kernel.supportsComms = false;
    kernel.grammar = { name: "IPython" };
    stubReplacementGeneration(kernel);
    const facade = new Kernel(kernel);
    const active = [];
    const queued = [];
    facade.execute("first()", (result) => active.push(result));
    facade.execute("second()", (result) => queued.push(result));

    await facade.restart();

    assert.equal(active.find((result) => result.ename)?.ename, "ExecutionOutcomeUnknown");
    assert.equal(queued.find((result) => result.ename)?.ename, "ExecutionCancelled");
    assert.ok(facade._inFlight.size === 0);
  });

  it("returns an unknown execution outcome through the public promise API", async () => {
    kernel.supportsComms = false;
    kernel.grammar = { name: "IPython" };
    stubReplacementGeneration(kernel);
    const facade = new Kernel(kernel);
    const api = new JupyterKernel(facade);
    const execution = api.request({ type: "execute", purpose: "user", code: "side_effect()" });
    await Promise.resolve();

    await facade.restart();
    const result = await execution.done;

    assert.equal(result.status, "unknown");
    assert.equal(result.error.ename, "ExecutionOutcomeUnknown");
  });

  it("releases the watch hold when restart invalidates its execution", async () => {
    kernel.supportsComms = false;
    kernel.grammar = { name: "IPython" };
    stubReplacementGeneration(kernel);
    const facade = new Kernel(kernel);
    facade.executeWatch("value", () => {});
    assert.equal(facade._watchExecutionDepth, 1);

    await facade.restart();

    assert.ok(facade._watchExecutionDepth === 0);
    assert.ok(facade._inFlight.size === 0);
  });

  it("blocks execution reentered from public destroy settlements", () => {
    kernel.supportsComms = false;
    kernel.grammar = { name: "IPython" };
    kernel.destroy = () => {};
    const facade = new Kernel(kernel);
    const late = [];
    facade.execute("first()", (result) => {
      if (result.ename) facade.execute("late()", (next) => late.push(next));
    });

    facade.destroy();

    assert.equal(kernel.lifecycle, "shutting-down");
    assert.equal(kernel.shellSocket.sent.length, 1);
    assert.equal(late.find((result) => result.ename)?.ename, "ExecutionCancelled");
  });

  it("cancels recovery timers and probes when destroyed", (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });

    request(kernel, "execute_request", "execute_1", () => {}, false);
    kernel._startAckWatchdog();
    t.mock.timers.tick(ZMQKernel.ACK_PROBE_AFTER_MS + ZMQKernel.ACK_POLL_INTERVAL_MS);
    const probeSocket = kernel._recovery.probes[0].socket;
    kernel._kill = async () => {};

    kernel.destroy();
    t.mock.timers.tick(ZMQKernel.RECOVERY_TIMEOUT_MS);

    assert.equal(kernel._destroyed, true);
    assert.equal(kernel._recovery, null);
    assert.equal(probeSocket.closed, true);
    assert.equal(kernel.recoverySockets.length, 1);
  });

  it("discards an initial process whose async launch finishes after destroy", async (t) => {
    const launched = deferred();
    const killed = [];
    t.mock.method(
      ZMQKernel.prototype,
      "_launchInitialGeneration",
      (
        (value) => () =>
          value
      )(launched.promise),
    );
    t.mock.method(ZMQKernel.prototype, "_killProcessTree", async (child) => {
      if (child) killed.push(child);
    });
    const instance = new ZMQKernel(
      { display_name: "Python 3", language: "python" },
      { name: "IPython" },
      {},
      () => {},
    );
    const lateProcess = {};

    instance.destroy();
    launched.resolve({
      config: kernel.connection,
      connectionFile: "C:\\late-kernel.json",
      spawn: lateProcess,
    });
    await settleMicrotasks();

    assert.deepEqual(killed, [lateProcess]);
    assert.equal(instance.kernelProcess, null);
    assert.equal(instance.shellSocket, undefined);
  });
});
