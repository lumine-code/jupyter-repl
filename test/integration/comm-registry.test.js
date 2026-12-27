const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { CommRegistry, fromWireBuffers, toWireBuffers } = require("../../lib/transport/comm");

// A comm is the first thing this package carries that outlives the request
// which created it, so the registry owns lifetimes nothing else here has to
// think about. Three of the behaviours below are deliberate divergences from
// what JupyterLab's client does, and each one is a decision that would look
// like a bug to someone reading only the protocol spec:
//
//   - an unclaimed target is dropped, never closed (the kernel may be shared),
//   - clear() keeps the target claims (a restart replaces the process, not our
//     interest in its targets),
//   - dispatch is serialized (an open handler is async, and a message for a
//     model whose open has not resolved would otherwise be lost).

/** A registry over a driver that records what it was asked to send. */
function build() {
  const sent = [];
  const registry = new CommRegistry({
    send: (msgType, content, metadata, buffers) => {
      sent.push({ msgType, content, metadata, buffers });
      return `msg_${sent.length}`;
    },
  });
  return { registry, sent };
}

function openMessage(commId, targetName = "jupyter.widget", data = {}) {
  return {
    header: { msg_id: `open_${commId}`, msg_type: "comm_open" },
    parent_header: {},
    content: { comm_id: commId, target_name: targetName, data },
  };
}

function msgMessage(commId, data = {}) {
  return {
    header: { msg_id: `msg_${commId}`, msg_type: "comm_msg" },
    parent_header: {},
    content: { comm_id: commId, data },
  };
}

function closeMessage(commId) {
  return {
    header: { msg_id: `close_${commId}`, msg_type: "comm_close" },
    parent_header: {},
    content: { comm_id: commId, data: {} },
  };
}

/** Let the registry's dispatch chain drain. */
async function settle() {
  for (let i = 0; i < 10; i++) {
    await Promise.resolve();
  }
}

