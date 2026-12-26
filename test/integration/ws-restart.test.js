const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const WSKernel = require("../../lib/ws-kernel");
const { ServerConnection } = require("@jupyterlab/services");

function signal() {
  const listeners = new Set();
  return {
    connect: (callback) => listeners.add(callback),
    disconnect: (callback) => listeners.delete(callback),
    emit: (sender, value) => {
      for (const callback of [...listeners]) callback(sender, value);
    },
  };
}

function response(body, status = 200) {
  return Promise.resolve({ status, json: () => Promise.resolve(body) });
}

function controlledGateway(t) {
  const probes = [];
  const sessions = [];
  const kernelModel = { id: "remote-kernel", name: "python3" };
  const model = {
    id: "remote-session",
    kernel: kernelModel,
    path: "test.ipynb",
    name: "Test",
    type: "notebook",
  };
  const restart = t.mock.fn(() => response(kernelModel));
  const getSession = t.mock.fn(() => response(model));
  const shutdown = t.mock.fn(() => response(null, 204));
  const settings = ServerConnection.makeSettings({
    baseUrl: "https://controlled-gateway.invalid/",
    fetch: (request) => {
      if (request.method === "POST") return restart(request);
      if (request.method === "GET") return getSession(request);
      if (request.method === "DELETE") return shutdown(request);
      throw new Error("Unexpected gateway request");
    },
  });

  function connect() {
    const targets = new Map();
    const remote = {
      ...kernelModel,
      serverSettings: settings,
      clientId: "client-" + sessions.length,
      username: "test",
      status: "idle",
      connectionStatus: "connected",
      statusChanged: signal(),
      connectionStatusChanged: signal(),
      iopubMessage: signal(),
      targets,
      registerCommTarget(name, handler) {
        targets.set(name, handler);
      },
      removeCommTarget(name, handler) {
        if (targets.get(name) === handler) targets.delete(name);
      },
      requestExecute: t.mock.fn(),
      requestComplete: t.mock.fn(),
      sendShellMessage: t.mock.fn((message) => {
        const result = Promise.withResolvers();
        const probe = {
          message,
          done: result.promise,
          reply: () =>
            result.resolve({
              header: { msg_type: "kernel_info_reply" },
              parent_header: message.header,
              content: { status: "ok", language_info: { name: "python", version: "3.14" } },
            }),
          dispose: t.mock.fn(),
        };
        probes.push(probe);
        return probe;
      }),
      setStatus(status) {
        this.status = status;
        this.statusChanged.emit(this, status);
      },
      setConnectionStatus(status) {
        this.connectionStatus = status;
        this.connectionStatusChanged.emit(this, status);
      },
    };
    const session = {
      id: model.id,
      model,
      serverSettings: settings,
      kernel: remote,
      kernelChanged: signal(),
      dispose: t.mock.fn(),
    };
    sessions.push(session);
    return session;
  }

  const session = connect();
  const manager = {
    connectTo: t.mock.fn(connect),
    dispose: t.mock.fn(),
  };
  const transport = new WSKernel(
    "test gateway",
    { display_name: "Python", language: "python" },
    null,
    session,
    { sessionManager: manager },
  );
  return {
    transport,
    session,
    sessions,
    probes,
    model,
    manager,
    connect,
    restart,
    getSession,
    shutdown,
  };
}

async function flushMicrotasks() {
  for (let turn = 0; turn < 28; turn++) await Promise.resolve();
}

