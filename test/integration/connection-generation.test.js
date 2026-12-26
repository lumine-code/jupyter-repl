const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const childProcess = require("node:child_process");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const { EventEmitter, once } = require("node:events");
const net = require("node:net");
const { PassThrough } = require("node:stream");
const { Disposable, Emitter } = require("lumine");

function deferred() {
  let resolve, reject;
  const promise = new Promise((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

describe("local connection generation resource ownership", () => {
  let ZMQKernel,
    kernel,
    owner,
    children,
    sockets,
    events,
    removedFiles,
    unloadCallbacks,
    unloadHooks;

  function child(pid) {
    const process = new EventEmitter();
    process.pid = pid;
    process.exitCode = null;
    process.signalCode = null;
    process.stdout = new PassThrough();
    process.stderr = new PassThrough();
    children.push(process);
    return process;
  }

  function socket(t, name, nativeClose = null) {
    const resourceClose = deferred();
    const result = new EventEmitter();
    sockets.push(result);
    result.closedResources = resourceClose.promise;
    result.closed = false;
    result.close = t.mock.fn((forUnload) => {
      events.push(`${name}:${forUnload ? "force-close" : "close"}`);
      if (forUnload || !nativeClose) {
        result.closed = true;
        resourceClose.resolve();
        return Promise.resolve();
      }
      return nativeClose.promise.then(() => {
        result.closed = true;
      });
    });
    result.send = t.mock.fn(async () => {});
    return result;
  }

  function generation(process, file) {
    return {
      spawn: process,
      connectionFile: file,
      config: {
        signature_scheme: "hmac-sha256",
        key: "secret",
        transport: "tcp",
        ip: "127.0.0.1",
        shell_port: 12345,
        iopub_port: 12346,
        stdin_port: 12347,
      },
    };
  }

  beforeEach((t) => {
    ZMQKernel = require("../../lib/zmq-kernel");
    kernel = Object.create(ZMQKernel.prototype);
    children = [];
    sockets = [];
    events = [];
    removedFiles = [];
    unloadCallbacks = [];
    unloadHooks = new Set();
    t.mock.method(lumine.window, "onWillDestroy", (callback) => {
      unloadCallbacks.push(callback);
      unloadHooks.add(callback);
      return new Disposable(() => unloadHooks.delete(callback));
    });
    kernel._destroyed = false;
    kernel._emitter = new Emitter();
    kernel.lifecycle = "ready";
    kernel.executionState = "idle";
    kernel.kernelSpec = { display_name: "Generation test", language: "python" };
    kernel.grammar = { name: "Python", scopeName: "source.python" };
    kernel.displayName = "Generation test";
    kernel.startingKernelKey = "generation-test";
    kernel.options = {};
    kernel._connectionGeneration = 1;
    kernel.sessionId = "original-session";
    kernel.connection = generation(null, null).config;
    kernel.connectionFile = null;
    kernel.kernelProcess = null;
    kernel._everReady = true;
    kernel._expectingExit = false;
    kernel.executionCallbacks = {};
    kernel._readyProbeIds = new Set();
    kernel._shellQueue = [];
    kernel._quarantinedRequestIds = new Set();
    kernel._clearState = t.mock.fn(async () => {});
    kernel._clearRecovery = t.mock.fn(async () => {});
    kernel._clearStartingMarker = t.mock.fn();
    kernel._stopReadyProbe = t.mock.fn();
    kernel._stopAckWatchdog = t.mock.fn();
    kernel._cancelReadiness = t.mock.fn();
    kernel.emitDidLoseKernel = t.mock.fn();
    kernel._showUnresponsiveNotification = t.mock.fn();
    kernel._executeStartupCode = t.mock.fn();
    kernel.connect = t.mock.fn((done) => done());
    kernel._killProcessTree = t.mock.fn(async (process) => {
      events.push(`kill:${process?.pid ?? "none"}`);
      if (process) process.exitCode = 0;
    });
    t.mock.method(fs, "unlinkSync", (file) => removedFiles.push(file));
    for (const method of ["addError", "addWarning", "addInfo"]) {
      t.mock.method(
        lumine.notifications,
        method,
        (
          (value) => () =>
            value
        )({ dismiss() {} }),
      );
    }
    const getConfig = lumine.config.get.bind(lumine.config);
    t.mock.method(lumine.config, "get", (key) =>
      key === "jupyter-repl.kernelNotifications" ? true : getConfig(key),
    );
    owner = kernel._connectionOwner();
  });

  afterEach(async () => {
    kernel._destroyed = true;
    await Promise.all(sockets.map((item) => item.close(true, true)));
    owner._unloadSubscription?.dispose();
    owner.detachProcess?.(kernel.kernelProcess);
    for (const process of children) {
      owner.detachProcess?.(process);
      process.stdout.destroy();
      process.stderr.destroy();
    }
    kernel._emitter?.dispose();
  });

  it("detaches old socket references before waiting without retiring a replacement set", async (t) => {
    const nativeClose = deferred();
    const old = [
      socket(t, "old-shell", nativeClose),
      socket(t, "old-iopub"),
      socket(t, "old-stdin"),
    ];
    [kernel.shellSocket, kernel.ioSocket, kernel.stdinSocket] = old;
    const closing = owner.releaseSockets(false, true);
    assert.equal(kernel.shellSocket, null);
    assert.equal(kernel.ioSocket, null);
    assert.equal(kernel.stdinSocket, null);
    const fresh = [socket(t, "fresh-shell"), socket(t, "fresh-iopub"), socket(t, "fresh-stdin")];
    [kernel.shellSocket, kernel.ioSocket, kernel.stdinSocket] = fresh;
    kernel._connectionGeneration++;
    nativeClose.resolve();
    await closing;

    assert.equal(kernel.shellSocket, fresh[0]);
    assert.equal(kernel.ioSocket, fresh[1]);
    assert.equal(kernel.stdinSocket, fresh[2]);
    assert.equal(
      fresh.every((item) => item.close.mock.callCount() === 0),
      true,
    );
    assert.equal(
      old.every((item) => item.close.mock.callCount() === 1),
      true,
    );
  });

  for (const nativeClosed of [false, true]) {
    it(`forces a retired socket's resources closed before unload kills the peer (${nativeClosed ? "observer pending" : "send pending"})`, async (t) => {
      const nativeClose = deferred();
      const old = socket(t, "retired", nativeClose);
      const process = child(100);
      kernel.shellSocket = old;
      kernel.kernelProcess = process;
      const closing = owner.releaseSockets(false, true);
      if (nativeClosed) {
        nativeClose.resolve();
        await closing;
      }
      assert.equal(kernel.shellSocket, null);
      kernel._destroyed = true;
      await owner.destroy(true, Promise.resolve(), true);

      assert.ok(
        old.close.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [true, true])),
      );
      assert.ok(events.indexOf("retired:force-close") < events.indexOf("kill:100"));
      assert.ok(
        kernel._killProcessTree.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, [process]),
        ),
      );
      nativeClose.resolve();
      await closing;
    });
  }

  it("escalates an ordinary destroy to unload without losing the peer or killing twice", async (t) => {
    const nativeClose = deferred();
    const processDeath = deferred();
    const old = socket(t, "retired", nativeClose);
    const process = child(100);
    kernel.shellSocket = old;
    kernel.kernelProcess = process;
    kernel._destroyed = true;
    kernel._killProcessTree.mock.mockImplementation((value) => {
      assert.equal(value, process);
      events.push("kill:100");
      return processDeath.promise;
    });
    const ordinary = owner.destroy(false, Promise.resolve(), true);
    assert.equal(kernel.kernelProcess, null);
    assert.equal(kernel._killProcessTree.mock.callCount(), 0);
    const unloading = owner.destroy(true, Promise.resolve(), true);

    assert.ok(old.close.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [true, true])));
    assert.ok(events.indexOf("retired:force-close") < events.indexOf("kill:100"));
    assert.equal(kernel._killProcessTree.mock.callCount(), 1);
    processDeath.resolve();
    await unloading;
    nativeClose.resolve();
    await ordinary;
    assert.equal(kernel._killProcessTree.mock.callCount(), 1);
  });

  it("keeps unload cleanup reachable after the public facade leaves the store", async (t) => {
    const nativeClose = deferred();
    const processDeath = deferred();
    const old = socket(t, "retired", nativeClose);
    const process = child(100);
    kernel.shellSocket = old;
    kernel.kernelProcess = process;
    kernel.supportsComms = false;
    kernel._killProcessTree.mock.mockImplementation((value) => {
      assert.equal(value, process);
      events.push("kill:100");
      return processDeath.promise;
    });
    const Kernel = require("../../lib/kernel");
    const facade = new Kernel(kernel);
    const store = require("../../lib/store");
    const previous = store.runningKernels;
    store.runningKernels = [facade];
    const removed = t.mock.method(store, "deleteKernel", (item) => {
      store.runningKernels = store.runningKernels.filter((candidate) => candidate !== item);
    });
    try {
      facade.destroy();
      const ordinary = owner.teardownPromise;
      const unload = unloadCallbacks.at(-1);
      assert.ok(removed.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [facade])));
      assert.deepEqual(store.runningKernels, []);
      assert.equal(typeof unload, "function");
      assert.equal(unloadHooks.has(unload), true);
      assert.equal(kernel._killProcessTree.mock.callCount(), 0);

      unload();

      assert.ok(
        old.close.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [true, true])),
      );
      assert.ok(events.indexOf("retired:force-close") < events.indexOf("kill:100"));
      assert.equal(kernel._killProcessTree.mock.callCount(), 1);
      processDeath.resolve();
      await owner.teardownPromise;
      nativeClose.resolve();
      await ordinary;
      assert.equal(kernel._killProcessTree.mock.callCount(), 1);
      assert.equal(unloadHooks.has(unload), false);
    } finally {
      store.runningKernels = previous;
    }
  });

  it("closes sockets before killing the old tree and launches only after its death", async (t) => {
    const nativeClose = deferred();
    const processDeath = deferred();
    const killing = deferred();
    const process = child(100);
    const replacement = child(200);
    kernel.shellSocket = socket(t, "shell", nativeClose);
    kernel.kernelProcess = process;
    kernel.connectionFile = "old-owned.json";
    kernel._killProcessTree.mock.mockImplementation((value) => {
      assert.equal(value, process);
      events.push("kill");
      killing.resolve();
      return processDeath.promise;
    });
    kernel._launchFreshGeneration = t.mock.fn(async () => {
      events.push("launch");
      return generation(replacement, "new-owned.json");
    });
    const restarting = kernel.restart();
    await Promise.resolve();
    assert.equal(kernel._killProcessTree.mock.callCount(), 0);
    assert.equal(kernel._launchFreshGeneration.mock.callCount(), 0);
    nativeClose.resolve();
    await killing.promise;
    assert.equal(kernel._launchFreshGeneration.mock.callCount(), 0);
    processDeath.resolve();
    assert.equal(await restarting, true);

    assert.deepEqual(events, ["shell:close", "kill", "launch"]);
    assert.deepEqual(removedFiles, ["old-owned.json"]);
    assert.equal(kernel.kernelProcess, replacement);
    assert.equal(kernel.connectionFile, "new-owned.json");
  });

  it("shares concurrent restarts and calls each successful restart callback once", async (t) => {
    const launched = deferred();
    const entered = deferred();
    const replacement = child(200);
    kernel._launchFreshGeneration = t.mock.fn(() => {
      entered.resolve();
      return launched.promise;
    });
    const firstDone = t.mock.fn();
    const secondDone = t.mock.fn();
    const first = kernel.restart(firstDone);
    const second = kernel.restart(secondDone);
    assert.equal(second, first);
    await entered.promise;
    launched.resolve(generation(replacement, "fresh.json"));
    assert.equal(await first, true);
    await second;

    assert.equal(kernel._launchFreshGeneration.mock.callCount(), 1);
    assert.equal(kernel.connect.mock.callCount(), 1);
    assert.equal(kernel._executeStartupCode.mock.callCount(), 1);
    assert.equal(firstDone.mock.callCount(), 1);
    assert.equal(secondDone.mock.callCount(), 1);
    assert.equal(kernel._restartPromise, null);
  });

  it("retires once and publishes ready only after startup finishes", async () => {
    const startup = deferred();
    const startupEntered = deferred();
    kernel._launchFreshGeneration = async () => generation(child(200), "fresh.json");
    kernel._executeStartupCode.mock.mockImplementation(() => {
      startupEntered.resolve();
      return startup.promise;
    });
    const transitions = [];
    kernel.onDidChangeLifecycle((state) => transitions.push(state));

    const restarting = kernel.restart();
    assert.equal(kernel.lifecycle, "restarting");
    assert.deepEqual(
      kernel._clearState.mock.calls.map((call) => call.arguments),
      [["Kernel restarted", false, true]],
    );
    assert.equal(kernel.restart(), restarting);
    await startupEntered.promise;
    assert.equal(kernel.lifecycle, "restarting");

    startup.resolve();
    assert.equal(await restarting, true);
    assert.deepEqual(transitions, ["restarting", "ready"]);
    assert.equal(kernel._clearState.mock.callCount(), 1);
  });

  it("restores the old process's exact handlers when its tree cannot be retired", async (t) => {
    const process = child(100);
    kernel.kernelProcess = process;
    kernel.connectionFile = "surviving-old.json";
    kernel.shellSocket = socket(t, "old-shell");
    kernel.monitorNotifications(process);
    const original = {
      error: process.listeners("error").slice(),
      exit: process.listeners("exit").slice(),
      stdout: process.stdout.listeners("data").slice(),
      stderr: process.stderr.listeners("data").slice(),
    };
    kernel._killProcessTree.mock.mockImplementation(
      (
        (error) => () =>
          Promise.reject(error)
      )(new Error("old tree survives")),
    );
    kernel._launchFreshGeneration = t.mock.fn();

    assert.equal(await kernel.restart(), false);

    assert.equal(kernel.kernelProcess, process);
    assert.equal(kernel.connectionFile, "surviving-old.json");
    assert.deepEqual(process.listeners("error"), original.error);
    assert.deepEqual(process.listeners("exit"), original.exit);
    assert.deepEqual(process.stdout.listeners("data"), original.stdout);
    assert.deepEqual(process.stderr.listeners("data"), original.stderr);
    assert.equal(kernel._launchFreshGeneration.mock.callCount(), 0);
    assert.ok(!removedFiles.includes("surviving-old.json"));

    kernel._killProcessTree.mock.mockImplementation(
      (
        (value) => () =>
          Promise.resolve(value)
      )({ exited: true, verified: true, error: null }),
    );
    kernel._launchFreshGeneration.mock.mockImplementation(
      (
        (value) => () =>
          Promise.resolve(value)
      )(generation(child(200), "retry.json")),
    );
    assert.equal(await kernel.restart(), true);
    assert.equal(kernel._killProcessTree.mock.callCount(), 2);
    assert.ok(removedFiles.includes("surviving-old.json"));
  });

  it("allows replacement after the kernel exited gracefully before a sweep", async (t) => {
    const process = child(100);
    process.exitCode = 0;
    process.kill = t.mock.fn();
    kernel.kernelProcess = process;
    kernel._killProcessTree = ZMQKernel.prototype._killProcessTree;
    kernel._launchFreshGeneration = async () => generation(child(200), "fresh.json");

    assert.equal(await kernel.restart(), true);
    assert.equal(process.kill.mock.callCount(), 0);
    assert.equal(kernel.kernelProcess.pid, 200);
  });

  if (process.platform === "win32") {
    it(
      "blocks restart after a failed sweep leaves the kernel alive behind its launcher",
      { timeout: 15000 },
      async (t) => {
        const pipe = "\\\\.\\pipe\\lumine-kernel-" + randomUUID();
        const server = net.createServer();
        const signal = AbortSignal.timeout(10000);
        let launcher, peer;
        try {
          server.listen(pipe);
          await once(server, "listening", { signal });
          const connected = once(server, "connection", { signal });
          // The kernel echoes on its own pipe even after its launcher dies.
          // Closing the peer releases it without using a potentially stale PID.
          const descendant = [
            "const socket = require('node:net').connect(process.argv[1]);",
            "socket.on('data', data => socket.write(data));",
            "setTimeout(() => process.exit(1), 12000).unref();",
          ].join("\n");
          const shim = [
            "require('node:child_process').spawn(process.execPath, ['-e', ...process.argv.slice(1)],",
            "  { detached: true, windowsHide: true, stdio: 'ignore' });",
          ].join("\n");
          launcher = childProcess.spawn(process.execPath, ["-e", shim, descendant, pipe], {
            stdio: "ignore",
            windowsHide: true,
            env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
          });
          [peer] = await connected;
          const sweep = t.mock.method(childProcess, "spawn", () => {
            throw new Error("taskkill unavailable");
          });
          kernel._killProcessTree = ZMQKernel.prototype._killProcessTree;
          kernel.kernelProcess = launcher;
          kernel.connectionFile = "unverified.json";
          kernel._launchFreshGeneration = t.mock.fn();

          assert.equal(await kernel.restart(), false);
          assert.equal(launcher.exitCode !== null || launcher.signalCode !== null, true);
          const response = once(peer, "data", { signal });
          peer.write("x");
          assert.equal((await response)[0].toString(), "x");
          assert.equal(await kernel.restart(), false);
          assert.equal(kernel.lifecycle, "unresponsive");
          assert.equal(kernel.kernelProcess, launcher);
          assert.equal(kernel._launchFreshGeneration.mock.callCount(), 0);
          assert.ok(!removedFiles.includes("unverified.json"));

          kernel._destroyed = true;
          await owner.destroy(false, Promise.resolve(), true);
          assert.ok(removedFiles.includes("unverified.json"));
          assert.ok(owner.retiringProcesses.size === 0);
          assert.equal(sweep.mock.callCount(), 1);
          assert.equal(sweep.mock.calls.at(0).arguments[0], "taskkill");
        } finally {
          peer?.destroy();
          server.close();
          if (launcher && launcher.exitCode === null && launcher.signalCode === null) {
            launcher.kill("SIGKILL");
          }
        }
      },
    );
  }

  it("publishes one shutdown latch before reentrant cleanup and refuses a restart", async (t) => {
    kernel.lifecycle = "unresponsive";
    kernel.shellSocket = socket(t, "shell");
    kernel.kernelProcess = child(100);
    let reentrant;
    kernel._clearRecovery.mock.mockImplementation(() => {
      reentrant = kernel.shutdown();
      return Promise.resolve();
    });
    kernel._launchFreshGeneration = t.mock.fn();
    const shutdown = kernel.shutdown();
    const concurrent = kernel.shutdown();

    assert.equal(reentrant, shutdown);
    assert.equal(concurrent, shutdown);
    assert.equal(await kernel.restart(), false);
    await shutdown;
    assert.equal(kernel._killProcessTree.mock.callCount(), 1);
    assert.equal(kernel._launchFreshGeneration.mock.callCount(), 0);
  });

  it("refuses restart after shutdown quiesces the transport", async (t) => {
    kernel._launchFreshGeneration = t.mock.fn();
    kernel.setLifecycle("shutting-down");

    assert.equal(owner.shutdownPromise, null);
    assert.equal(kernel.canRestart, false);
    assert.equal(await kernel.restart(), false);
    assert.equal(kernel._clearState.mock.callCount(), 0);
    assert.equal(kernel._launchFreshGeneration.mock.callCount(), 0);
  });

  for (const initial of [false, true]) {
    for (const killFails of [false, true]) {
      it(`${initial ? "initial startup" : "restart"} ${killFails ? "retains an abandoned child and file after failed termination" : "disposes a child and its file when launch finishes after destruction"}`, async (t) => {
        const launched = deferred();
        const entered = deferred();
        const late = child(300);
        const launch = t.mock.fn(() => {
          entered.resolve();
          return launched.promise;
        });
        if (initial) kernel._launchInitialGeneration = launch;
        else kernel._launchFreshGeneration = launch;
        kernel._killProcessTree.mock.mockImplementation(async (value) => {
          if (value !== late) return;
          if (killFails) throw new Error("abandoned process survives");
          value.exitCode = 0;
        });
        const started = t.mock.fn();
        const pending = initial ? owner.start({}, started) : kernel.restart(started);
        await entered.promise;
        kernel._destroyed = true;
        launched.resolve(generation(late, "abandoned-owned.json"));
        await pending;

        assert.equal(kernel.connect.mock.callCount(), 0);
        assert.equal(started.mock.callCount(), 0);
        assert.equal(kernel._executeStartupCode.mock.callCount(), 0);
        assert.equal(kernel._connectionGeneration, 1);
        if (killFails) {
          assert.equal(kernel.kernelProcess, late);
          assert.equal(kernel.connectionFile, "abandoned-owned.json");
          assert.ok(!removedFiles.includes("abandoned-owned.json"));
          assert.equal(kernel.lifecycle, "unresponsive");
        } else {
          assert.equal(kernel.kernelProcess, null);
          assert.ok(removedFiles.includes("abandoned-owned.json"));
        }
      });
    }
  }

  it("ignores queued callbacks from a replaced child's process and output streams", () => {
    const old = child(100);
    kernel.kernelProcess = old;
    kernel.monitorNotifications(old);
    const callbacks = {
      error: old.listeners("error").slice(),
      exit: old.listeners("exit").slice(),
      stdout: old.stdout.listeners("data").slice(),
      stderr: old.stderr.listeners("data").slice(),
    };
    const fresh = child(200);
    kernel.kernelProcess = fresh;
    kernel._connectionGeneration++;
    kernel.connectionFile = "fresh-owned.json";
    for (const callback of callbacks.error) callback(new Error("old process error"));
    for (const callback of callbacks.exit) callback(1, null);
    for (const callback of callbacks.stdout) callback(Buffer.from("old output"));
    for (const callback of callbacks.stderr) callback(Buffer.from("old traceback"));

    assert.equal(kernel.kernelProcess, fresh);
    assert.equal(kernel.connectionFile, "fresh-owned.json");
    assert.equal(kernel.lifecycle, "ready");
    assert.equal(kernel._clearState.mock.callCount(), 0);
    assert.equal(kernel._stopReadyProbe.mock.callCount(), 0);
    assert.equal(kernel._stopAckWatchdog.mock.callCount(), 0);
    assert.equal(lumine.notifications.addInfo.mock.callCount(), 0);
    assert.equal(lumine.notifications.addError.mock.callCount(), 0);
    assert.deepEqual(removedFiles, []);
  });

  it("cannot complete or dispose the current readiness round from saved old callbacks", (t) => {
    const oldShell = socket(t, "old-shell");
    const oldIO = socket(t, "old-iopub");
    kernel.shellSocket = oldShell;
    kernel.ioSocket = oldIO;
    kernel.stdinSocket = { writable: true };
    kernel._startAckWatchdog = t.mock.fn();
    const oldStarted = t.mock.fn();
    const started = t.mock.fn();
    kernel.monitor(oldStarted);
    const oldID = [...kernel._readyProbeIds][0];
    const oldReply = oldShell.listeners("message")[0];
    const oldIdle = oldIO.listeners("message")[0];
    const oldSession = kernel.sessionId;
    kernel._cancelReadiness();
    kernel._connectionGeneration++;
    kernel.sessionId = "new-session";
    const shell = socket(t, "new-shell");
    const io = socket(t, "new-iopub");
    kernel.shellSocket = shell;
    kernel.ioSocket = io;
    kernel.setLifecycle("restarting");
    kernel.monitor(started);
    const cancelCurrent = kernel._cancelReadiness;
    const reply = (id, session) => ({
      header: { msg_id: `${id}_reply`, msg_type: "kernel_info_reply" },
      parent_header: { msg_id: id, session, msg_type: "kernel_info_request" },
      content: {},
    });
    const idle = (id, session) => ({
      header: { msg_id: `${id}_idle`, msg_type: "status" },
      parent_header: { msg_id: id, session, msg_type: "kernel_info_request" },
      content: { execution_state: "idle" },
    });

    oldReply(reply(oldID, oldSession));
    oldIdle(idle(oldID, oldSession));

    assert.equal(oldStarted.mock.callCount(), 0);
    assert.equal(started.mock.callCount(), 0);
    assert.equal(kernel.lifecycle, "restarting");
    assert.equal(kernel._startAckWatchdog.mock.callCount(), 0);
    assert.equal(kernel._cancelReadiness, cancelCurrent);
    assert.equal(shell.listenerCount("message"), 1);
    assert.equal(io.listenerCount("message"), 1);

    const currentID = [...kernel._readyProbeIds][0];
    shell.emit("message", reply(currentID, kernel.sessionId));
    io.emit("message", idle(currentID, kernel.sessionId));
    assert.equal(started.mock.callCount(), 1);
    assert.equal(oldStarted.mock.callCount(), 0);
    assert.equal(kernel.lifecycle, "restarting");
  });

  it("detaches only its own listeners and keeps the old pipes draining", () => {
    const process = child(100);
    const externalError = () => {};
    const externalExit = () => {};
    const externalOutput = () => {};
    process.on("error", externalError);
    process.on("exit", externalExit);
    process.stdout.on("data", externalOutput);
    process.stderr.on("data", externalOutput);
    kernel.kernelProcess = process;
    kernel.monitorNotifications(process);
    process.stdout.pause();
    process.stderr.pause();

    owner.detachProcess(process);

    assert.deepEqual(process.listeners("error"), [externalError]);
    assert.deepEqual(process.listeners("exit"), [externalExit]);
    assert.deepEqual(process.stdout.listeners("data"), [externalOutput]);
    assert.deepEqual(process.stderr.listeners("data"), [externalOutput]);
    assert.equal(process.stdout.readableFlowing, true);
    assert.equal(process.stderr.readableFlowing, true);
  });

  it("keeps a failed destroy's child reachable for another cleanup attempt", async () => {
    const process = child(100);
    kernel.kernelProcess = process;
    kernel.connectionFile = "still-owned.json";
    kernel._destroyed = true;
    kernel._killProcessTree.mock.mockImplementation(
      (
        (error) => () =>
          Promise.reject(error)
      )(new Error("process tree survives")),
    );

    await owner.destroy(false, Promise.resolve(), true);

    assert.equal(kernel.kernelProcess, process);
    assert.equal(kernel.connectionFile, "still-owned.json");
  });
});
