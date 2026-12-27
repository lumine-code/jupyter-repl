const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { SOCKET_OPTIONS, Socket, configureSocket } = require("../../lib/transport/jmp");

// zeromq's Observer binds `inproc://zmq.monitor.<its own heap address>`, and a
// socket lingering from a shut-down kernel keeps its monitor name registered
// while the allocator reuses the freed address for the next kernel's observer.
// Constructing the observer then throws "Address already in use" — which used
// to escape connect() and fail the whole kernel launch. Monitoring is
// telemetry; it must degrade, never veto.

// Built around the prototype rather than the constructor: constructing a real
// zeromq socket inside a spec renderer dies natively (0xC0000005) — the same
// crash that kills kernel starts under the drive harness.
function bareSocket() {
  const socket = Object.create(Socket.prototype);
  socket._jmp = { scheme: "sha256", key: "spec-key", _listeners: new Map() };
  socket._socketType = "dealer";
  socket._receiveLoop = null;
  socket._events = null;
  socket._closePromise = null;
  socket._unloadClosePromise = null;
  socket._closeForUnload = false;
  socket._discardPending = false;
  socket._nativeClosed = false;
  socket._observerReleaseTimer = null;
  socket._closedResourcesPromise = null;
  socket._resolveClosedResources = null;
  socket._closed = false;
  socket._connectionState = "disconnected";
  socket._connectedAddresses = new Set();
  socket._lastError = null;
  socket._eventLoopStarted = false;
  return socket;
}

describe("jmp socket connection monitoring", () => {
  let socket;

  beforeEach(() => {
    socket = bareSocket();
  });

  function fakeZmqSocket(eventsBehaviour) {
    return {
      connect() {},
      close() {},
      get events() {
        return eventsBehaviour();
      },
    };
  }

  it("still connects when the observer cannot be constructed at all", () => {
    socket._socket = fakeZmqSocket(() => {
      throw new Error("Failed to construct 'Observer': Address already in use");
    });

    assert.doesNotThrow(() => socket.connect("inproc://spec-endpoint"));
    assert.equal(socket._eventLoopStarted, false);
    assert.equal(socket._connectedAddresses.has("inproc://spec-endpoint"), true);
  });

  it("retries once, because a second observer gets a fresh address", () => {
    let attempts = 0;
    const events = {
      close() {},
      [Symbol.asyncIterator]() {
        return { next: () => Promise.resolve({ done: true }) };
      },
    };
    socket._socket = fakeZmqSocket(() => {
      attempts++;
      if (attempts === 1) {
        throw new Error("Failed to construct 'Observer': Address already in use");
      }
      return events;
    });

    assert.doesNotThrow(() => socket.connect("inproc://spec-endpoint"));
    assert.equal(attempts, 2);
    assert.equal(socket._eventLoopStarted, true);
    assert.equal(socket._events, events);
  });

  it("does not construct an observer when monitoring is disabled", () => {
    let observerAccesses = 0;
    socket._monitorEnabled = false;
    socket._socket = fakeZmqSocket(() => {
      observerAccesses++;
      throw new Error("the observer getter must not be read");
    });

    assert.doesNotThrow(() => socket.connect("inproc://spec-endpoint"));
    assert.equal(observerAccesses, 0);
    assert.equal(socket._eventLoopStarted, false);
    assert.equal(socket._connectedAddresses.has("inproc://spec-endpoint"), true);
  });
});

describe("jmp native socket options", () => {
  it("applies the bounded send timeout that makes close safe to await", () => {
    const native = { sendTimeout: -1, receiveTimeout: -1 };

    configureSocket(native);

    assert.equal(native.sendTimeout, SOCKET_OPTIONS.sendTimeout);
    assert.ok(native.sendTimeout > 0);
    assert.equal(native.receiveTimeout, SOCKET_OPTIONS.receiveTimeout);
  });
});

