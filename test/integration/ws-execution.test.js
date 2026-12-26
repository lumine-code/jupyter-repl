const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const WSKernel = require("../../lib/ws-kernel");

function setup(t) {
  let resolve;
  let reject;
  const future = {
    msg: { header: { msg_id: "remote_execution" } },
    done: new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    }),
  };
  const connection = {
    requestExecute: t.mock.fn(() => future),
  };
  const kernel = new WSKernel("gateway", { display_name: "Python" }, null, {
    kernel: connection,
  });
  const seen = [];
  const callback = (message, channel) =>
    seen.push({
      type: message.header.msg_type,
      content: message.content,
      channel,
      parent: message.parent_header,
    });
  return { kernel, connection, future, resolve, reject, seen, callback };
}

const reply = { header: { msg_type: "execute_reply" }, content: { status: "ok" } };
const idle = { header: { msg_type: "status" }, content: { execution_state: "idle" } };

describe("remote execution lifetime", () => {
  it("settles a future cancelled by restart using its original request id", async (t) => {
    const { kernel, reject, seen, callback } = setup(t);
    kernel.execute("side_effect()", callback);
    reject(new Error("Cancelled future before replies were done"));
    await Promise.resolve();
    assert.deepEqual(
      seen.map((message) => message.type),
      ["error", "execute_reply", "status"],
    );
    assert.equal(seen[0].content.ename, "ExecutionOutcomeUnknown");
    assert.equal(
      seen.every((message) => message.parent.msg_id === "remote_execution"),
      true,
    );
  });

  it("preserves the known execution outcome when only idle is missing", async (t) => {
    const { kernel, future, reject, seen, callback } = setup(t);
    kernel.execute("1", callback);
    future.onReply(reply);
    reject(new Error("Disconnected before idle"));
    await Promise.resolve();
    assert.deepEqual(
      seen.map((message) => message.type),
      ["execute_reply", "status"],
    );
    assert.equal(seen[0].content.status, "ok");
  });

  it("does not duplicate an idle received before cancellation", async (t) => {
    const { kernel, future, reject, seen, callback } = setup(t);
    kernel.execute("1", callback);
    future.onIOPub(idle);
    reject(new Error("Disconnected before reply"));
    await Promise.resolve();
    assert.deepEqual(
      seen.map((message) => message.type),
      ["status", "error", "execute_reply"],
    );
  });

  it("retains output arriving after the reply and delivers no extra completion", async (t) => {
    const { kernel, future, resolve, seen, callback } = setup(t);
    kernel.execute("print(1)", callback);
    future.onReply(reply);
    future.onIOPub({ header: { msg_type: "stream" }, content: { text: "1\n" } });
    future.onIOPub(idle);
    resolve(reply);
    await Promise.resolve();
    assert.deepEqual(
      seen.map((message) => message.type),
      ["execute_reply", "stream", "status"],
    );
  });

  it("ignores late messages after the failed execution has settled", async (t) => {
    const { kernel, future, reject, seen, callback } = setup(t);
    kernel.execute("1", callback);
    reject(new Error("Cancelled"));
    await Promise.resolve();
    future.onReply(reply);
    future.onIOPub(idle);
    assert.equal(seen.length, 3);
  });

  it("forbids input from background watches and settles their cancelled futures", async (t) => {
    const { kernel, connection, reject, seen, callback } = setup(t);
    kernel.executeWatch("input()", callback);
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        connection.requestExecute.mock.calls,
        [
          {
            code: "input()",
            silent: false,
            store_history: false,
            allow_stdin: false,
          },
        ],
      ),
    );
    reject(new Error("Cancelled"));
    await Promise.resolve();
    assert.deepEqual(
      seen.map((message) => message.type),
      ["error", "execute_reply", "status"],
    );
  });

  it("keeps background work local and runs it one at a time after ordered requests", async (t) => {
    const { kernel, connection, callback } = setup(t);
    const futures = [];
    connection.requestExecute.mock.mockImplementation(() => {
      const future = {};
      futures.push(future);
      return future;
    });
    const codes = () =>
      connection.requestExecute.mock.calls
        .map((call) => call.arguments)
        .map(([request]) => request.code);
    const complete = async (index) => {
      futures[index].onReply(reply);
      futures[index].onIOPub(idle);
      await Promise.resolve();
    };

    kernel.executeWatch("background 1", callback, { priority: "background" });
    const cancelled = kernel.executeWatch("obsolete", callback, { priority: "background" });
    kernel.executeWatch("background 2", callback, { priority: "background" });
    kernel.executeWatch("ordered query", callback);
    kernel.execute("user cell", callback);
    assert.equal(cancelled.cancelQueued(), true);
    await Promise.resolve();
    assert.deepEqual(codes(), ["ordered query", "user cell"]);
    await complete(0);
    assert.deepEqual(codes(), ["ordered query", "user cell"]);
    await complete(1);
    assert.deepEqual(codes(), ["ordered query", "user cell", "background 1"]);
    await complete(2);
    assert.deepEqual(codes(), ["ordered query", "user cell", "background 1", "background 2"]);
  });

  it("settles unsent background work on connection retirement", async (t) => {
    const { kernel, connection, seen, callback } = setup(t);
    kernel.executeWatch("background", callback, { priority: "background" });
    kernel._loseKernel("Connection lost");
    await Promise.resolve();
    assert.equal(connection.requestExecute.mock.callCount(), 0);
    assert.deepEqual(
      seen.map((message) => message.type),
      ["error", "execute_reply", "status"],
    );
    assert.equal(seen[0].content.ename, "KernelUnresponsive");
  });

  it("settles a synchronous request failure", (t) => {
    const { kernel, connection, seen, callback } = setup(t);
    connection.requestExecute.mock.mockImplementation(() => {
      throw new Error("Connection disposed");
    });
    assert.doesNotThrow(() => kernel.execute("1", callback));
    assert.deepEqual(
      seen.map((message) => message.type),
      ["error", "execute_reply", "status"],
    );
    assert.equal(seen[0].content.ename, "SendError");
  });

  it("lets the future finish even when a result consumer throws", (t) => {
    const { kernel, future } = setup(t);
    kernel.execute("1", () => {
      throw new Error("Broken consumer");
    });
    assert.doesNotThrow(() => future.onReply(reply));
    assert.doesNotThrow(() => future.onIOPub(idle));
  });

  it("does not enqueue more work on a connection known to be lost", (t) => {
    const { kernel, connection, seen, callback } = setup(t);
    kernel._lost = true;
    kernel.execute("side_effect()", callback);
    assert.equal(connection.requestExecute.mock.callCount(), 0);
    assert.deepEqual(
      seen.map((message) => message.type),
      ["error", "execute_reply", "status"],
    );
  });
});
