const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { createRequire } = require("node:module");
let ZMQKernel;

function currentPackageRequire(request) {
  const root =
    lumine.packages.getLoadedPackage("jupyter-repl")?.path ?? path.resolve(__dirname, "../..");
  return createRequire(path.join(root, "package.json"))(request);
}

// A launch used to complete only when the zeromq socket monitor delivered its
// connect events. The monitor is telemetry riding an inproc socket — after a
// shutdown-and-start it can fail to construct or never fire, hanging the
// launch with the kernel banner already on screen. Readiness is judged by the
// protocol now: a kernel_info probe provokes traffic, and traffic completes
// the handshake whatever the monitor thinks.

function fakeSocket() {
  return {
    isConnected: false,
    writable: true,
    listeners: {},
    sent: [],
    on(event, listener) {
      (this.listeners[event] ??= []).push(listener);
    },
    removeListener(event, listener) {
      const listeners = this.listeners[event];
      if (!listeners) return;
      const index = listeners.indexOf(listener);
      if (index !== -1) listeners.splice(index, 1);
    },
    listenerCount(event) {
      return (this.listeners[event] || []).length;
    },
    emit(event, payload = {}) {
      for (const listener of [...(this.listeners[event] || [])]) listener(payload);
    },
    async send(message) {
      this.sent.push(message);
    },
  };
}

/**
 * What the kernel echoes for a probe: any message whose parent names the
 * probe's request id. The one thing a killed process cannot produce, which is
 * why a restart's readiness listens for nothing else.
 */
function probeReply(kernel, probeId = [...kernel._readyProbeIds][0]) {
  return {
    header: { msg_id: `${probeId}_reply`, msg_type: "kernel_info_reply" },
    parent_header: { session: kernel.sessionId, msg_id: probeId, msg_type: "kernel_info_request" },
    content: {},
  };
}

function probeIdle(kernel, probeId = [...kernel._readyProbeIds][0]) {
  return {
    header: { msg_id: `${probeId}_idle`, msg_type: "status" },
    parent_header: { session: kernel.sessionId, msg_id: probeId, msg_type: "kernel_info_request" },
    content: { execution_state: "idle" },
  };
}

function bareKernel() {
  const kernel = Object.create(ZMQKernel.prototype);
  kernel._destroyed = false;
  kernel.executionCallbacks = {};
  kernel._readyProbeIds = new Set();
  kernel.states = [];
  kernel.setExecutionState = (state) => kernel.states.push(state);
  kernel.shellSocket = fakeSocket();
  kernel.ioSocket = fakeSocket();
  kernel.stdinSocket = fakeSocket();
  kernel.lifecycle = "loading";
  return kernel;
}