describe("jmp socket teardown", () => {
  // Closing a zeromq socket while a send is in flight corrupts libzmq's
  // native state on Windows: the wepoll shim asserts, or the io thread is
  // poisoned so that no socket created afterwards ever connects — which is
  // exactly a shutdown-then-start-another-kernel sequence.
  it("defers the native close until an in-flight send settles", async () => {
    const socket = bareSocket();
    let closed = 0;
    let releaseSend;
    socket._socket = {
      connect() {},
      close() {
        closed++;
      },
      send() {
        return new Promise((resolve) => {
          releaseSend = resolve;
        });
      },
    };

    const sending = socket.send("shutdown_request");
    // The chained send reaches the native socket on a microtask.
    await Promise.resolve();
    socket.close();

    assert.equal(closed, 0);

    releaseSend();
    await sending.catch(() => {});
    await Promise.resolve();

    assert.equal(closed, 1);
  });

  it("rejects queued sends at close and still defers on the active one", async () => {
    const socket = bareSocket();
    let closed = 0;
    let releaseSend;
    const sent = [];
    socket._socket = {
      connect() {},
      close() {
        closed++;
      },
      send(payload) {
        sent.push(payload);
        return new Promise((resolve) => {
          releaseSend = resolve;
        });
      },
    };

    const first = socket.send("one");
    const second = socket.send("two");
    await Promise.resolve();
    socket.close();
    assert.equal(closed, 0);

    releaseSend();
    await first;
    // The queued send never started; it must not reach a closed socket.
    let rejection = null;
    await second.catch((error) => {
      rejection = error;
    });
    assert.equal(rejection?.message, "Socket is closed");
    assert.deepEqual(sent, ["one"]);

    await Promise.resolve();
    await Promise.resolve();
    assert.equal(closed, 1);
  });

  it("closes immediately when nothing is in flight", () => {
    const socket = bareSocket();
    let closed = 0;
    socket._socket = {
      connect() {},
      close() {
        closed++;
      },
    };

    socket.close();

    assert.equal(closed, 1);
  });

  it("closes only once", () => {
    const socket = bareSocket();
    let closed = 0;
    socket._socket = {
      connect() {},
      close() {
        closed++;
      },
    };

    socket.close();
    socket.close();

    assert.equal(closed, 1);
  });

  it("discards the native outbound queue immediately before close", () => {
    const socket = bareSocket();
    const events = [];
    let linger = 1000;
    socket._socket = {
      connect() {},
      get linger() {
        return linger;
      },
      set linger(value) {
        linger = value;
        events.push(`linger:${value}`);
      },
      close() {
        events.push("close");
      },
    };

    socket.close(false, true);

    assert.equal(linger, 0);
    assert.deepEqual(events, ["linger:0", "close"]);
  });

  it("waits for an in-flight send before discarding the native queue", async () => {
    const socket = bareSocket();
    const events = [];
    let linger = 1000;
    let releaseSend;
    let resolveClosed;
    const closed = new Promise((resolve) => {
      resolveClosed = resolve;
    });
    socket._socket = {
      connect() {},
      get linger() {
        return linger;
      },
      set linger(value) {
        linger = value;
        events.push(`linger:${value}`);
      },
      close() {
        events.push("close");
        resolveClosed();
      },
      send() {
        events.push("send");
        return new Promise((resolve) => {
          releaseSend = resolve;
        });
      },
    };

    const sending = socket.send("shutdown_request");
    await Promise.resolve();
    socket.close(false, true);

    assert.equal(linger, 1000);
    assert.deepEqual(events, ["send"]);

    releaseSend();
    await sending;
    await closed;

    assert.equal(linger, 0);
    assert.deepEqual(events, ["send", "linger:0", "close"]);
  });
});

