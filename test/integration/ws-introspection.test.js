const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const WSKernel = require("../../lib/ws-kernel");

// JupyterLab rejects an outstanding request rather than answering it whenever
// the session is disposed, the kernel restarts, or the gateway errors — it
// disposes every future with "Canceled future for ... before replies were
// done". Logged and swallowed, as this used to do, that rejection leaves the
// caller's promise pending for the life of the window.
//
function bareKernel(behaviour) {
  return new WSKernel("gateway", { display_name: "Python" }, null, { kernel: behaviour });
}

/** The rejection travels through .then and then .catch, so one tick is not enough. */
async function flushMicrotasks() {
  for (let i = 0; i < 5; i++) {
    await Promise.resolve();
  }
}

function rejecting(error) {
  return {
    requestComplete: () => Promise.reject(error),
    requestInspect: () => Promise.reject(error),
  };
}

describe("introspection over a websocket", () => {
  it("answers a rejected completion with an error reply on the shell channel", async () => {
    const kernel = bareKernel(rejecting(new Error("Canceled future for complete_request")));
    const seen = [];

    kernel.complete("np.a", (message, channel) => seen.push([message, channel]));
    await flushMicrotasks();

    assert.equal(seen.length, 1);
    const [message, channel] = seen[0];
    assert.equal(channel, "shell");
    assert.equal(message.content.status, "error");
    assert.equal(message.content.evalue, "Canceled future for complete_request");
  });

  it("answers a rejected inspection the same way", async () => {
    const kernel = bareKernel(rejecting(new Error("gateway exploded")));
    const seen = [];

    kernel.inspect("np.array", 8, (message, channel) => seen.push([message, channel]));
    await flushMicrotasks();

    assert.equal(seen.length, 1);
    assert.equal(seen[0][0].header.msg_type, "inspect_reply");
  });

  it("carries the envelope the middleware requires", async () => {
    // protectFromInvalidMessages drops anything missing any of these, and a
    // dropped settle is the hang it was meant to prevent.
    const kernel = bareKernel(rejecting(new Error("nope")));
    let message = null;

    kernel.complete("np.a", (received) => {
      message = received;
    });
    await flushMicrotasks();

    assert.equal(message.header.msg_type, "complete_reply");
    assert.ok(message.parent_header.msg_id);
    assert.equal(message.parent_header.msg_type, "complete_request");
    assert.ok(message.content);
  });

  it("does not settle twice when the kernel answers normally", async () => {
    const reply = { header: { msg_type: "complete_reply" }, content: { matches: [] } };
    const kernel = bareKernel({ requestComplete: () => Promise.resolve(reply) });
    const seen = [];

    kernel.complete("np.a", (message) => seen.push(message));
    await flushMicrotasks();

    assert.deepEqual(seen, [reply]);
  });

  it("answers in the documented shape when the session's kernel is gone", async () => {
    // A server-culled session nulls session.kernel; the bare access used to
    // throw a raw TypeError instead of settling the request.
    const kernel = bareKernel(null);
    const seen = [];

    assert.doesNotThrow(() =>
      kernel.complete("np.a", (message, channel) => seen.push([message, channel])),
    );
    await flushMicrotasks();

    assert.equal(seen.length, 1);
    assert.equal(seen[0][1], "shell");
    assert.equal(seen[0][0].content.status, "error");
  });

  it("settles an execution against a culled session instead of throwing", async () => {
    // The bare dereference used to throw inside createResultAsync's Promise
    // executor: an unhandled rejection, and a bubble spinning forever.
    const kernel = bareKernel(null);
    const seen = [];

    assert.doesNotThrow(() =>
      kernel.execute("1 + 1", (message, channel) => seen.push([message.header.msg_type, channel])),
    );

    assert.deepEqual(seen, [
      ["error", "iopub"],
      ["execute_reply", "shell"],
      ["status", "iopub"],
    ]);
  });

  it("keeps observing an active request until it replies or the connection retires", async () => {
    const kernel = bareKernel({ requestComplete: () => new Promise(() => {}) });
    const seen = [];

    kernel.complete("np.a", (message) => seen.push(message));
    await flushMicrotasks();

    assert.deepEqual(seen, []);
  });

  it("settles a request that throws synchronously", () => {
    const kernel = bareKernel({
      requestComplete() {
        throw new Error("Disposed connection");
      },
    });
    const seen = [];
    assert.doesNotThrow(() => kernel.complete("x", (message) => seen.push(message)));
    assert.equal(seen.length, 1);
    assert.equal(seen[0].content.evalue, "Disposed connection");
  });

  it("isolates a failing consumer without fabricating another reply", async () => {
    const kernel = bareKernel({
      requestComplete: () => Promise.resolve({ content: { matches: [] } }),
    });
    let deliveries = 0;
    kernel.complete("x", () => {
      deliveries++;
      throw new Error("Broken consumer");
    });
    await flushMicrotasks();
    assert.equal(deliveries, 1);
  });
});
