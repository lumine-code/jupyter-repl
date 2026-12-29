const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
// The panels are being moved off mobx observation onto these events, and later
// into their own packages, where mobx observables cannot cross the boundary.
// These specs pin the event contract itself, independent of mobx.

const KernelTransport = require("../../lib/kernel-transport");
const OutputStore = require("../../lib/store/output");

function kernelSpec(language = "python") {
  return { language, display_name: `${language} kernel` };
}

describe("kernel transport status events", () => {
  let transport;

  beforeEach(() => {
    transport = new KernelTransport(kernelSpec(), { name: "Python", scopeName: "source.python" });
  });

  afterEach(() => {
    transport.destroy();
  });

  it("emits on execution state changes", () => {
    const calls = [];
    transport.onDidChangeStatus(() => calls.push(transport.executionState));

    transport.setExecutionState("busy");
    transport.setExecutionState("idle");

    assert.deepEqual(calls, ["busy", "idle"]);
  });

  it("emits on count and timing changes the status bar reads", () => {
    let calls = 0;
    transport.onDidChangeStatus(() => calls++);

    transport.setExecutionCount(3);
    transport.setLastExecutionTime("1.000 sec");
    transport.setExecutionStartTime(1234);

    assert.equal(calls, 3);
    assert.equal(transport.executionCount, 3);
    assert.equal(transport.lastExecutionTime, "1.000 sec");
    assert.equal(transport.executionStartTime, 1234);
  });

  it("stops emitting once destroyed and still hands back a disposable", () => {
    let calls = 0;
    transport.destroy();

    const subscription = transport.onDidChangeStatus(() => calls++);
    assert.equal(typeof subscription.dispose, "function");

    transport.setExecutionCount(9);
    assert.equal(calls, 0);

    subscription.dispose();
  });
});

describe("output store events", () => {
  let store;

  beforeEach(() => {
    store = new OutputStore();
  });

  it("emits when output arrives", () => {
    let calls = 0;
    const subscription = store.onDidUpdate(() => calls++);

    store.appendOutput({ output_type: "stream", name: "stdout", text: "hi" });

    assert.equal(calls, 1);
    assert.equal(store.outputs.length, 1);
    subscription.dispose();
  });

  it("announces a deferred clear and its replacement as one settled update", () => {
    store.appendOutput({ output_type: "stream", name: "stdout", text: "old" });
    const snapshots = [];
    const subscription = store.onDidUpdate(() =>
      snapshots.push({ texts: store.outputs.map((output) => output.text), index: store.index }),
    );

    store.appendOutput({ output_type: "clear_output", wait: true });
    assert.deepEqual(snapshots, []);
    store.appendOutput({ output_type: "stream", name: "stdout", text: "new" });

    assert.deepEqual(snapshots, [{ texts: ["new"], index: 0 }]);
    subscription.dispose();
  });

  it("does not schedule redraws for a history index that cannot move", () => {
    let calls = 0;
    const subscription = store.onDidUpdate(() => calls++);
    store.incrementIndex();
    store.decrementIndex();
    store.setIndex(0);
    assert.equal(store.index, -1);
    assert.equal(calls, 0);

    store.appendOutput({ output_type: "stream", name: "stdout", text: "only entry" });
    assert.equal(calls, 1);
    store.incrementIndex();
    store.decrementIndex();
    store.setIndex(0);
    assert.equal(calls, 1);
    subscription.dispose();
  });

  it("emits when cleared and when the history index moves", () => {
    store.appendOutput({ output_type: "stream", name: "stdout", text: "a" });
    store.startNewRun();
    store.appendOutput({ output_type: "stream", name: "stdout", text: "b" });

    let calls = 0;
    const subscription = store.onDidUpdate(() => calls++);

    store.decrementIndex();
    assert.equal(calls, 1);

    store.clear();
    assert.equal(calls, 2);
    assert.deepEqual(store.outputs, []);

    subscription.dispose();
  });

  it("stops emitting to a disposed subscriber", () => {
    let calls = 0;
    const subscription = store.onDidUpdate(() => calls++);
    subscription.dispose();

    store.appendOutput({ output_type: "stream", name: "stdout", text: "hi" });

    assert.equal(calls, 0);
  });
});