describe("jmp observer lifecycle at close", () => {
  function retiringSocket(t) {
    const socket = bareSocket();
    socket._events = {
      closed: false,
      close: t.mock.fn(() => {
        socket._events.closed = true;
      }),
    };
    socket._socket = {
      closed: false,
      linger: 1000,
      close: t.mock.fn(() => {
        socket._socket.closed = true;
      }),
    };
    return socket;
  }

  it("escalates a pending normal close to synchronous unload without changing its promise", async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });

    const socket = retiringSocket(t);
    const observer = socket._events;
    const native = socket._socket;
    let releaseSend;
    native.send = () => new Promise((resolve) => (releaseSend = resolve));
    const resources = socket.closedResources;
    const sending = socket.send("pending");
    await Promise.resolve();
    const ordinary = socket.close();
    let ordinarySettled = false;
    ordinary.then(() => (ordinarySettled = true));
    assert.equal(socket.close(), ordinary);
    assert.equal(native.close.mock.callCount(), 0);

    const unloading = socket.close(true, true);
    assert.notEqual(unloading, ordinary);
    assert.equal(observer.close.mock.callCount(), 1);
    assert.equal(native.close.mock.callCount(), 1);
    assert.equal(native.linger, 0);
    assert.equal(socket._observerReleaseTimer, null);
    await unloading;
    await resources;
    assert.equal(ordinarySettled, false);
    assert.equal(socket.closedResources, resources);
    assert.equal(socket.close(), ordinary);
    assert.equal(socket.close(true), unloading);

    releaseSend();
    await sending;
    await ordinary;
    t.mock.timers.tick(Socket.OBSERVER_RELEASE_DELAY_MS + 1);
    assert.equal(observer.close.mock.callCount(), 1);
    assert.equal(native.close.mock.callCount(), 1);
    assert.equal(socket._observerReleaseTimer, null);
  });

  it("releases a deferred observer on unload after normal native close", async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });

    const socket = retiringSocket(t);
    const observer = socket._events;
    const native = socket._socket;
    const resources = socket.closedResources;
    let resourcesSettled = false;
    resources.then(() => (resourcesSettled = true));
    await socket.close();
    assert.equal(native.close.mock.callCount(), 1);
    assert.equal(observer.close.mock.callCount(), 0);
    assert.equal(resourcesSettled, false);
    assert.notEqual(socket._observerReleaseTimer, null);

    await socket.close(true);
    await resources;
    assert.equal(socket._observerReleaseTimer, null);
    t.mock.timers.tick(Socket.OBSERVER_RELEASE_DELAY_MS + 1);
    assert.equal(observer.close.mock.callCount(), 1);
    assert.equal(native.close.mock.callCount(), 1);
  });

  it("preserves pending queue discard when unload escalates without repeating the flag", async (t) => {
    const socket = retiringSocket(t);
    const native = socket._socket;
    let releaseSend;
    let linger = 1000;
    const writes = [];
    Object.defineProperty(native, "linger", {
      get: () => linger,
      set(value) {
        linger = value;
        writes.push(value);
      },
    });
    native.send = () => new Promise((resolve) => (releaseSend = resolve));
    const sending = socket.send("pending");
    await Promise.resolve();
    const ordinary = socket.close(false, true);
    assert.equal(linger, 1000);

    await socket.close(true);
    await socket.closedResources;
    assert.equal(linger, 0);
    assert.deepEqual(writes, [0]);
    releaseSend();
    await sending;
    await ordinary;
    assert.deepEqual(writes, [0]);
    assert.equal(native.close.mock.callCount(), 1);
    assert.equal(socket._observerReleaseTimer, null);
  });

  it("completes resource retirement only after the normal observer safety window", async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });

    const socket = retiringSocket(t);
    const observer = socket._events;
    const resources = socket.closedResources;
    let resourcesSettled = false;
    resources.then(() => (resourcesSettled = true));
    await socket.close();
    assert.equal(resourcesSettled, false);
    t.mock.timers.tick(Socket.OBSERVER_RELEASE_DELAY_MS - 1);
    await Promise.resolve();
    assert.equal(resourcesSettled, false);
    t.mock.timers.tick(1);
    await resources;
    assert.equal(observer.close.mock.callCount(), 1);
    assert.equal(socket._events, null);
    assert.equal(socket._observerReleaseTimer, null);
  });

  it("does not close an observer again after its native self-close", async (t) => {
    const socket = retiringSocket(t);
    const observer = socket._events;
    socket._socket.close.mock.mockImplementation(() => {
      socket._socket.closed = true;
      observer.closed = true;
    });
    const resources = socket.closedResources;
    await socket.close();
    await resources;
    assert.equal(observer.close.mock.callCount(), 0);
    assert.equal(socket._observerReleaseTimer, null);
    socket.close(true);
    assert.equal(observer.close.mock.callCount(), 0);
  });

  it("awaits native close without a monitor and schedules no observer callback", async (t) => {
    const socket = retiringSocket(t);
    socket._events = null;
    let releaseSend;
    socket._inFlightSend = new Promise((resolve) => (releaseSend = resolve));
    const resources = socket.closedResources;
    let resourcesSettled = false;
    resources.then(() => (resourcesSettled = true));
    const ordinary = socket.close();
    await Promise.resolve();
    assert.equal(resourcesSettled, false);
    releaseSend();
    await ordinary;
    await resources;
    assert.equal(socket._observerReleaseTimer ?? null, null);
    assert.equal(socket.closedResources, resources);
  });

  // The observer is self-closing: closing the monitored socket makes libzmq
  // emit MONITOR_STOPPED and the native handler closes the observer. Closing
  // it by hand on the normal path corrupts libzmq on Windows — one kernel
  // shut down that way and no later socket ever connected. Bisected to the
  // commit that introduced the manual close; pinned here.
  it("leaves the observer to self-close on a normal close", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const socket = retiringSocket(t);
    const observer = socket._events;
    const native = socket._socket;
    const closing = socket.close();
    assert.equal(native.close.mock.callCount(), 1);
    assert.equal(observer.close.mock.callCount(), 0);

    // MONITOR_STOPPED arrives after the native close but before the timer.
    await closing;
    observer.closed = true;
    t.mock.timers.tick(Socket.OBSERVER_RELEASE_DELAY_MS);
    await socket.closedResources;
    assert.equal(observer.close.mock.callCount(), 0);
    assert.equal(socket._observerReleaseTimer, null);
  });

  it("closes the observer immediately only for a window unload", async () => {
    const socket = bareSocket();
    let observerClosed = 0;
    let socketClosed = 0;
    let releaseSend;
    socket._events = {
      close() {
        observerClosed++;
      },
    };
    socket._socket = {
      connect() {},
      close() {
        socketClosed++;
      },
      send() {
        return new Promise((resolve) => {
          releaseSend = resolve;
        });
      },
    };

    // Even an in-flight send must not defer an unload close: the window is
    // going away and nothing later will run.
    const sending = socket.send("bye");
    await Promise.resolve();
    socket.close(true);

    assert.equal(observerClosed, 1);
    assert.equal(socketClosed, 1);
    releaseSend();
    await sending.catch(() => {});
  });

  it("can discard pending output during an immediate unload close", async () => {
    const socket = bareSocket();
    const events = [];
    let releaseSend;
    socket._events = {
      close() {
        events.push("observer-close");
      },
    };
    socket._socket = {
      connect() {},
      set linger(value) {
        events.push(`linger:${value}`);
      },
      close() {
        events.push("socket-close");
      },
      send() {
        return new Promise((resolve) => {
          releaseSend = resolve;
        });
      },
    };

    const sending = socket.send("bye");
    await Promise.resolve();
    socket.close(true, true);

    assert.deepEqual(events, ["observer-close", "linger:0", "socket-close"]);
    releaseSend();
    await sending.catch(() => {});
  });
});