describe("kernel launch readiness", () => {
  beforeEach(() => {
    ZMQKernel = currentPackageRequire("./lib/zmq-kernel");
  });
  let kernel;

  afterEach(() => {
    kernel?._cancelReadiness?.();
    kernel?._stopAckWatchdog();
    kernel = null;
  });

  it("sends a kernel_info probe as soon as it starts waiting", () => {
    kernel = bareKernel();
    kernel.monitor(() => {});

    assert.equal(kernel.shellSocket.sent.length, 1);
    const probe = Object.keys(kernel.executionCallbacks)[0];
    assert.equal(probe.startsWith("ready_probe_"), true);
  });

  it("completes when this round's kernel_info probe produces shell and iopub traffic", () => {
    kernel = bareKernel();
    let started = 0;
    kernel.monitor(() => started++);

    kernel.shellSocket.emit("message", probeReply(kernel));
    assert.equal(started, 0);

    kernel.ioSocket.emit("message", probeIdle(kernel));
    assert.equal(started, 1);
    assert.deepEqual(kernel.states, []);
    assert.equal(kernel.lifecycle, "loading");
    assert.equal(kernel._readyProbe, null);
  });

  it("does not complete on monitor connect events before kernel_info_reply", () => {
    kernel = bareKernel();
    let started = 0;
    kernel.monitor(() => started++);

    kernel.shellSocket.emit("connect");
    kernel.ioSocket.emit("connect");

    assert.equal(started, 0);
  });

  it("completes once, however many signals arrive", () => {
    kernel = bareKernel();
    let started = 0;
    kernel.monitor(() => started++);

    kernel.shellSocket.emit("connect");
    kernel.shellSocket.emit("message", probeReply(kernel));
    kernel.ioSocket.emit("message", probeIdle(kernel));
    kernel.ioSocket.emit("connect");
    kernel.shellSocket.emit("message");

    assert.equal(started, 1);
  });

  it("completes a restart when this round's probe is answered", () => {
    kernel = bareKernel();
    kernel.shellSocket.isConnected = true;
    kernel.ioSocket.isConnected = true;
    let restarted = 0;
    kernel.monitor(() => restarted++);

    // Already-connected sockets must not satisfy a restart: the old kernel is
    // gone, and only the new one can produce traffic.
    assert.equal(restarted, 0);

    kernel.shellSocket.emit("message", probeReply(kernel));
    kernel.ioSocket.emit("message", probeIdle(kernel));
    assert.equal(restarted, 1);
  });

  it("is not satisfied by the dead process's stragglers during a restart", () => {
    // The sockets stay connected across a restart and keep draining what the
    // killed process left behind — replies to our own old requests, buffered
    // statuses — all carrying our session. Counted as readiness, they put the
    // kernel at "ready" with nothing behind the ports.
    kernel = bareKernel();
    let restarted = 0;
    kernel.monitor(() => restarted++);

    kernel.shellSocket.emit("message", {
      parent_header: { msg_id: "execute_old", msg_type: "execute_request" },
    });
    kernel.ioSocket.emit("message", {
      parent_header: { msg_id: "execute_old", msg_type: "execute_request" },
    });
    // A previous round's probe is a straggler too: the old process may have
    // answered it just as the user restarted.
    kernel.shellSocket.emit("message", {
      parent_header: { msg_id: "ready_probe_0_stale", msg_type: "kernel_info_request" },
    });

    assert.equal(restarted, 0);
  });

  it("does not let a reconnect event stand in for the new process answering", () => {
    // The sockets reconnect the moment the new process binds its ports, which
    // says nothing about the kernel behind them serving yet.
    kernel = bareKernel();
    let restarted = 0;
    kernel.monitor(() => restarted++);

    kernel.shellSocket.emit("connect");
    kernel.ioSocket.emit("connect");

    assert.equal(restarted, 0);
  });

  it("requires the current probe even on first launch", () => {
    kernel = bareKernel();
    let started = 0;
    kernel.monitor(() => started++);

    kernel.shellSocket.emit("connect");
    kernel.ioSocket.emit("message", {
      parent_header: { msg_id: "unrelated", msg_type: "status" },
    });

    assert.equal(started, 0);

    kernel.shellSocket.emit("message", probeReply(kernel));
    kernel.ioSocket.emit("message", probeIdle(kernel));

    assert.equal(started, 1);
  });

  // One of the readiness listeners rides `message`, so leaving them attached
  // means calling them for every iopub message the kernel ever sends.
  it("drops its readiness listeners once the kernel is ready", () => {
    kernel = bareKernel();
    kernel.monitor(() => {});
    assert.equal(kernel.ioSocket.listenerCount("message"), 1);

    kernel.shellSocket.emit("message", probeReply(kernel));
    kernel.ioSocket.emit("message", probeIdle(kernel));

    assert.equal(kernel.ioSocket.listenerCount("message"), 0);
    assert.equal(kernel.ioSocket.listenerCount("connect"), 0);
    assert.equal(kernel.shellSocket.listenerCount("message"), 0);
  });

  it("keeps the status bar still while it waits", () => {
    // A slow start would otherwise flash the bar every 500 ms, and on a
    // restart each pair fires did-become-idle — every watch refetching
    // against a kernel that has not run its startup code yet.
    kernel = bareKernel();
    kernel.monitor(() => {});

    const requestId = Object.keys(kernel.executionCallbacks)[0];
    assert.equal(kernel.executionCallbacks[requestId].suppressStatus, true);
  });

  it("keeps at most one probe outstanding", (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });

    kernel = bareKernel();
    kernel.monitor(() => {});
    t.mock.timers.tick(1600);

    assert.equal(Object.keys(kernel.executionCallbacks).length, 1);
  });

  it("requires shell reply and IOPub idle from the same request and session", (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });

    kernel = bareKernel();
    const connected = t.mock.fn();
    kernel.monitor(connected);
    const firstId = [...kernel._readyProbeIds][0];
    kernel.shellSocket.emit("message", probeReply(kernel));
    t.mock.timers.tick(500);

    kernel.ioSocket.emit("message", probeIdle(kernel));
    const foreign = probeIdle(kernel, firstId);
    foreign.parent_header.session = "another-client";
    kernel.ioSocket.emit("message", foreign);
    assert.equal(connected.mock.callCount(), 0);

    kernel.ioSocket.emit("message", probeIdle(kernel, firstId));
    assert.equal(connected.mock.callCount(), 1);
  });

  it("waits for stdin writability after the other channels answer", (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });

    kernel = bareKernel();
    kernel.stdinSocket.writable = false;
    const connected = t.mock.fn();
    kernel.monitor(connected);
    kernel.shellSocket.emit("message", probeReply(kernel));
    kernel.ioSocket.emit("message", probeIdle(kernel));

    kernel.stdinSocket.emit("connect");
    t.mock.timers.tick(500);
    assert.equal(connected.mock.callCount(), 0);

    kernel.stdinSocket.writable = true;
    t.mock.timers.tick(500);
    assert.equal(connected.mock.callCount(), 1);
    assert.equal(kernel.shellSocket.sent.length, 1);
  });

  it("rejects an error reply to the active kernel_info request", (t) => {
    kernel = bareKernel();
    const connected = t.mock.fn();
    const fail = t.mock.fn();
    kernel._connectionOwner().initialization = fail;
    kernel.monitor(connected);
    const reply = probeReply(kernel);
    reply.content = { status: "error", ename: "KernelInfoError", evalue: "Cannot start" };
    kernel.shellSocket.emit("message", reply);

    assert.equal(connected.mock.callCount(), 0);
    assert.equal(fail.mock.calls.at(-1).arguments[0].message, "KernelInfoError: Cannot start");
    assert.equal(kernel._readyProbe, null);
  });

  it("rejects initialization and releases listeners when channels never answer", (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });

    kernel = bareKernel();
    const connected = t.mock.fn();
    const fail = t.mock.fn();
    kernel._connectionOwner().initialization = fail;
    kernel.monitor(connected);
    for (let tick = 0; tick < 125; tick++) t.mock.timers.tick(500);

    assert.equal(connected.mock.callCount(), 0);
    assert.equal(fail.mock.callCount(), 1);
    assert.ok(fail.mock.calls.at(-1).arguments[0].message.includes("shell and IOPub"));
    assert.equal(kernel._readyProbe, null);
    assert.equal(kernel.ioSocket.listenerCount("message"), 0);
    assert.equal(kernel.shellSocket.listenerCount("message"), 0);
    assert.deepEqual(Object.keys(kernel.executionCallbacks), []);
  });

  it("does not stack readiness listeners across abandoned rounds", () => {
    // A failed restart never reaches finish(); re-entering monitor must drop
    // the previous round's listeners rather than pile a fresh pair on top.
    kernel = bareKernel();
    kernel.monitor(() => {}, true);
    assert.equal(kernel.ioSocket.listenerCount("message"), 1);

    kernel.monitor(() => {}, true);

    assert.equal(kernel.ioSocket.listenerCount("message"), 1);
    assert.equal(kernel.shellSocket.listenerCount("message"), 1);
  });

  it("leaves no probe behind once the kernel is ready", () => {
    // Nothing else would reclaim them: the watchdog settles what a caller is
    // waiting for, and no one waits on a probe.
    kernel = bareKernel();
    kernel.monitor(() => {});
    assert.equal(Object.keys(kernel.executionCallbacks).length, 1);

    kernel.shellSocket.emit("message", probeReply(kernel));
    kernel.ioSocket.emit("message", probeIdle(kernel));

    assert.deepEqual(Object.keys(kernel.executionCallbacks), []);
  });

  it("arms the acknowledgment watchdog only when readiness is published", () => {
    kernel = bareKernel();
    kernel.monitor(() => {});
    kernel.shellSocket.emit("message", probeReply(kernel));
    kernel.ioSocket.emit("message", probeIdle(kernel));
    assert.ok(!kernel._ackWatchdog);
    assert.equal(kernel._publishReady(false), true);
    assert.ok(kernel._ackWatchdog);
    assert.equal(kernel.lifecycle, "ready");

    kernel._stopAckWatchdog();
    kernel.lifecycle = "restarting";
    assert.equal(kernel._publishReady(true), true);
    assert.ok(kernel._ackWatchdog);
  });

  it("does not accumulate listeners across restarts", () => {
    kernel = bareKernel();
    kernel.monitor(() => {});
    kernel.shellSocket.emit("message", probeReply(kernel));
    kernel.ioSocket.emit("message", probeIdle(kernel));

    for (let restart = 0; restart < 5; restart++) {
      kernel.monitor(() => {}, true);
      assert.equal(kernel.ioSocket.listenerCount("message"), 1);
      kernel.shellSocket.emit("message", probeReply(kernel));
      kernel.ioSocket.emit("message", probeIdle(kernel));
      assert.equal(kernel.ioSocket.listenerCount("message"), 0);
    }
  });

  it("goes quiet after destruction", () => {
    kernel = bareKernel();
    let started = 0;
    kernel.monitor(() => started++);

    kernel._destroyed = true;
    kernel.shellSocket.emit("message", probeReply(kernel));
    kernel.ioSocket.emit("message", probeIdle(kernel));

    assert.equal(started, 0);
  });
});

