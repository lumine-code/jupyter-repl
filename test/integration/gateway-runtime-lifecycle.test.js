const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
describe("gateway native runtime ownership", () => {
  let runtime, picker;
  const deferred = () => {
    let resolve;
    const promise = new Promise((complete) => {
      resolve = complete;
    });
    return { promise, resolve };
  };
  beforeEach(async (t) => {
    await lumine.packages.activatePackage("jupyter-repl");
    runtime = require("../../lib/gateway-runtime");
    const Picker = require("../../lib/ws-kernel-picker");
    picker = new Picker(() => {});
    t.mock.method(picker, "loadSessions", async () => {});
  });
  afterEach(async () => {
    picker.destroy();
    await lumine.packages.deactivatePackage("jupyter-repl");
  });
  function begin() {
    const flow = picker._beginFlow(null, null);
    flow.gatewayOptions = { baseUrl: "https://controlled-gateway.invalid/", token: "controlled" };
    return flow;
  }
  it("shares concurrent imports and preserves SDK CommonJS identity", async () => {
    const first = runtime.load();
    assert.equal(runtime.load(), first);
    const gateway = await first;
    assert.equal(gateway.KernelManager, require("@jupyterlab/services").KernelManager);
    assert.equal(gateway.WebSocket, require("ws"));
    assert.equal((await runtime.loadCookieTransport()).Request, require("node-fetch").Request);
  });
  it("does not configure or contact a gateway abandoned during import", async (t) => {
    const pending = deferred();
    const gateway = await runtime.load();
    t.mock.method(
      runtime,
      "load",
      (
        (value) => () =>
          value
      )(pending.promise),
    );
    const flow = begin();
    const request = picker.finishAuth(flow);
    picker.destroy();
    pending.resolve(gateway);
    await request;
    assert.equal(flow.gatewayOptions.wsFactory, undefined);
    assert.equal(picker.loadSessions.mock.callCount(), 0);
  });
  it("lets the current flow win when an old import finishes late", async (t) => {
    const gateway = await runtime.load();
    const pending = deferred();
    t.mock.method(
      runtime,
      "load",
      (
        (value) => () =>
          value
      )(pending.promise),
    );
    const original = begin();
    const earlier = picker.finishAuth(original);
    const current = begin();
    const later = picker.finishAuth(current);
    pending.resolve(gateway);
    await Promise.all([earlier, later]);
    assert.equal(picker.loadSessions.mock.callCount(), 1);
    assert.ok(
      picker.loadSessions.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [current])),
    );
    assert.equal(original.gatewayOptions.wsFactory, undefined);
  });
  it("keeps the flow available for retry when a runtime import fails", async (t) => {
    const gateway = await runtime.load();
    t.mock.method(
      runtime,
      "load",
      (
        (values) => () =>
          values.shift()
      )([Promise.reject(new Error("Cannot import gateway runtime")), Promise.resolve(gateway)]),
    );
    const notification = t.mock.method(lumine.notifications, "addError", () => {});
    const flow = begin();
    await picker.finishAuth(flow);
    assert.equal(picker.loadSessions.mock.callCount(), 0);
    assert.ok(notification.mock.callCount() > 0);
    assert.equal(picker._isCurrentFlow(flow), true);
    await picker.finishAuth(flow);
    assert.ok(
      picker.loadSessions.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [flow])),
    );
  });
});