describe("jmp socket send serialization", () => {
  // zeromq admits one send at a time — a second concurrent send() raises
  // EBUSY, synchronously, and the binding's documentation leaves queueing to
  // the caller. The socket chains sends so callers never coordinate.
  it("runs overlapping sends one at a time, in order", async () => {
    const socket = bareSocket();
    let active = 0;
    const sent = [];
    const releases = [];
    socket._socket = {
      connect() {},
      close() {},
      send(payload) {
        if (active > 0) {
          throw new Error("Socket is busy writing; only one send operation may be in progress");
        }
        active++;
        sent.push(payload);
        return new Promise((resolve) => {
          releases.push(() => {
            active--;
            resolve();
          });
        });
      },
    };

    const first = socket.send("a");
    const second = socket.send("b");
    const third = socket.send("c");

    // Enough microtask turns for the next chained send to reach the socket.
    const settle = async () => {
      for (let i = 0; i < 10; i++) await Promise.resolve();
    };

    await settle();
    assert.deepEqual(sent, ["a"]);

    releases.shift()();
    await first;
    await settle();
    assert.deepEqual(sent, ["a", "b"]);

    releases.shift()();
    await second;
    await settle();
    assert.deepEqual(sent, ["a", "b", "c"]);

    releases.shift()();
    await third;
  });

  it("skips a queued send that went stale while waiting its turn", async () => {
    // A settled request's message can still be waiting in the chain behind a
    // full socket; delivering it then would make the kernel execute work its
    // caller already saw fail.
    const socket = bareSocket();
    const sent = [];
    let releaseSend;
    socket._socket = {
      connect() {},
      close() {},
      send(payload) {
        sent.push(payload);
        return new Promise((resolve) => {
          releaseSend = resolve;
        });
      },
    };

    let stale = false;
    const first = socket.send("held");
    const second = socket.send("maybe-stale", () => stale);

    await Promise.resolve();
    stale = true;
    releaseSend();
    await first;
    await second;

    assert.deepEqual(sent, ["held"]);
  });

  it("a failed send fails its own caller and the chain carries on", async () => {
    const socket = bareSocket();
    const sent = [];
    socket._socket = {
      connect() {},
      close() {},
      send(payload) {
        if (payload === "boom") {
          return Promise.reject(new Error("send failed"));
        }
        sent.push(payload);
        return Promise.resolve();
      },
    };

    const failing = socket.send("boom");
    const following = socket.send("after");

    let rejection = null;
    await failing.catch((error) => {
      rejection = error;
    });
    await following;

    assert.equal(rejection?.message, "send failed");
    assert.deepEqual(sent, ["after"]);
  });
});

describe("jmp socket receive failures", () => {
  it("releases the receive-loop latch after reporting an error", async () => {
    const socket = bareSocket();
    const error = new Error("poller failed");
    socket._socket = {
      close() {},
      [Symbol.asyncIterator]() {
        return { next: () => Promise.reject(error) };
      },
    };
    const seen = [];
    socket.on("error", (value) => seen.push(value));

    socket.on("message", () => {});
    for (let turn = 0; turn < 5; turn++) await Promise.resolve();

    assert.deepEqual(seen, [error]);
    assert.equal(socket.lastError, error);
    assert.equal(socket._receiveLoop, null);
  });
});
