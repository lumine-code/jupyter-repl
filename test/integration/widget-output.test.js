const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const etch = require("@lumine-code/etch");
const { LumineWidgetManager } = require("../../lib/widgets/widget-manager");
const { OutputList, OUTPUT_MODULE } = require("../../lib/widgets/widget-output");
const registry = require("../../lib/widgets/widget-registry");

// The Output widget is what interact(), interactive_output() and tqdm.notebook
// are built on, so without it the most common way anyone uses ipywidgets renders
// nothing. It is implemented in this package rather than taken from
// @jupyter-widgets/output, whose view draws through JupyterLab's rendermime
// registry — a renderer this package already owns.
//
// Its second half is the part with teeth: while Python is inside `with out:`,
// the widget claims the running request's id and everything that request prints
// belongs to the widget instead of the cell. Only the outputs move — the status
// and the reply still reach the cell, which is what lets it finish.

/** A transport that records the output routes taken out on it. */
function fakeTransport() {
  return {
    supportsComms: true,
    routes: new Map(),
    onDidResetComms() {
      return { dispose: () => {} };
    },
    createComm(targetName, commId) {
      return {
        comm_id: commId,
        target_name: targetName,
        open: () => "open",
        send: () => "send",
        close: () => "close",
        on_msg() {},
        on_close() {},
      };
    },
    getComm() {
      return undefined;
    },
    async requestCommInfo() {
      return {};
    },
    registerOutputRoute(msgId, handler) {
      this.routes.set(msgId, handler);
      return { dispose: () => this.routes.delete(msgId) };
    },
  };
}

function streamMessage(text, name = "stdout") {
  return {
    header: { msg_id: "s1", msg_type: "stream" },
    parent_header: { msg_id: "execute_1" },
    content: { name, text },
  };
}

let hostCounter = 0;