// The ready probe sends into the socket every 500 ms for a minute, and the ack
// watchdog's interval holds the kernel — sockets, callbacks and all — for as
// long as it runs. A process that has exited answers neither, so both have to
// stop with it, or a session accumulates one immortal kernel per death.
describe("kernel process exit", () => {
  beforeEach(() => {
    ZMQKernel = currentPackageRequire("./lib/zmq-kernel");
  });
  let kernel;

  function exitingKernel(lifecycle) {
    const listeners = {};
    const childProcess = {
      stdout: { on() {} },
      stderr: { on() {} },
      on(event, listener) {
        listeners[event] = listener;
      },
      exit: (code) => listeners.exit?.(code, null),
      error: (error) => listeners.error?.(error),
    };

    const instance = Object.create(ZMQKernel.prototype);
    instance._destroyed = false;
    instance.lifecycle = lifecycle;
    // A kernel that is "ready" or "restarting" has been ready before; only
    // "loading" means its own first startup is still in flight.
    instance._everReady = lifecycle !== "loading";
    instance._expectingExit = false;
    // Both real call sites set this to the child they then monitor: the
    // constructor for the first process, `_socketRestart` for each one after.
    instance.kernelProcess = childProcess;
    instance.kernelSpec = { display_name: "Python 3" };
    instance.executionCallbacks = {};
    instance._readyProbeIds = new Set();
    instance.shellSocket = null;
    instance.ioSocket = null;
    instance.stdinSocket = null;
    instance.connectionFile = null;
    instance.lost = [];
    instance.cleared = [];
    instance.states = [];
    instance.setLifecycle = (value) => {
      instance.lifecycle = value;
    };
    instance.setExecutionState = (value) => instance.states.push(value);
    instance._cancelReadiness = () => {
      instance.readinessCanceled = true;
    };
    instance.emitDidLoseKernel = (reason) => instance.lost.push(reason);
    instance._clearState = (reason) => instance.cleared.push(reason);
    // Stand in for real timers so the spec asserts on the clearing, not on
    // whatever the frozen clock would or would not deliver.
    instance._readyProbe = setInterval(() => {}, 1000);
    instance._ackWatchdog = setInterval(() => {}, 1000);
    instance.monitorNotifications(childProcess);
    return { instance, childProcess };
  }

  afterEach(() => {
    kernel?._stopReadyProbe();
    kernel?._stopAckWatchdog();
    kernel = null;
  });

  it("stops both timers when the kernel dies", () => {
    const { instance, childProcess } = exitingKernel("ready");
    kernel = instance;

    childProcess.exit(1);

    assert.equal(instance._readyProbe, null);
    assert.equal(instance._ackWatchdog, null);
  });

  it("declares the restart failed when the new process dies", (t) => {
    // Only the new process can reach this handler while restarting — the
    // identity guard filters the one the restart killed. Left unhandled, the
    // probe exhausted in silence and the restart reentry guard swallowed
    // every retry: the kernel wedged in "restarting" for the window's life.
    t.mock.method(lumine.notifications, "addError", () => {});
    const { instance, childProcess } = exitingKernel("restarting");
    kernel = instance;

    childProcess.exit(1);

    assert.equal(instance._readyProbe, null);
    assert.equal(instance._ackWatchdog, null);
    assert.equal(instance.lifecycle, "dead");
    // The bar was set to "restarting" by the restart itself, and with no
    // destroy coming, nothing else would ever move it again.
    assert.deepEqual(instance.states, ["dead"]);
    // The round's readiness listeners go with it — one rides `message` per
    // socket, and a failed restart used to leave them until destroy.
    assert.equal(instance.readinessCanceled, true);
    assert.deepEqual(instance.lost, ["Kernel process died during restart"]);
    assert.deepEqual(instance.cleared, ["Kernel process died during restart"]);
    assert.ok(lumine.notifications.addError.mock.callCount() > 0);
  });

  it("settles a child-process error even when no exit event follows", (t) => {
    t.mock.method(lumine.notifications, "addError", () => {});
    const { instance, childProcess } = exitingKernel("restarting");
    kernel = instance;

    childProcess.error(new Error("spawn failed"));

    assert.equal(instance.kernelProcess, null);
    assert.equal(instance.lifecycle, "dead");
    assert.deepEqual(instance.states, ["dead"]);
    assert.deepEqual(instance.lost, ["spawn failed"]);
    assert.deepEqual(instance.cleared, ["spawn failed"]);
    assert.ok(lumine.notifications.addError.mock.callCount() > 0);
  });

  it("consumes the expected-exit flag with the exit it describes", (t) => {
    // Latched forever, the flag from an exhaustion-killed kernel survived
    // into the restarted process, and every later death — a genuine crash
    // included — was settled as a quiet shutdown.
    t.mock.method(lumine.notifications, "addError", () => {});
    const { instance, childProcess } = exitingKernel("ready");
    kernel = instance;
    instance._expectingExit = true;

    childProcess.exit(0);
    assert.equal(instance._expectingExit, false);

    // The next process's death is judged on its own.
    const listeners = {};
    const replacement = {
      stdout: { on() {} },
      stderr: { on() {} },
      on(event, listener) {
        listeners[event] = listener;
      },
      exit: (code) => listeners.exit?.(code, null),
    };
    instance.kernelProcess = replacement;
    instance._destroyed = false;
    instance.lifecycle = "ready";
    instance.monitorNotifications(replacement);
    replacement.exit(1);

    assert.deepEqual(instance.lost, ["Kernel shut down", "Kernel process exited"]);
    assert.ok(lumine.notifications.addError.mock.callCount() > 0);
  });

  it("keeps quiet about the exit a shutdown asked for", (t) => {
    // Whatever the exit code says, an exit the user requested is not a
    // crash, and announcing it as one taught people to ignore the real ones.
    t.mock.method(lumine.notifications, "addError", () => {});
    const { instance, childProcess } = exitingKernel("ready");
    kernel = instance;
    instance._expectingExit = true;

    childProcess.exit(1);

    assert.equal(instance.lifecycle, "dead");
    assert.deepEqual(instance.lost, ["Kernel shut down"]);
    assert.deepEqual(instance.cleared, ["Kernel shut down"]);
    assert.equal(lumine.notifications.addError.mock.callCount(), 0);
  });

  it("settles a running kernel's crash even while a same-name kernel starts", () => {
    // `startingKernels` is keyed by display name, and two kernels of one
    // spec is the normal multi-file state. Keyed on the name, a running
    // kernel dying during its sibling's startup window was classed as a
    // failed start: no lose event — its cells spun forever — and the
    // sibling's starting marker deleted from under it.
    const store = currentPackageRequire("./lib/store");
    store.startingKernels.set("Python 3", true);
    const { instance, childProcess } = exitingKernel("ready");
    kernel = instance;

    try {
      childProcess.exit(1);

      assert.deepEqual(instance.lost, ["Kernel process exited"]);
      assert.equal(store.startingKernels.has("Python 3"), true);
    } finally {
      store.startingKernels.delete("Python 3");
    }
  });

  it("cleans up its own failed start", () => {
    const store = currentPackageRequire("./lib/store");
    store.startingKernels.set("Python 3", true);
    const { instance, childProcess } = exitingKernel("loading");
    kernel = instance;

    try {
      childProcess.exit(1);

      assert.equal(store.startingKernels.has("Python 3"), false);
      assert.deepEqual(instance.lost, []);
    } finally {
      store.startingKernels.delete("Python 3");
    }
  });

  it("ignores the exit of a process it has already replaced", () => {
    // The restart's own timing race: the new process can answer, and finish()
    // can flip the lifecycle back to "ready", before the old child's exit is
    // delivered. Read as the live kernel dying, that straggler stops the
    // timers of a kernel that is up and serving cells — and the watchdog has
    // no other arming point, so it stays off for good.
    const { instance, childProcess } = exitingKernel("restarting");
    kernel = instance;
    const replacement = { exit: () => {} };
    instance.kernelProcess = replacement;
    instance.lifecycle = "ready";

    childProcess.exit(0);

    assert.notEqual(instance._readyProbe, null);
    assert.notEqual(instance._ackWatchdog, null);
  });

  it("still acts on the exit of the process it is currently running", () => {
    // The negative control: identity is the test, not staleness in general.
    const { instance, childProcess } = exitingKernel("ready");
    kernel = instance;

    childProcess.exit(1);

    assert.equal(instance._readyProbe, null);
    assert.equal(instance._ackWatchdog, null);
  });
});
