const { beforeEach, describe, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
let { LumineWidgetManager, staticManagerFor } = require("../../lib/widgets/widget-manager");
let registry = require("../../lib/widgets/widget-registry");
let Kernel = require("../../lib/kernel");
let registryModule = require("../../lib/widgets/widget-registry");

beforeEach(() => {
  ({ LumineWidgetManager, staticManagerFor } = require("../../lib/widgets/widget-manager"));
  registry = require("../../lib/widgets/widget-registry");
  Kernel = require("../../lib/kernel");
  registryModule = require("../../lib/widgets/widget-registry");
});

// The manager is the only thing that loads the widget bundle, and the only
// place that decides what a widget is allowed to be. Two of the assertions here
// are about what it refuses: a third-party widget module is not fetched from a
// CDN, because that would be arbitrary remote code chosen by whatever the
// kernel printed, running in a renderer with full Node access — and a manager
// with no kernel behind it says so rather than silently swallowing a change.

/** A transport that satisfies the comm contract and records what it was asked. */
function fakeTransport() {
  const comms = new Map();
  return {
    supportsComms: true,
    commInfo: {},
    created: [],
    resetHandlers: [],
    onDidResetComms(callback) {
      this.resetHandlers.push(callback);
      return { dispose: () => {} };
    },
    reset(reason) {
      for (const handler of [...this.resetHandlers]) handler(reason);
    },
    createComm(targetName, commId) {
      const comm = {
        comm_id: commId,
        target_name: targetName,
        sent: [],
        opened: null,
        open(data) {
          this.opened = data;
          return "open-id";
        },
        send(data) {
          this.sent.push(data);
          return "send-id";
        },
        close() {
          return "close-id";
        },
        on_msg() {},
        on_close() {},
      };
      comms.set(commId, comm);
      this.created.push(comm);
      return comm;
    },
    getComm(commId) {
      return comms.get(commId);
    },
    async requestCommInfo() {
      return this.commInfo;
    },
  };
}

let hostCounter = 0;
function build(transport) {
  const hostId = `spec-host-${++hostCounter}`;
  return new LumineWidgetManager({ hostId, transport });
}

// The registry holds its managers strongly, and a manager holds every model,
// every view and their DOM. Nothing but the kernel's own teardown can let that
// go, and until it did, every kernel that ever showed a widget kept the lot for
// the life of the window — one set per kernel, and per restart.
describe("a kernel that showed a widget", () => {
  it("releases its widget host when it is destroyed", () => {
    const transport = fakeTransport();
    transport.registerCommTarget = () => ({ dispose: () => {} });
    transport.destroy = () => {};
    const kernel = new Kernel(transport);

    // What opening a widget comm does: build the manager for this kernel.
    const manager = new LumineWidgetManager({ hostId: kernel.id, transport });
    registryModule.claimModel("model-1", manager);
    assert.equal(registryModule.managerForHost(kernel.id), manager);

    kernel.destroy();

    assert.equal(registryModule.managerForHost(kernel.id), null);
    assert.equal(registryModule.managerForModelId("model-1"), null);
  });

  it("is destroyed without loading the widget bundle when it never showed one", () => {
    // The registry is the dependency-free half of the widget code precisely so
    // teardown can reach it. Releasing a host nobody registered must be inert.
    const transport = fakeTransport();
    transport.registerCommTarget = () => ({ dispose: () => {} });
    transport.destroy = () => {};
    const kernel = new Kernel(transport);

    assert.doesNotThrow(() => kernel.destroy());
    assert.equal(registryModule.managerForHost(kernel.id), null);
  });
});

describe("the widget manager", () => {
  let transport;
  let manager;

  beforeEach(() => {
    transport = fakeTransport();
    manager = build(transport);
  });

  afterEach(() => {
    manager?.disconnect();
    registry.releaseHost(manager?.hostId);
    manager = null;
  });

  it("sanitizes widget descriptions through the shared browser sanitizer", () => {
    assert.equal(
      manager.inline_sanitize(
        '<span style="color:red" onclick="bad()">safe</span>' +
          '<script>bad()</script><a href="javascript:bad()">link</a>',
      ),
      '<span style="color:red">safe</span><a>link</a>',
    );
  });

  describe("loadClass", () => {
    it("resolves a bundled control", async () => {
      const model = await manager.loadClass("IntSliderModel", "@jupyter-widgets/controls", "2.0.0");
      const view = await manager.loadClass("IntSliderView", "@jupyter-widgets/controls", "2.0.0");

      assert.equal(typeof model, "function");
      assert.equal(typeof view, "function");
    });

    it("resolves from the base module too", async () => {
      const layout = await manager.loadClass("LayoutModel", "@jupyter-widgets/base", "2.0.0");

      assert.equal(typeof layout, "function");
    });

    it("refuses an unbundled module, naming it and what is available", async () => {
      // This message is what a user sees for ipyleaflet, bqplot and everything
      // else outside the core set, so it is pinned rather than left to drift.
      await assert.rejects(
        manager.loadClass("LeafletMapModel", "jupyter-leaflet", "0.19.0"),
        (error) =>
          error instanceof Error &&
          /The widget module "jupyter-leaflet" is not bundled with jupyter-repl\. Only .*@jupyter-widgets\/base.*@jupyter-widgets\/controls/.test(
            error.message,
          ),
      );
    });

    it("refuses a class the bundled module does not export", async () => {
      await assert.rejects(
        manager.loadClass("NoSuchModel", "@jupyter-widgets/controls", "2.0.0"),
        (error) =>
          error instanceof Error &&
          /"NoSuchModel" is not exported by @jupyter-widgets\/controls/.test(error.message),
      );
    });

    it("resolves anyway when the kernel asks for another version", async () => {
      // Failing a widget over a kernel-side minor bump is worse than rendering
      // it with the bundled copy.
      const model = await manager.loadClass("IntSliderModel", "@jupyter-widgets/controls", "1.5.0");

      assert.equal(typeof model, "function");
    });
  });

  describe("comms", () => {
    it("opens a comm carrying the initial state", async () => {
      await manager._create_comm("jupyter.widget", "m1", { state: { value: 1 } });

      assert.equal(transport.created.length, 1);
      assert.equal(transport.created[0].comm_id, "m1");
      assert.deepEqual(transport.created[0].opened, { state: { value: 1 } });
    });

    it("sends no open when there is no state to send", async () => {
      await manager._create_comm("jupyter.widget", "m1");

      assert.equal(transport.created[0].opened, null);
    });

    it("reports the comms the kernel already has", async () => {
      transport.commInfo = { c9: { target_name: "jupyter.widget" } };

      assert.deepEqual(await manager._get_comm_info(), { c9: { target_name: "jupyter.widget" } });
    });

    it("reports none when the kernel cannot be asked", async () => {
      transport.requestCommInfo = () => Promise.reject(new Error("gone"));

      assert.deepEqual(await manager._get_comm_info(), {});
    });
  });

  describe("claiming a model", () => {
    it("claims the id before anything is awaited", () => {
      // handle_comm_open waits for the widget class, but the display_data
      // carrying the view can be the very next iopub message and the renderer
      // resolves through the registry. The claim has to be true by then, not
      // merely on its way.
      const comm = transport.createComm("jupyter.widget", "m1");

      manager.handleCommOpen(comm, {
        // The version metadata is what ipywidgets checks first; without it the
        // open is refused before it gets anywhere, and every run logs about it.
        metadata: { version: "2.1.0" },
        content: {
          comm_id: "m1",
          target_name: "jupyter.widget",
          data: {
            state: { _model_module: "@jupyter-widgets/controls", _model_name: "IntSliderModel" },
            buffer_paths: [],
          },
        },
      });

      // No await anywhere above this line.
      assert.equal(registry.managerForModelId("m1"), manager);
    });

    it("keeps the claim for an unbundled module, so the refusal renders in place", async () => {
      // ipywidgets does not reject an unknown module: _make_model catches the
      // loadClass failure and substitutes an error widget carrying the message.
      // Releasing the claim here would make the renderer decline instead, and
      // the user would see the repr rather than the reason.
      const comm = transport.createComm("jupyter.widget", "m1");

      await manager.handleCommOpen(comm, {
        metadata: { version: "2.1.0" },
        content: {
          comm_id: "m1",
          target_name: "jupyter.widget",
          data: { state: { _model_module: "jupyter-leaflet", _model_name: "LeafletMapModel" } },
        },
      });

      assert.equal(registry.managerForModelId("m1"), manager);
      await assert.doesNotReject(manager.get_model("m1"));
    });

    it("releases the claim when the open cannot be processed at all", async () => {
      // A protocol version this front end does not speak is refused before any
      // model exists, so there is nothing for the renderer to resolve.
      const comm = transport.createComm("jupyter.widget", "m1");

      await manager.handleCommOpen(comm, {
        metadata: { version: "1.0.0" },
        content: {
          comm_id: "m1",
          target_name: "jupyter.widget",
          data: { state: {} },
        },
      });

      assert.equal(registry.managerForModelId("m1"), null);
    });
  });

  describe("adopting what is already open", () => {
    it("asks a kernel's existing comms for their state", async () => {
      transport.commInfo = { c9: { target_name: "jupyter.widget" } };

      await manager.adoptExistingComms();

      const adopted = transport.created.find((comm) => comm.comm_id === "c9");
      assert.notEqual(adopted, undefined);
      // Not comm_open: the comm already exists kernel-side.
      assert.equal(adopted.opened, null);
      assert.deepEqual(adopted.sent, [{ method: "request_state" }]);
      assert.equal(registry.managerForModelId("c9"), manager);
    });

    it("leaves a comm it already knows alone", async () => {
      transport.commInfo = { c9: { target_name: "jupyter.widget" } };
      transport.createComm("jupyter.widget", "c9");
      transport.created.length = 0;

      await manager.adoptExistingComms();

      assert.deepEqual(transport.created, []);
    });
  });

  describe("a reset", () => {
    for (const teardown of ["disconnect", "reset"]) {
      it(`disposes models locally on ${teardown} without closing the kernel comm`, async (t) => {
        const { Comm } = require("../../lib/transport/comm");
        const send = t.mock.fn(() => "message-id");
        const comm = new Comm("live", "jupyter.widget", { send, unregister() {} });
        const model = await manager.new_model({
          model_id: "live",
          model_name: "LabelModel",
          model_module: "@jupyter-widgets/controls",
          model_module_version: "2.0.0",
          comm,
        });
        if (teardown === "disconnect") await manager.disconnect();
        else {
          transport.reset("Kernel restarted");
          await manager._cleanup;
        }

        assert.equal(model._closed, true);
        assert.equal(model.comm_live, false);
        assert.equal(manager.has_model("live"), false);
        assert.equal(send.mock.callCount(), 0);
      });
    }

    for (const nextId of ["same-id", "new-id"]) {
      it(`keeps ${nextId} when an old async model finishes after replacement comms open`, async (t) => {
        const { CommRegistry } = require("../../lib/transport/comm");
        const comms = new CommRegistry({ send: () => "message-id" });
        comms.registerTarget("jupyter.widget", (comm, message) =>
          manager.handleCommOpen(comm, message),
        );
        const loadClass = manager.loadClass.bind(manager);
        let releaseOld;
        let notifyStarted;
        let firstModel = true;
        const started = new Promise((resolve) => (notifyStarted = resolve));
        t.mock.method(manager, "loadClass", (...args) => {
          if (args[0] === "IntSliderModel" && firstModel) {
            firstModel = false;
            notifyStarted();
            return new Promise((resolve) => {
              releaseOld = () => resolve(loadClass(...args));
            });
          }
          return loadClass(...args);
        });
        const open = (id, value) => ({
          header: { msg_type: "comm_open" },
          metadata: { version: "2.1.0" },
          content: {
            comm_id: id,
            target_name: "jupyter.widget",
            data: {
              state: {
                _model_module: "@jupyter-widgets/controls",
                _model_name: "IntSliderModel",
                _model_module_version: "2.0.0",
                value,
              },
            },
          },
        });
        comms.handleIOPubMessage(open("same-id", 1));
        await started;
        const oldModel = manager.get_model("same-id");
        const oldDispatch = comms._chain;

        comms.clear("Kernel restarted");
        transport.reset("Kernel restarted");
        assert.equal(manager.has_model("same-id"), false);
        comms.handleIOPubMessage(open(nextId, 2));
        await comms._chain;
        const replacement = await manager.get_model(nextId);
        assert.equal(replacement.get("value"), 2);

        releaseOld();
        const retired = await oldModel;
        await oldDispatch;
        await manager._cleanup;

        assert.equal(retired._closed, true);
        assert.equal(manager.has_model(nextId), true);
        assert.equal(await manager.get_model(nextId), replacement);
        assert.equal(replacement._closed, false);
        assert.equal(registry.managerForModelId(nextId), manager);
        comms.dispose();
      });
    }

    it("awaits model view cleanup when disconnecting and detaches its table immediately", async () => {
      const model = await manager.new_model({
        model_id: "cleanup",
        model_name: "LabelModel",
        model_module: "@jupyter-widgets/controls",
        model_module_version: "2.0.0",
      });
      let finishRemoval;
      let notifyRemoval;
      const removing = new Promise((resolve) => (notifyRemoval = resolve));
      model.views.pending = Promise.resolve({
        remove() {
          notifyRemoval();
          return new Promise((resolve) => (finishRemoval = resolve));
        },
      });
      let settled = false;
      const disposal = manager.disconnect().then(() => (settled = true));
      assert.equal(manager.has_model("cleanup"), false);
      assert.equal(manager.isLive, false);
      await removing;
      assert.equal(settled, false);
      finishRemoval();
      await disposal;
      assert.equal(settled, true);
    });

    it("drops every model the manager held", async () => {
      registry.claimModel("m1", manager);

      transport.reset("Kernel restarted");
      await Promise.resolve();

      assert.equal(registry.managerForModelId("m1"), null);
    });
  });

  describe("a real control", () => {
    // Everything else here runs against fakes. This builds an actual
    // IntSliderModel from the bundle and renders its actual view, which is the
    // only assertion that the bundled stack works in this renderer at all —
    // Backbone, Lumino and jQuery included.
    async function slider() {
      const model = await manager.new_model(
        {
          model_id: "slider1",
          model_name: "IntSliderModel",
          model_module: "@jupyter-widgets/controls",
          model_module_version: "2.0.0",
        },
        { value: 7, min: 0, max: 10, _view_name: "IntSliderView" },
      );
      return { model, view: await manager.create_view(model) };
    }

    it("builds a model carrying the kernel's state", async () => {
      const { model } = await slider();

      assert.equal(model.get("value"), 7);
      assert.equal(model.get("max"), 10);
    });

    it("renders a slider into a real element", async () => {
      const { view } = await slider();
      globalThis.attachToDOM(view.el);

      assert.equal(view.el.classList.contains("widget-slider"), true);
      assert.notEqual(view.el.querySelector(".slider-container"), null);

      view.remove();
    });

    it("shows the value the model holds", async () => {
      const { view } = await slider();
      globalThis.attachToDOM(view.el);

      assert.ok(view.el.textContent.includes("7"));

      view.remove();
    });

    it("follows the model when the kernel changes it", async () => {
      const { model, view } = await slider();
      globalThis.attachToDOM(view.el);

      model.set("value", 9);

      assert.ok(view.el.textContent.includes("9"));

      view.remove();
    });

    it("lays a box out through Lumino's attach messages", async () => {
      // A box view is a Lumino panel: without the attach messages the
      // renderer sends by hand, it renders collapsed.
      const { attachWidget, detachWidget } = require("../../lib/components/result-view/widget");
      await manager.new_model(
        {
          model_id: "child1",
          model_name: "LabelModel",
          model_module: "@jupyter-widgets/controls",
          model_module_version: "2.0.0",
        },
        { value: "inside", _view_name: "LabelView" },
      );
      const box = await manager.new_model(
        {
          model_id: "box1",
          model_name: "VBoxModel",
          model_module: "@jupyter-widgets/controls",
          model_module_version: "2.0.0",
        },
        // Serialized state, so children are references the way the kernel
        // sends them, not model objects.
        { children: ["IPY_MODEL_child1"], _view_name: "VBoxView" },
      );
      const view = await manager.create_view(box);
      const host = document.createElement("div");
      globalThis.attachToDOM(host);

      attachWidget(view, host);
      // A box adds each child view asynchronously; tearing the box down before
      // that settles disposes the Lumino layout the child is still inserting
      // into. Real use never does that, and neither should this.
      await view.children_views.update(box.get("children"));

      assert.equal(view.el.classList.contains("widget-vbox"), true);
      assert.equal(host.contains(view.el), true);
      // The child is really laid out inside the box, which is what the attach
      // messages buy: without them a Lumino panel renders collapsed.
      assert.ok(view.el.textContent.includes("inside"));
      assert.equal(view.luminoWidget.widgets.length, 1);

      detachWidget(view);
      assert.equal(host.contains(view.el), false);
    });
  });

  describe("without a kernel", () => {
    it("is not live", async () => {
      const staticManager = await staticManagerFor("nb:spec", {
        version_major: 2,
        version_minor: 0,
        state: {},
      });

      assert.equal(staticManager.isLive, false);
      registry.releaseHost("nb:spec");
    });

    it("says a widget cannot be changed rather than swallowing it", async () => {
      const staticManager = new LumineWidgetManager({ hostId: "nb:spec2", transport: null });

      await assert.rejects(
        staticManager._create_comm("jupyter.widget", "m1"),
        (error) => error instanceof Error && /has no kernel/.test(error.message),
      );

      registry.releaseHost("nb:spec2");
    });

    it("is live when a transport is behind it", () => {
      assert.equal(manager.isLive, true);
    });
  });
});
