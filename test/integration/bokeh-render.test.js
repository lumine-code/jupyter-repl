const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("isolated Bokeh and Panel output", () => {
  let etch, Emitter, Session, renderDisplay, MEDIA_RENDERERS, captureExecution;
  let BokehView, BOKEH_LOAD, BOKEH_EXEC, PANEL_LOAD, PANEL_EXEC;
  let component, sessions;
  beforeEach(async () => {
    // Publish the real frame resource even when mounting the component directly.
    lumine.packages.loadPackage("jupyter-repl");
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    // Lifecycle suites may have unloaded the package since these specs were
    // registered. Keep the renderer, public Session and output context together.
    etch = require("@lumine-code/etch");
    ({ Emitter } = require("lumine"));
    Session = require("../../lib/plugin-api/jupyter-kernel");
    ({ renderDisplay, MEDIA_RENDERERS } = require("../../lib/components/result-view/display"));
    ({ captureExecution } = require("../../lib/traceback/traceback-context"));
    ({
      BokehView,
      BOKEH_LOAD,
      BOKEH_EXEC,
      PANEL_LOAD,
      PANEL_EXEC,
    } = require("../../lib/components/result-view/bokeh"));
    sessions = [];
  });
  afterEach(async () => {
    await component?.destroy();
    component = null;
    for (const { emitter, resets } of sessions) {
      emitter.emit("did-destroy");
      emitter.dispose();
      resets.dispose();
    }
  });

  function sessionFor(transport = {}, id = "k") {
    const emitter = new Emitter();
    const resets = new Emitter();
    const session = new Session({
      id,
      emitter,
      transport: {
        lifecycle: "ready",
        onDidResetComms: (callback) => resets.on("reset", callback),
        ...transport,
      },
    });
    sessions.push({ emitter, resets });
    return {
      session,
      reset: () => resets.emit("reset", "Kernel restarted"),
      destroy: () => emitter.emit("did-destroy"),
    };
  }

  it("restores a plot's document and resumes its owned comm without opening another backend", async (t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    let deliver;
    const channel = {
      comm_id: "stable-comm",
      open: t.mock.fn(),
      close: t.mock.fn(),
      send: t.mock.fn(),
      on_msg: (callback) => {
        deliver = callback;
      },
      on_close() {},
    };
    const createComm = t.mock.fn((_target, id) => {
      channel.comm_id = id;
      return channel;
    });
    const kernel = sessionFor({ createComm, getComm: () => null }).session;
    component = new BokehView({
      kernel,
      bundle: {
        "application/javascript": `
          window.Bokeh = { documents: [{
            state: { range: 7 },
            to_json() { return structuredClone(this.state); },
            replace_with_json(state) { this.state = state; }
          }] };
          const channel = window.Jupyter.notebook.kernel.comm_manager.new_comm("bokeh", {});
          channel.on_msg((message) => { window.Bokeh.documents[0].state.range = message.content.data.range; });
        `,
      },
    });
    document.body.append(component.element);
    assert.ok(component.element.hasAttribute("data-context-menu-boundary"));
    assert.ok(component.refs.host.closest("[data-context-menu-boundary]") === component.element);
    const item = {
      canCopy: () => false,
      getTitle: () => "Live plot",
      getElement: () => component.element,
    };
    await lumine.workspace.open(item);
    await globalThis.conditionPromise(() => component.frame.ready && deliver);
    deliver({ content: { data: { range: 42 } } });
    const before = await component.frame.prepareWindowChange();
    assert.deepEqual(before.checkpoint.handlers[0].state.documents, [{ range: 42 }]);
    before.dispose();
    // An adopted frame may already be connected by didAttachToWindow before
    // the transfer callback navigates it. Keep its document and backend comm.
    await component.frame.didChangeWindow({ state: before });
    const resumed = await component.frame.prepareWindowChange();
    assert.deepEqual(resumed.checkpoint.handlers[0].state.documents, [{ range: 42 }]);
    resumed.dispose();
    assert.equal(createComm.mock.callCount(), 1);
    const extra = await lumine.workspace.detachPane(lumine.workspace.paneForItem(item));
    try {
      const after = await component.frame.prepareWindowChange();
      assert.deepEqual(after.checkpoint.handlers[0].state.documents, [{ range: 42 }]);
      after.dispose();
      assert.equal(component.comms.get(channel.comm_id), channel);
      assert.equal(createComm.mock.callCount(), 1);
      assert.equal(channel.open.mock.callCount(), 1);
      assert.equal(channel.close.mock.callCount(), 0);
      await lumine.workspace.attachWindow(extra);
      assert.equal(component.comms.get(channel.comm_id), channel);
      assert.equal(channel.close.mock.callCount(), 0);
    } finally {
      await lumine.workspace.discardEditorWindows();
    }
  });

  it("prefers the marker renderer to the HTML and JavaScript fallbacks", () => {
    for (const mime of [BOKEH_EXEC, PANEL_EXEC]) {
      const vnode = renderDisplay({
        output_type: "display_data",
        data: {
          [mime]: "",
          "text/html": '<div id="plot"></div>',
          "application/javascript": "window.plot = true;",
        },
      });
      assert.equal(vnode.tag, BokehView);
      assert.equal(vnode.props.panel, mime === PANEL_EXEC);
    }
  });

  it("keeps loading resources scoped to their originating kernel", () => {
    const first = sessionFor({}, "first").session;
    const second = sessionFor({}, "second").session;
    const load = MEDIA_RENDERERS[BOKEH_LOAD];
    load("window.Bokeh = {};", null, {}, { kernel: first });
    const bundle = { "text/html": "<div>plot</div>" };
    const firstView = MEDIA_RENDERERS[BOKEH_EXEC]("", {}, bundle, { kernel: first });
    const secondView = MEDIA_RENDERERS[BOKEH_EXEC]("", {}, bundle, { kernel: second });
    assert.deepEqual(firstView.props.loadCode, ["window.Bokeh = {};"]);
    assert.deepEqual(secondView.props.loadCode, []);
    const vnode = MEDIA_RENDERERS[PANEL_LOAD]("load panel", {}, {}, { kernel: first });
    assert.equal(vnode.props.hidden, true);
  });

  it("remembers dock resources before their rows render", () => {
    const OutputStore = require("../../lib/store/output");
    const store = OutputStore.forDock();
    const { session } = sessionFor();
    const remember = captureExecution(null, session, "", 0);
    const appendLoad = (code) => {
      const output = { output_type: "display_data", data: { [BOKEH_LOAD]: code } };
      remember(output);
      store.appendOutput(output);
    };
    appendLoad("original runtime");
    appendLoad("new runtime");
    renderDisplay(store.outputs[0]);

    const plot = MEDIA_RENDERERS[BOKEH_EXEC](
      "",
      {},
      { "text/html": "<div>plot</div>" },
      { kernel: session },
    );
    assert.deepEqual(plot.props.loadCode, ["new runtime"]);
  });

  it("does not create comms or execute requests on an unrelated target", (t) => {
    const transport = { createComm: t.mock.fn(), getComm: () => null };
    component = new BokehView({
      bundle: { "text/html": '<div id="plot">plot</div>' },
      kernel: sessionFor(transport).session,
    });
    component.receive({
      type: "plot-comm",
      operation: "open",
      id: "c",
      target: "unrelated-target",
    });
    assert.equal(transport.createComm.mock.callCount(), 0);
    assert.ok(component.error.includes("unrelated comm target"));
  });

  it("forwards messages only for comms owned by this output and closes them", (t) => {
    const channel = {
      comm_id: "c",
      open: t.mock.fn(),
      send: t.mock.fn(),
      close: t.mock.fn(),
      on_msg: () => {},
      on_close: () => {},
    };
    const transport = { createComm: () => channel, getComm: () => null };
    component = new BokehView({
      bundle: { "text/html": '<div id="plot">plot</div>' },
      kernel: sessionFor(transport).session,
    });
    component.receive({
      type: "plot-comm",
      operation: "open",
      id: "c",
      target: "bokeh",
      data: { ready: true },
    });
    globalThis.assertCalledWith(channel.open, { ready: true }, undefined, undefined, undefined);
    component.receive({ type: "plot-comm", operation: "send", id: "c", data: { patch: 1 } });
    globalThis.assertCalledWith(channel.send, { patch: 1 }, undefined, undefined, undefined);
    component.receive({ type: "plot-comm", operation: "send", id: "other", data: { patch: 2 } });
    assert.equal(channel.send.mock.callCount(), 1);
    component.disposeComms();
    assert.ok(channel.close.mock.callCount() > 0);
  });

  it("keeps its frame and comms when a notebook redraw normalizes a fresh bundle", async (t) => {
    const kernel = sessionFor().session;
    const bundle = { "text/html": '<div id="plot">plot</div>' };
    component = new BokehView({ bundle, kernel });
    const frame = component.frame;
    const channel = { comm_id: "c", close: t.mock.fn() };
    component.comms.set("c", channel);
    await component.update({ bundle: { ...bundle }, kernel });
    assert.equal(component.frame, frame);
    assert.equal(channel.close.mock.callCount(), 0);
  });

  it("remounts identical output produced by a new session generation", async (t) => {
    const channel = {
      comm_id: "c",
      open: t.mock.fn(),
      close: () => {},
      on_msg: () => {},
      on_close: () => {},
    };
    const transport = {
      createComm: t.mock.fn(() => channel),
      getComm: () => null,
    };
    const fixture = sessionFor(transport);
    const bundle = { "text/html": '<div id="plot">plot</div>' };
    component = new BokehView({ bundle, kernel: fixture.session, kernelGeneration: 0 });
    const frame = component.frame;
    fixture.reset();

    await component.update({ bundle: { ...bundle }, kernel: fixture.session, kernelGeneration: 1 });

    assert.notEqual(component.frame, frame);
    assert.equal(component.error, null);
    component.receive({ type: "plot-comm", operation: "open", id: "c", target: "bokeh" });
    assert.equal(transport.createComm.mock.callCount(), 1);
    assert.equal(channel.open.mock.callCount(), 1);
    assert.equal(component.error, null);
  });

  it("keeps an old output disconnected when a redraw follows a session reset", async (t) => {
    const transport = { createComm: t.mock.fn(), getComm: () => null };
    const fixture = sessionFor(transport);
    const bundle = { "text/html": '<div id="plot">plot</div>' };
    component = new BokehView({ bundle, kernel: fixture.session, kernelGeneration: 0 });
    const frame = component.frame;
    fixture.reset();

    await component.update({ bundle: { ...bundle }, kernel: fixture.session, kernelGeneration: 0 });

    assert.equal(component.frame, frame);
    assert.ok(component.error.includes("kernel session changed"));
    component.receive({ type: "plot-comm", operation: "open", id: "c", target: "bokeh" });
    assert.equal(transport.createComm.mock.callCount(), 0);
  });

  it("retains the output's captured generation through rendering and a later mount", (t) => {
    const transport = { createComm: t.mock.fn(), getComm: () => null };
    const fixture = sessionFor(transport);
    const output = {
      output_type: "display_data",
      data: { [BOKEH_EXEC]: "", "text/html": '<div id="plot">plot</div>' },
    };
    captureExecution(null, fixture.session, "plot()", 0)(output);
    fixture.reset();

    const vnode = renderDisplay(output);
    component = new BokehView(vnode.props);

    assert.equal(vnode.props.kernelGeneration, 0);
    assert.ok(component.error.includes("kernel session changed"));
    component.receive({ type: "plot-comm", operation: "open", id: "c", target: "bokeh" });
    assert.equal(transport.createComm.mock.callCount(), 0);
  });

  it("refuses live comms for historical output with an unknown generation", (t) => {
    const transport = { createComm: t.mock.fn(), getComm: () => null };
    const fixture = sessionFor(transport);
    const vnode = MEDIA_RENDERERS[BOKEH_EXEC](
      "",
      {},
      { "text/html": '<div id="plot">plot</div>' },
      { kernel: fixture.session, kernelGeneration: null },
    );
    component = new BokehView(vnode.props);

    assert.equal(component.props.kernelGeneration, null);
    component.receive({ type: "plot-comm", operation: "open", id: "c", target: "bokeh" });
    assert.equal(transport.createComm.mock.callCount(), 0);
  });

  for (const transition of ["reset", "destroy"]) {
    it(`closes its comms and refuses old frame messages when the session ${transition}s`, (t) => {
      const channel = {
        comm_id: "c",
        open: () => {},
        close: t.mock.fn(),
        on_msg: () => {},
        on_close: () => {},
      };
      const target = { dispose: t.mock.fn() };
      const transport = {
        createComm: t.mock.fn(() => channel),
        getComm: () => null,
        registerCommTarget: t.mock.fn(() => target),
      };
      const fixture = sessionFor(transport);
      component = new BokehView({
        bundle: { "text/html": '<div id="plot">plot</div>' },
        kernel: fixture.session,
      });
      assert.equal(fixture.session.transport, undefined);
      component.receive({ type: "plot-comm", operation: "register", target: "bokeh" });
      component.receive({ type: "plot-comm", operation: "open", id: "c", target: "bokeh" });

      fixture[transition]();

      assert.equal(target.dispose.mock.callCount(), 1);
      assert.equal(channel.close.mock.callCount(), 1);
      assert.ok(component.error.includes("kernel session changed"));
      component.receive({ type: "plot-comm", operation: "open", id: "next", target: "bokeh" });
      assert.equal(transport.createComm.mock.callCount(), 1);
    });
  }

  it("executes notebook HTML only inside an opaque-origin frame", () => {
    component = new BokehView({ bundle: { "text/html": "<div>safe</div>" } });
    etch.updateSync(component);
    const iframe = component.element.querySelector("iframe");
    assert.equal(iframe.getAttribute("sandbox"), "allow-scripts");
    assert.equal(component.element.querySelectorAll("script").length, 0);
    assert.ok(iframe.src.includes("isolated-frame.html"));
  });
});