describe("WebSocket kernel restart", () => {
  let gateway, transport, remote, probes, session;

  beforeEach((t) => {
    gateway = controlledGateway(t);
    ({ transport, probes, session } = gateway);
    remote = session.kernel;
  });

  afterEach(async () => {
    transport.destroy();
    await flushMicrotasks();
  });

  it("coalesces restarts and opens readiness for the fresh client only after its probe", async (t) => {
    transport.setExecutionCount(4);
    transport.setLastExecutionTime("10s");
    const reset = t.mock.fn();
    const reentered = [];
    transport.onDidResetComms(reset);
    transport.onDidChangeLifecycle((state) => {
      if (state === "ready") reentered.push(transport.restart());
    });

    const first = transport.restart();
    assert.equal(transport.restart(), first);
    await flushMicrotasks();
    assert.equal(transport.lifecycle, "restarting");
    assert.ok(transport.executionCount === 0);
    assert.equal(transport.lastExecutionTime, "No execution");
    assert.equal(gateway.restart.mock.callCount(), 1);
    assert.deepEqual(
      gateway.manager.connectTo.mock.calls.map((call) => call.arguments),
      [
        [
          {
            model: gateway.model,
            kernelConnectionOptions: { handleComms: true },
          },
        ],
      ],
    );
    const replacement = transport.session;
    assert.equal(replacement.id, session.id);
    assert.equal(replacement.kernel.id, remote.id);
    assert.notEqual(replacement.kernel.clientId, remote.clientId);
    assert.equal(session.dispose.mock.callCount(), 1);
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        replacement.kernel.sendShellMessage.mock.calls,
        [probes[0].message, true],
      ),
    );
    assert.equal(probes[0].message.header.msg_type, "kernel_info_request");
    assert.equal(probes[0].message.header.session, replacement.kernel.clientId);

    replacement.kernel.setStatus("idle");
    remote.setStatus("dead");
    const blockedExecution = t.mock.fn();
    const blockedCompletion = t.mock.fn();
    transport.execute("1 + 1", blockedExecution);
    transport.complete("abc", blockedCompletion);
    assert.equal(replacement.kernel.requestExecute.mock.callCount(), 0);
    assert.equal(replacement.kernel.requestComplete.mock.callCount(), 0);
    assert.equal(
      blockedExecution.mock.calls.at(0).arguments[0].content.ename,
      "KernelUnresponsive",
    );
    assert.equal(
      blockedCompletion.mock.calls.at(0).arguments[0].content.ename,
      "KernelUnresponsive",
    );

    probes[0].reply();
    assert.equal(await first, true);
    assert.deepEqual(reentered, [first]);
    assert.equal(transport.lifecycle, "ready");
    assert.deepEqual(transport.languageInfo, { name: "python", version: "3.14" });
    assert.equal(reset.mock.callCount(), 1);
  });

  it("retires the old generation once for an externally triggered restart", async (t) => {
    const results = [];
    const future = {
      msg: { header: { msg_id: "old-execution" } },
      done: new Promise(() => {}),
      dispose: t.mock.fn(),
    };
    remote.requestExecute.mock.mockImplementation(() => future);
    remote.requestComplete.mock.mockImplementation(
      (
        (value) => () =>
          value
      )(new Promise(() => {})),
    );
    transport.execute("old()", (message) => results.push(message.content.ename));
    transport.complete("old", (message) => results.push(message.content.ename));
    const resultsWhenReset = [];
    transport.onDidResetComms(() => resultsWhenReset.push([...results]));

    remote.setStatus("restarting");
    remote.setStatus("autorestarting");
    remote.setConnectionStatus("connecting");
    await flushMicrotasks();
    assert.ok(probes.length === 0);
    assert.equal(future.dispose.mock.callCount(), 1);
    assert.deepEqual(resultsWhenReset, [
      ["ExecutionOutcomeUnknown", "ExecutionOutcomeUnknown", undefined, "KernelUnresponsive"],
    ]);
    const restarted = transport.restart();
    remote.setConnectionStatus("connected");
    remote.setStatus("idle");
    await flushMicrotasks();
    assert.equal(probes.length, 1);
    assert.equal(transport.lifecycle, "restarting");
    assert.equal(gateway.restart.mock.callCount(), 0);
    assert.equal(gateway.manager.connectTo.mock.callCount(), 1);
    probes[0].reply();
    assert.equal(await restarted, true);
  });

  it("retains comm target claims while rejecting callbacks from the previous client", async (t) => {
    const joined = t.mock.fn();
    const claim = transport.registerCommTarget("test", joined);
    const previous = remote.targets.get("test");
    const restarted = transport.restart();
    await flushMicrotasks();
    probes[0].reply();
    assert.equal(await restarted, true);

    const targets = transport.session.kernel.targets;
    assert.equal(targets.has("test"), true);
    previous({ commId: "old", targetName: "test" }, {});
    assert.equal(joined.mock.callCount(), 0);
    targets.get("test")({ commId: "new", targetName: "test" }, {});
    assert.equal(joined.mock.callCount(), 1);
    claim.dispose();
    assert.equal(targets.has("test"), false);
  });

  it("disposes an unanswered probe and retries with a fresh request id", async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });

    const restarted = transport.restart();
    await flushMicrotasks();
    t.mock.timers.tick(WSKernel.PROBE_TIMEOUT_MS);
    await flushMicrotasks();
    assert.equal(probes.length, 2);
    assert.equal(probes[0].dispose.mock.callCount(), 1);
    assert.notEqual(probes[0].message.header.msg_id, probes[1].message.header.msg_id);

    probes[0].reply();
    await flushMicrotasks();
    assert.equal(transport.lifecycle, "restarting");
    probes[1].reply();
    assert.equal(await restarted, true);
  });

  it("requires a new proof after the provisional WebSocket reconnects", async () => {
    const restarted = transport.restart();
    await flushMicrotasks();
    const replacement = transport.session.kernel;
    replacement.setConnectionStatus("connecting");
    replacement.setConnectionStatus("connected");
    probes[0].reply();
    await flushMicrotasks();

    assert.equal(transport.lifecycle, "restarting");
    assert.equal(probes.length, 2);
    assert.equal(probes[0].dispose.mock.callCount(), 1);
    probes[1].reply();
    assert.equal(await restarted, true);
  });

  it("requires a new proof if a state observer reconnects during ready publication", async () => {
    const subscription = transport.onDidChangeExecutionState((state) => {
      if (state !== "idle") return;
      subscription.dispose();
      transport.session.kernel.setConnectionStatus("connecting");
      transport.session.kernel.setConnectionStatus("connected");
    });
    const restarted = transport.restart();
    await flushMicrotasks();
    probes[0].reply();
    await flushMicrotasks();

    assert.equal(transport.lifecycle, "restarting");
    assert.equal(probes.length, 2);
    probes[1].reply();
    assert.equal(await restarted, true);
  });

  it("replaces one mute connected client without restarting the remote process again", async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });

    const reset = t.mock.fn();
    transport.onDidResetComms(reset);
    const restarted = transport.restart();
    await flushMicrotasks();
    const first = transport.session;
    for (let turn = 0; turn < WSKernel.MAX_PROBES_BEFORE_REATTACH; turn++) {
      t.mock.timers.tick(WSKernel.PROBE_TIMEOUT_MS);
      await flushMicrotasks();
    }
    assert.equal(first.dispose.mock.callCount(), 1);
    assert.notEqual(transport.session.kernel.clientId, first.kernel.clientId);
    assert.equal(gateway.getSession.mock.callCount(), 2);
    assert.equal(gateway.restart.mock.callCount(), 1);
    assert.equal(reset.mock.callCount(), 1);

    probes[0].reply();
    for (let turn = 0; turn < WSKernel.MAX_PROBES_BEFORE_REATTACH; turn++) {
      t.mock.timers.tick(WSKernel.PROBE_TIMEOUT_MS);
      await flushMicrotasks();
    }
    assert.equal(gateway.manager.connectTo.mock.callCount(), 2);
    assert.equal(transport.lifecycle, "restarting");
    probes.at(-1).reply();
    assert.equal(await restarted, true);
  });

  it("does not rotate a client that is still opening its WebSocket", async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });

    gateway.manager.connectTo.mock.mockImplementation(() => {
      const session = gateway.connect();
      session.kernel.connectionStatus = "connecting";
      return session;
    });

    const restarted = transport.restart();
    await flushMicrotasks();
    t.mock.timers.tick(WSKernel.PROBE_TIMEOUT_MS * (WSKernel.MAX_PROBES_BEFORE_REATTACH + 1));
    await flushMicrotasks();
    assert.equal(gateway.manager.connectTo.mock.callCount(), 1);
    assert.deepEqual(probes, []);

    transport.session.kernel.setConnectionStatus("connected");
    await flushMicrotasks();
    probes.at(-1).reply();
    assert.equal(await restarted, true);
  });

  it("closes the readiness future on disconnect and ignores its late completion", async (t) => {
    const reset = t.mock.fn();
    transport.onDidResetComms(reset);
    const restarted = transport.restart();
    await flushMicrotasks();
    transport.session.kernel.setConnectionStatus("disconnected");

    assert.equal(await restarted, false);
    assert.equal(probes[0].dispose.mock.callCount(), 1);
    probes[0].reply();
    await flushMicrotasks();
    assert.equal(transport.lifecycle, "dead");
    assert.equal(reset.mock.callCount(), 1);
  });

  it("aborts a hung REST restart at the deadline and releases the attachment", async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });

    t.mock.method(lumine.notifications, "addError", () => {});
    const pending = Promise.withResolvers();
    gateway.restart.mock.mockImplementation(
      (
        (value) => () =>
          value
      )(pending.promise),
    );
    const lost = t.mock.fn();
    transport.onDidLoseKernel(lost);
    const restarted = transport.restart();
    await flushMicrotasks();
    const request = gateway.restart.mock.calls.at(0).arguments[0];
    assert.equal(new URL(request.url).pathname, "/api/kernels/remote-kernel/restart");
    assert.equal(request.signal.aborted, false);
    t.mock.timers.tick(WSKernel.RESTART_TIMEOUT_MS);
    assert.equal(await restarted, false);
    assert.equal(request.signal.aborted, true);
    assert.equal(transport.lifecycle, "dead");
    assert.deepEqual(
      lost.mock.calls.map((call) => call.arguments),
      [
        [
          "The kernel did not become ready after restarting.",
          {
            detach: true,
          },
        ],
      ],
    );
    assert.equal(session.dispose.mock.callCount(), 1);
    assert.equal(gateway.manager.dispose.mock.callCount(), 1);
    assert.equal(await transport.restart(), false);
    assert.equal(gateway.restart.mock.callCount(), 1);
    assert.equal(lumine.notifications.addError.mock.callCount(), 1);

    pending.resolve({ status: 200, json: async () => gateway.model.kernel });
    await flushMicrotasks();
    assert.equal(gateway.manager.connectTo.mock.callCount(), 0);
    assert.equal(transport.lifecycle, "dead");
  });

  it("allows a new restart after the new client's handshake times out", async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });

    t.mock.method(lumine.notifications, "addError", () => {});
    const restarted = transport.restart();
    await flushMicrotasks();
    const replacement = transport.session;
    t.mock.timers.tick(WSKernel.RESTART_TIMEOUT_MS);
    assert.equal(await restarted, false);
    assert.equal(transport.lifecycle, "unresponsive");
    assert.equal(transport.canRestart, true);
    assert.equal(probes[0].dispose.mock.callCount(), 1);
    assert.equal(replacement.dispose.mock.callCount(), 0);

    const retry = transport.restart();
    await flushMicrotasks();
    assert.equal(gateway.restart.mock.callCount(), 2);
    assert.equal(gateway.sessions.length, 3);
    probes[1].reply();
    assert.equal(await retry, true);
  });

  it("does not bind a different kernel if the remote session is reassigned during restart", async (t) => {
    const lost = t.mock.fn();
    transport.onDidLoseKernel(lost);
    gateway.getSession.mock.mockImplementation(() =>
      response({ ...gateway.model, kernel: { ...gateway.model.kernel, id: "other-kernel" } }),
    );
    assert.equal(await transport.restart(), false);
    assert.deepEqual(
      lost.mock.calls.map((call) => call.arguments),
      [["The session's kernel changed", { detach: true }]],
    );
    assert.equal(gateway.manager.connectTo.mock.callCount(), 0);
    assert.equal(session.dispose.mock.callCount(), 1);
  });

  it("detaches if the server replaces the fresh client during readiness", async (t) => {
    const lost = t.mock.fn();
    transport.onDidLoseKernel(lost);
    const restarted = transport.restart();
    await flushMicrotasks();
    const replacement = transport.session;
    replacement.kernel = {};
    replacement.kernelChanged.emit(replacement, {});
    assert.equal(await restarted, false);
    assert.deepEqual(
      lost.mock.calls.map((call) => call.arguments),
      [["The session's kernel changed", { detach: true }]],
    );
    assert.equal(probes[0].dispose.mock.callCount(), 1);
    assert.equal(replacement.dispose.mock.callCount(), 1);
  });

  it("can shut down the remote session while the REST restart is pending", async () => {
    gateway.restart.mock.mockImplementation(
      (
        (value) => () =>
          value
      )(new Promise(() => {})),
    );
    const restarted = transport.restart();
    await flushMicrotasks();
    await transport.shutdown();
    assert.equal(await restarted, false);
    assert.equal(gateway.restart.mock.calls.at(0).arguments[0].signal.aborted, true);
    assert.equal(gateway.shutdown.mock.callCount(), 1);
    assert.equal(
      new URL(gateway.shutdown.mock.calls.at(0).arguments[0].url).pathname,
      "/api/sessions/remote-session",
    );
  });

  it("does not start a gateway operation after a status listener destroys the session", async () => {
    transport.onDidChangeExecutionState((state) => {
      if (state === "restarting") transport.destroy();
    });
    assert.equal(await transport.restart(), false);
    assert.equal(gateway.restart.mock.callCount(), 0);
    assert.equal(session.dispose.mock.callCount(), 1);
  });

  it("cancels pending readiness when the session is destroyed", async () => {
    const restarted = transport.restart();
    await flushMicrotasks();
    const replacement = transport.session;
    transport.destroy();
    assert.equal(await restarted, false);
    assert.equal(probes[0].dispose.mock.callCount(), 1);
    assert.equal(replacement.dispose.mock.callCount(), 1);
    probes[0].reply();
    await flushMicrotasks();
    assert.equal(transport.lifecycle, "dead");
  });
});
