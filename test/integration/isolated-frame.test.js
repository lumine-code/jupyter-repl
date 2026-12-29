const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
let IsolatedFrame;

describe("an isolated rich output", () => {
  let frame;

  beforeEach(async () => {
    // Publish the real frame resource even when mounting the component directly.
    lumine.packages.loadPackage("jupyter-repl");
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;

    ({ IsolatedFrame } = require("../../lib/components/result-view/isolated-frame"));
  });

  afterEach(async () => {
    await frame?.destroy();
    frame = null;
  });

  function mount(props) {
    frame = new IsolatedFrame(props);
    document.body.appendChild(frame.element);
    return frame;
  }

  it("executes scripts without Node, parent DOM or workers in the real renderer", async () => {
    let resolve;
    let reject;
    const result = new Promise((yes, no) => {
      resolve = yes;
      reject = no;
    });
    mount({
      script: `
        let parentBlocked = false;
        let workerBlocked = false;
        try { void parent.document; } catch { parentBlocked = true; }
        try {
          const worker = new Worker(URL.createObjectURL(new Blob(['postMessage(typeof require)'])));
          worker.onerror = () => { workerBlocked = true; report(); };
        }
        catch { workerBlocked = true; }
        function report() { window.lumineOutput.send({ type: "probe", node: typeof require, process: typeof process, parentBlocked, workerBlocked }); }
        if (workerBlocked) report();
      `,
      onError: reject,
      onMessage: (data) => {
        if (data.type === "probe") resolve(data);
      },
    });
    const probe = await result;
    assert.equal(probe.node, "undefined");
    assert.equal(probe.process, "undefined");
    assert.equal(probe.parentBlocked, true);
    assert.equal(probe.workerBlocked, true);
    assert.equal(frame.refs.frame.getAttribute("sandbox"), "allow-scripts");
  });

  it("rejects another window even when it knows the nonce", () => {
    mount({});
    frame._connect({
      source: window,
      origin: "null",
      data: { type: "lumine-output-connect", nonce: frame.nonce },
    });
    assert.equal(frame.port, null);
  });

  it("reserves shared output gutters inside the sandbox and omits chrome from checkpoints", async () => {
    let resolve;
    let reject;
    const measured = new Promise((yes, no) => {
      resolve = yes;
      reject = no;
    });
    mount({
      html: '<div id="scroller" data-scrollbar="auto" style="width:120px;height:80px;overflow:auto"><div style="width:600px;height:600px">Scrollable output</div></div>',
      script: `
        window.lumineOutput.registerWindowState("overlay-test", { capture: () => ({}), restore() {} });
        requestAnimationFrame(() => requestAnimationFrame(() => {
          const scroller = document.getElementById("scroller");
          const track = document.querySelector(".lumine-scrollbar.vertical");
          scroller.scrollTop = 40;
          window.lumineOutput.send({ type: "overlay-probe", shared: !!window.LumineScrollbars,
            chrome: document.querySelectorAll("[data-scrollbar-chrome]").length,
            gutter: scroller.offsetWidth - scroller.clientWidth,
            bottomGutter: scroller.offsetHeight - scroller.clientHeight,
            inheritedLayout: document.body.dataset.scrollbarLayout,
            persistent: track.parentElement.classList.contains("is-persistent") });
        }));
      `,
      onError: reject,
      onMessage: (data) => {
        if (data.type === "overlay-probe") resolve(data);
      },
    });
    const probe = await measured;
    assert.equal(probe.shared, true);
    assert.ok(probe.chrome > 0);
    assert.ok(probe.gutter > 0);
    assert.ok(probe.bottomGutter > 0);
    assert.equal(probe.inheritedLayout, "gutter");
    assert.equal(probe.persistent, true);
    const state = await frame.prepareWindowChange();
    assert.equal(state.checkpoint.scroll.length, 2);
    assert.equal(state.checkpoint.scroll[0].top, 40);
    state.dispose();
  });

  it("restarts a frame that connected before the window-change callback", async (t) => {
    let ready;
    const loaded = new Promise((resolve) => {
      ready = resolve;
    });
    mount({
      script: `let count = 42;
        window.lumineOutput.registerWindowState("counter", { capture: () => ({ count }), restore: state => { count = state.count; } });`,
      onReady: ready,
    });
    await loaded;
    const state = await frame.prepareWindowChange();
    state.dispose();
    const previousPort = frame.port;
    const previousNonce = frame.nonce;
    const previousFrame = frame.refs.frame;
    const previousFrameWindow = frame.refs.frame.contentWindow;
    t.mock.method(previousPort, "close");

    // didAttachToWindow may already have bound the destination document and
    // accepted its automatic iframe bootstrap before didChangeWindow runs.
    frame.didAttachToWindow({ document });
    const changed = frame.didChangeWindow({ state });
    assert.equal(previousPort.close.mock.callCount(), 1);
    assert.notEqual(frame.nonce, previousNonce);
    assert.equal(frame.port, null);
    frame._connect({
      source: previousFrameWindow,
      origin: "null",
      data: { type: "lumine-output-connect", nonce: frame.nonce },
    });
    assert.equal(frame.port, null);
    frame._connect({
      source: frame.refs.frame.contentWindow,
      origin: "null",
      data: { type: "lumine-output-connect", nonce: previousNonce },
    });
    assert.equal(frame.port, null);
    await changed;

    assert.equal(frame.refs.frame, previousFrame);
    assert.equal(frame.refs.frame.contentWindow === previousFrameWindow, false);
    assert.equal(frame.ready, true);
    const restored = await frame.prepareWindowChange();
    assert.deepEqual(restored.checkpoint.handlers[0].state, { count: 42 });
    restored.dispose();
  });

  it("checkpoints interactive state before a pane moves and reconnects in the destination", async () => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    let ready;
    const loaded = new Promise((resolve) => {
      ready = resolve;
    });
    mount({
      html: '<input id="value" value="initial">',
      script: `
        let count = 7;
        document.getElementById("value").value = "edited";
        window.lumineOutput.registerWindowState("counter", {
          capture: () => ({ count }),
          restore: (state) => { count = state.count; }
        });
      `,
      onReady: ready,
    });
    await loaded;
    const item = {
      canCopy: () => false,
      getTitle: () => "Interactive output",
      getElement: () => frame.element,
    };
    await lumine.workspace.open(item);
    const pane = lumine.workspace.paneForItem(item);
    const checkpoint = await frame.prepareWindowChange();
    assert.deepEqual(checkpoint.checkpoint.handlers[0].state, { count: 7 });
    assert.equal(checkpoint.checkpoint.controls[0].value, "edited");
    checkpoint.dispose();
    const extra = await lumine.workspace.detachPane(pane);
    try {
      await globalThis.conditionPromise(() => frame.ready);
      const restored = await frame.prepareWindowChange();
      assert.deepEqual(restored.checkpoint.handlers[0].state, { count: 7 });
      assert.equal(restored.checkpoint.controls[0].value, "edited");
      restored.dispose();
      assert.equal(frame.element.ownerDocument, extra.getDocument());
      await lumine.workspace.attachWindow(extra);
      await globalThis.conditionPromise(() => frame.ready);
    } finally {
      await lumine.workspace.discardEditorWindows();
    }
  });

  it("rejects a stale window transfer after its output is destroyed", async () => {
    mount({});
    await frame.destroy();
    await assert.rejects(
      frame.didChangeWindow({ state: { checkpoint: null } }),
      (error) =>
        error instanceof Error &&
        error.message === "The output was closed during a window transfer.",
    );
    assert.equal(frame.port, null);
    assert.equal(frame.windowChange, undefined);
  });

  it("reconnects the last captured interactive state after the native host disappears", async () => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    let ready;
    const loaded = new Promise((resolve) => {
      ready = resolve;
    });
    mount({
      html: '<input id="value" value="initial">',
      script: `let count = 42;
        document.getElementById("value").value = "captured";
        window.lumineOutput.registerWindowState("counter", { capture: () => ({ count }), restore: state => { count = state.count; } });`,
      onReady: ready,
    });
    await loaded;
    const item = {
      canCopy: () => false,
      getTitle: () => "Recovered output",
      getElement: () => frame.element,
    };
    await lumine.workspace.open(item);
    const extra = await lumine.workspace.detachItem(item);
    await globalThis.conditionPromise(() => frame.ready);
    const checkpoint = await frame.prepareWindowChange();
    checkpoint.dispose();
    await extra.windowService.close();
    await globalThis.conditionPromise(() => extra.isDestroyed());
    await globalThis.conditionPromise(() => frame.ready);
    assert.equal(frame.element.ownerDocument, document);
    const restored = await frame.prepareWindowChange();
    assert.deepEqual(restored.checkpoint.handlers[0].state, { count: 42 });
    assert.equal(restored.checkpoint.controls[0].value, "captured");
    restored.dispose();
  });

  it("keeps an output with uncheckpointable script state in its original pane", async () => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    let ready;
    const loaded = new Promise((resolve) => {
      ready = resolve;
    });
    mount({ script: "let privateState = 17;", onReady: ready });
    await loaded;
    const item = {
      canCopy: () => false,
      getTitle: () => "Uncheckpointable output",
      getElement: () => frame.element,
    };
    await lumine.workspace.open(item);
    const pane = lumine.workspace.paneForItem(item);
    await assert.rejects(
      lumine.workspace.detachPane(pane),
      (error) => error instanceof Error && /no window state checkpoint handler/.test(error.message),
    );
    assert.equal(lumine.workspace.paneForItem(item), pane);
    assert.equal(frame.element.ownerDocument, document);
    assert.equal(frame.ready, true);
  });

  it("keeps dynamic opaque-origin output within its height bounds", async (t) => {
    mount({
      html: '<div id="sized" style="height:120px"></div>',
      script: `window.lumineOutput.onMessage(data => {
        if (data.type === "set-size") {
          document.getElementById("sized").style.height = data.height + "px";
        }
      });`,
      minHeight: 48,
      maxHeight: 240,
    });
    const received = t.mock.method(frame, "_receive");
    await globalThis.conditionPromise(() => frame.ready);
    const iframe = frame.refs.frame;
    await globalThis.conditionPromise(
      () => Math.round(iframe.getBoundingClientRect().height) === 120,
    );
    frame.postMessage({ type: "set-size", height: 600 });
    // Dynamic widget updates must resize even after the document has loaded.
    await globalThis.conditionPromise(
      () => Math.round(frame.refs.frame.getBoundingClientRect().height) === 240,
    );
    frame.postMessage({ type: "set-size", height: 0 });
    await globalThis.conditionPromise(
      () => Math.round(frame.refs.frame.getBoundingClientRect().height) === 48,
    );
    assert.ok(
      globalThis
        .callArgs(received)
        .map(([data]) => data.type)
        .includes("lumine-output-resize"),
    );
    assert.equal(frame.refs.frame.getAttribute("sandbox"), "allow-scripts");
  });

  it("bounds iframe height and ignores malformed measurements", () => {
    mount({ maxHeight: 800 });
    frame._receive({ type: "lumine-output-resize", height: 900000 });
    assert.equal(frame.refs.frame.style.height, "800px");
    frame._receive({ type: "lumine-output-resize", height: -1 });
    assert.equal(frame.refs.frame.style.height, "24px");
    frame._receive({ type: "lumine-output-resize", height: "NaN" });
    assert.equal(frame.refs.frame.style.height, "24px");
  });

  it("runs async child cleanup before disposing its browsing context", async (t) => {
    let ready;
    const initialized = new Promise((resolve) => {
      ready = resolve;
    });
    mount({
      script: `window.lumineOutput.onDispose(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });`,
      onReady: ready,
    });
    await initialized;
    assert.equal(typeof document.body.moveBefore, "function");
    const iframe = frame.refs.frame;
    const keyboardHost = frame.keyboardHost;
    t.mock.method(keyboardHost, "dispose");
    const received = [];
    const original = frame._receive.bind(frame);
    frame._receive = (data) => {
      received.push(data.type);
      original(data);
    };
    const destruction = frame.destroy();
    assert.equal(keyboardHost.dispose.mock.callCount(), 1);
    assert.equal(iframe.style.display, "none");
    await destruction;
    await frame.destroy();
    assert.equal(keyboardHost.dispose.mock.callCount(), 1);
    assert.ok(received.includes("lumine-output-disposed"));
    assert.equal(iframe.isConnected, false);
    assert.equal(frame.port, null);
    assert.equal(frame.postMessage({ type: "late" }), false);
  });
});