describe("CommRegistry", () => {
  describe("targets", () => {
    it("hands a claimed target its comm and the raw open message", async () => {
      const { registry } = build();
      const opened = [];
      registry.registerTarget("jupyter.widget", (comm, message) => opened.push({ comm, message }));

      registry.handleIOPubMessage(openMessage("c1"));
      await settle();

      assert.equal(opened.length, 1);
      assert.equal(opened[0].comm.comm_id, "c1");
      assert.equal(opened[0].comm.target_name, "jupyter.widget");
      assert.equal(opened[0].message.content.target_name, "jupyter.widget");
      assert.equal(registry.getComm("c1"), opened[0].comm);
    });

    it("drops an unclaimed target without closing it", async () => {
      // JupyterLab replies to an unclaimed target with a comm_close. This
      // kernel may be shared with a jupyter console or a second window, where
      // that would destroy another client's live comm.
      const { registry, sent } = build();

      registry.handleIOPubMessage(openMessage("c1", "someone.elses.target"));
      await settle();

      assert.equal(sent.length, 0);
      assert.equal(registry.getComm("c1"), undefined);
    });

    it("forgets a comm whose target handler threw", async () => {
      const { registry } = build();
      registry.registerTarget("jupyter.widget", () => {
        throw new Error("no widget class");
      });

      registry.handleIOPubMessage(openMessage("c1"));
      await settle();

      assert.equal(registry.getComm("c1"), undefined);
    });

    it("disposes a target claim", async () => {
      const { registry } = build();
      const opened = [];
      const claim = registry.registerTarget("jupyter.widget", (comm) => opened.push(comm));

      claim.dispose();
      registry.handleIOPubMessage(openMessage("c1"));
      await settle();

      assert.equal(opened.length, 0);
    });
  });

  describe("dispatch", () => {
    it("routes a comm_msg to its own comm", async () => {
      const { registry } = build();
      const received = [];
      registry.registerTarget("jupyter.widget", (comm) => {
        comm.on_msg((message) => received.push(message.content.data));
      });

      registry.handleIOPubMessage(openMessage("c1"));
      registry.handleIOPubMessage(msgMessage("c1", { value: 7 }));
      await settle();

      assert.deepEqual(received, [{ value: 7 }]);
    });

    it("delivers a comm_msg that arrives while its open is still pending", async () => {
      // The open handler is async — the real one awaits the widget class — and
      // the kernel sends the first state update immediately after the open.
      const { registry } = build();
      const received = [];
      let releaseOpen;
      const openHasStarted = new Promise((resolve) => {
        registry.registerTarget("jupyter.widget", async (comm) => {
          resolve();
          await new Promise((r) => {
            releaseOpen = r;
          });
          comm.on_msg((message) => received.push(message.content.data));
        });
      });

      registry.handleIOPubMessage(openMessage("c1"));
      await openHasStarted;
      registry.handleIOPubMessage(msgMessage("c1", { value: 7 }));
      await settle();

      // Still inside the open handler: the message must not have been dropped.
      assert.deepEqual(received, []);

      releaseOpen();
      await settle();

      assert.deepEqual(received, [{ value: 7 }]);
    });

    it("drops a message for a comm it does not know", async () => {
      const { registry } = build();

      registry.handleIOPubMessage(msgMessage("never-opened", { value: 1 }));
      await settle();

      assert.equal(registry.getComm("never-opened"), undefined);
    });

    it("drops a comm message with no comm_id", async () => {
      const { registry } = build();
      const message = msgMessage("c1");
      delete message.content.comm_id;

      registry.handleIOPubMessage(message);
      await settle();

      // Reaching here without throwing is the assertion.
      assert.equal(registry.getComm("c1"), undefined);
    });

    it("runs the close handler and forgets the comm", async () => {
      const { registry } = build();
      const closed = [];
      registry.registerTarget("jupyter.widget", (comm) => {
        comm.on_close(() => closed.push(comm.comm_id));
      });

      registry.handleIOPubMessage(openMessage("c1"));
      registry.handleIOPubMessage(closeMessage("c1"));
      await settle();

      assert.deepEqual(closed, ["c1"]);
      assert.equal(registry.getComm("c1"), undefined);
    });

    it("keeps dispatching after a handler rejects", async () => {
      const { registry } = build();
      const received = [];
      registry.registerTarget("jupyter.widget", (comm) => {
        comm.on_msg((message) => {
          if (message.content.data.boom) {
            throw new Error("handler failed");
          }
          received.push(message.content.data);
        });
      });

      registry.handleIOPubMessage(openMessage("c1"));
      registry.handleIOPubMessage(msgMessage("c1", { boom: true }));
      registry.handleIOPubMessage(msgMessage("c1", { value: 2 }));
      await settle();

      assert.deepEqual(received, [{ value: 2 }]);
    });
  });

  describe("sending", () => {
    it("opens a comm this side initiates only when asked", () => {
      const { registry, sent } = build();
      const comm = registry.createComm("jupyter.widget", "c1");

      assert.equal(sent.length, 0);

      comm.open({ state: {} });

      assert.equal(sent.length, 1);
      assert.equal(sent[0].msgType, "comm_open");
      assert.deepEqual(sent[0].content, {
        comm_id: "c1",
        target_name: "jupyter.widget",
        data: { state: {} },
      });
    });

    it("returns the message id synchronously", () => {
      const { registry } = build();
      const comm = registry.createComm("jupyter.widget", "c1");

      // IClassicComm's contract: ipywidgets uses the returned id to correlate
      // its own echoes, so this cannot become a promise.
      assert.equal(typeof comm.send({ value: 1 }), "string");
    });

    it("closes once and unregisters", () => {
      const { registry, sent } = build();
      const comm = registry.createComm("jupyter.widget", "c1");

      comm.close();
      comm.close();

      assert.equal(sent.filter((s) => s.msgType === "comm_close").length, 1);
      assert.equal(registry.getComm("c1"), undefined);
    });

    it("ignores a send on a closed comm", () => {
      const { registry, sent } = build();
      const comm = registry.createComm("jupyter.widget", "c1");

      comm.close();
      sent.length = 0;
      comm.send({ value: 1 });

      assert.equal(sent.length, 0);
    });
  });

  describe("reset", () => {
    it("discards old queued opens while keeping targets ready for the new process", async () => {
      const { registry } = build();
      const opened = [];
      registry.registerTarget("jupyter.widget", (comm) => opened.push(comm.comm_id));

      registry.handleIOPubMessage(openMessage("old"));
      registry.clear("Kernel restarted");
      registry.handleIOPubMessage(openMessage("new"));
      await settle();

      assert.deepEqual(opened, ["new"]);
      assert.equal(registry.getComm("old"), undefined);
      assert.notEqual(registry.getComm("new"), undefined);
    });

    it("closes a late async open without delaying or removing its replacement", async () => {
      const { registry } = build();
      const closed = [];
      let releaseOpen;
      let oldComm;
      const opening = new Promise((resolve) => {
        registry.registerTarget("jupyter.widget", async (comm, message) => {
          if (!message.content.data.old) return;
          oldComm = comm;
          resolve();
          await new Promise((release) => {
            releaseOpen = release;
          });
          comm.on_close((event) => closed.push(event.reason));
        });
      });

      registry.handleIOPubMessage(openMessage("same-id", "jupyter.widget", { old: true }));
      await opening;
      registry.clear("Kernel restarted");
      registry.handleIOPubMessage(openMessage("same-id"));
      await settle();
      const replacement = registry.getComm("same-id");
      assert.notEqual(replacement, undefined);
      assert.notEqual(replacement, oldComm);
      assert.equal(oldComm._closed, true);

      releaseOpen();
      await settle();
      assert.deepEqual(closed, ["Kernel restarted"]);
      assert.equal(registry.getComm("same-id"), replacement);
    });

    it("keeps a replacement when an old async open rejects after reset", async () => {
      const { registry } = build();
      let rejectOpen;
      const opening = new Promise((resolve) => {
        registry.registerTarget("jupyter.widget", async (_comm, message) => {
          if (!message.content.data.old) return;
          resolve();
          await new Promise((_resolve, reject) => {
            rejectOpen = reject;
          });
        });
      });

      registry.handleIOPubMessage(openMessage("same-id", "jupyter.widget", { old: true }));
      await opening;
      registry.clear("Kernel restarted");
      registry.handleIOPubMessage(openMessage("same-id"));
      await settle();
      const replacement = registry.getComm("same-id");

      rejectOpen(new Error("The old widget failed to load"));
      await settle();
      assert.notEqual(replacement, undefined);
      assert.equal(registry.getComm("same-id"), replacement);
    });

    it("notifies an already-installed close handler once when its async open finishes", async () => {
      const { registry } = build();
      const closed = [];
      let releaseOpen;
      const opening = new Promise((resolve) => {
        registry.registerTarget("jupyter.widget", async (comm) => {
          comm.on_close((event) => closed.push(event.reason));
          resolve();
          await new Promise((release) => {
            releaseOpen = release;
          });
        });
      });

      registry.handleIOPubMessage(openMessage("old"));
      await opening;
      registry.clear("Kernel restarted");
      releaseOpen();
      await settle();

      assert.deepEqual(closed, ["Kernel restarted"]);
    });

    it("drops comms and keeps target claims", async () => {
      // A restart replaces the process, not our interest in its targets: the
      // new process must find jupyter.widget already claimed.
      const { registry } = build();
      const opened = [];
      const closed = [];
      registry.registerTarget("jupyter.widget", (comm) => {
        opened.push(comm.comm_id);
        comm.on_close(() => closed.push(comm.comm_id));
      });

      registry.handleIOPubMessage(openMessage("c1"));
      await settle();

      registry.clear("Kernel restarted");

      assert.deepEqual(closed, ["c1"]);
      assert.equal(registry.getComm("c1"), undefined);

      registry.handleIOPubMessage(openMessage("c2"));
      await settle();

      assert.deepEqual(opened, ["c1", "c2"]);
    });

    it("sends nothing when it drops comms", () => {
      // There is no process left to close against, and on a shared kernel the
      // comm may not even be ours.
      const { registry, sent } = build();
      registry.registerTarget("jupyter.widget", () => {});
      registry.createComm("jupyter.widget", "c1");
      sent.length = 0;

      registry.clear("Kernel restarted");

      assert.equal(sent.length, 0);
    });

    it("drops targets too on dispose", async () => {
      const { registry } = build();
      const opened = [];
      registry.registerTarget("jupyter.widget", (comm) => opened.push(comm.comm_id));

      registry.dispose();
      registry.handleIOPubMessage(openMessage("c1"));
      await settle();

      assert.deepEqual(opened, []);
    });
  });

  describe("buffers", () => {
    it("round-trips a view that is a window onto a larger allocation", () => {
      // A Node Buffer is a window onto a shared pool — `Buffer.from([…])` alone
      // already lands at a non-zero offset — so a naive `new DataView(buf.buffer)`
      // would hand out unrelated memory rather than this message's payload.
      const pool = Buffer.from([9, 9, 9, 1, 2, 3, 4]);
      const frame = pool.subarray(3);
      assert.ok(frame.byteOffset > 0);
      assert.ok(frame.buffer.byteLength > frame.byteLength);

      const [view] = fromWireBuffers([frame]);

      assert.equal(view instanceof DataView, true);
      assert.equal(view.byteLength, 4);
      assert.deepEqual(
        [0, 1, 2, 3].map((i) => view.getUint8(i)),
        [1, 2, 3, 4],
      );
    });

    it("hands over a view that owns its whole buffer without copying it", () => {
      // Node pools small allocations, which is what makes the copy above
      // mandatory. A view spanning its entire ArrayBuffer is not a window onto
      // anyone else's memory, and it is exactly the large payload — an image
      // frame, a canvas update — where copying every message would show.
      const owned = new Uint8Array([1, 2, 3, 4]);
      assert.equal(owned.byteOffset, 0);
      assert.equal(owned.byteLength, owned.buffer.byteLength);

      const [view] = fromWireBuffers([owned]);

      assert.equal(view instanceof DataView, true);
      assert.equal(view.buffer, owned.buffer);
      assert.deepEqual(
        [0, 1, 2, 3].map((i) => view.getUint8(i)),
        [1, 2, 3, 4],
      );
    });

    it("converts an ArrayBuffer for the wire", () => {
      // zeromq refuses a bare ArrayBuffer, which is what ipywidgets produces.
      const source = Uint8Array.from([1, 2, 3]);

      const [out] = toWireBuffers([source.buffer]);

      assert.equal(Buffer.isBuffer(out), true);
      assert.deepEqual([...out], [1, 2, 3]);
    });

    it("keeps a view's own window when converting for the wire", () => {
      const pool = Uint8Array.from([9, 9, 1, 2, 3]);
      const view = new DataView(pool.buffer, 2, 3);

      const [out] = toWireBuffers([view]);

      assert.deepEqual([...out], [1, 2, 3]);
    });

    it("leaves an empty buffer list alone in both directions", () => {
      assert.deepEqual(fromWireBuffers([]), []);
      assert.deepEqual(toWireBuffers([]), []);
      assert.deepEqual(fromWireBuffers(undefined), []);
      assert.deepEqual(toWireBuffers(undefined), []);
    });
  });
});