describe("the Output widget", () => {
  let transport;
  let manager;
  let model;

  beforeEach(async () => {
    transport = fakeTransport();
    manager = new LumineWidgetManager({
      hostId: `output-spec-${++hostCounter}`,
      transport,
    });
    model = await manager.new_model(
      {
        model_id: "out1",
        model_name: "OutputModel",
        model_module: OUTPUT_MODULE,
        model_module_version: "1.0.0",
      },
      {},
    );
  });

  afterEach(() => {
    manager?.disconnect();
    registry.releaseHost(manager?.hostId);
    manager = null;
    model = null;
  });

  it("resolves from the manager's module table", () => {
    assert.notEqual(model, undefined);
    assert.equal(model.get("_view_name"), "OutputView");
  });

  describe("claiming a request", () => {
    it("takes an output route when Python enters the block", () => {
      model.set("msg_id", "execute_1");

      assert.equal(transport.routes.has("execute_1"), true);
    });

    it("gives it back when Python leaves the block", () => {
      model.set("msg_id", "execute_1");
      model.set("msg_id", "");

      assert.equal(transport.routes.has("execute_1"), false);
    });

    it("moves the route when the id changes", () => {
      model.set("msg_id", "execute_1");
      model.set("msg_id", "execute_2");

      assert.equal(transport.routes.has("execute_1"), false);
      assert.equal(transport.routes.has("execute_2"), true);
    });

    it("gives it back when the widget closes", () => {
      model.set("msg_id", "execute_1");

      model.close();

      assert.equal(transport.routes.has("execute_1"), false);
    });
  });

  describe("capturing", () => {
    beforeEach(() => {
      model.set("msg_id", "execute_1");
    });

    it("appends what the request printed", () => {
      transport.routes.get("execute_1")(streamMessage("hello\n"));

      const outputs = model.get("outputs");
      assert.equal(outputs.length, 1);
      assert.equal(outputs[0].output_type, "stream");
      assert.equal(outputs[0].text, "hello\n");
    });

    it("replaces the array rather than mutating it", () => {
      // The model's previous trait must remain a snapshot for Backbone's
      // equality check.
      const before = model.get("outputs");

      transport.routes.get("execute_1")(streamMessage("hello\n"));

      assert.notEqual(model.get("outputs"), before);
    });

    it("merges consecutive stream chunks", () => {
      // A print loop is one output, not several thousand.
      const capture = transport.routes.get("execute_1");
      capture(streamMessage("one "));
      capture(streamMessage("two "));
      capture(streamMessage("three"));

      const outputs = model.get("outputs");
      assert.equal(outputs.length, 1);
      assert.equal(outputs[0].text, "one two three");
    });

    it("notifies the view about every merged chunk without changing previous traits", (t) => {
      const changed = t.mock.fn();
      model.on("change:outputs", changed);
      const capture = transport.routes.get("execute_1");
      capture(streamMessage("one "));
      const previous = model.get("outputs");
      capture(streamMessage("two"));

      assert.equal(changed.mock.callCount(), 2);
      assert.equal(previous[0].text, "one ");
      assert.equal(model.get("outputs")[0].text, "one two");
    });

    it("preserves a progress line's cursor across copy-on-write merges", () => {
      const capture = transport.routes.get("execute_1");
      capture(streamMessage("abcdef\rXY"));
      capture(streamMessage("Z"));

      assert.equal(model.get("outputs")[0].text, "XYZdef");
    });

    it("clears on clear_output", () => {
      const capture = transport.routes.get("execute_1");
      capture(streamMessage("hello\n"));

      capture({
        header: { msg_id: "c1", msg_type: "clear_output" },
        parent_header: { msg_id: "execute_1" },
        content: { wait: false },
      });

      assert.deepEqual(model.get("outputs"), []);
    });

    it("defers a clear_output that asked to wait", () => {
      // What interact does on every re-run: clear, then draw, with no flicker
      // in between.
      const capture = transport.routes.get("execute_1");
      capture(streamMessage("old\n"));

      capture({
        header: { msg_id: "c1", msg_type: "clear_output" },
        parent_header: { msg_id: "execute_1" },
        content: { wait: true },
      });
      assert.equal(model.get("outputs").length, 1);

      capture(streamMessage("new\n"));

      const outputs = model.get("outputs");
      assert.equal(outputs.length, 1);
      assert.equal(outputs[0].text, "new\n");
    });

    it("ignores a message that is not output", () => {
      transport.routes.get("execute_1")({
        header: { msg_id: "st", msg_type: "status" },
        parent_header: { msg_id: "execute_1" },
        content: { execution_state: "busy" },
      });

      assert.deepEqual(model.get("outputs"), []);
    });
  });

  describe("the view", () => {
    it("draws the outputs it is given", () => {
      const list = new OutputList({
        outputs: [{ _id: 1, output_type: "stream", name: "stdout", text: "hello" }],
      });
      etch.updateSync(list);

      assert.ok(list.element.textContent.includes("hello"));
      list.destroy();
    });

    it("redraws when they change", async () => {
      const list = new OutputList({ outputs: [] });
      etch.updateSync(list);

      await list.update({
        outputs: [{ _id: 1, output_type: "stream", name: "stdout", text: "later" }],
      });
      etch.updateSync(list);

      assert.ok(list.element.textContent.includes("later"));
      list.destroy();
    });

    it("mounts into a real widget view", async () => {
      const view = await manager.create_view(model);
      model.set("outputs", [{ _id: 1, output_type: "stream", name: "stdout", text: "captured" }]);
      etch.updateSync(view.list);

      assert.ok(view.el.textContent.includes("captured"));
      view.remove();
    });

    it("redraws a real widget view when an existing stream grows", async () => {
      model.set("msg_id", "execute_1");
      const view = await manager.create_view(model);
      const capture = transport.routes.get("execute_1");
      capture(streamMessage("first "));
      etch.updateSync(view.list);
      capture(streamMessage("second"));
      etch.updateSync(view.list);

      assert.ok(view.el.textContent.includes("first second"));
      view.remove();
    });
  });
});
