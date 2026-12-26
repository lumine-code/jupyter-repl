const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const path = require("node:path");
const { Emitter } = require("lumine");

describe("kernel startup invocation ownership", () => {
  let manager, store, editor, previousAutoPicker;
  const grammar = { name: "Python", scopeName: "source.python" };
  const spec = { name: "python3", display_name: "Python", language: "python", argv: ["python"] };

  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    const { KernelManager } = require("../../lib/kernel-manager");
    store = require("../../lib/store");
    manager = new KernelManager();
    editor = await lumine.workspace.open();
    editor.setText("source()");
    previousAutoPicker = lumine.config.get("jupyter-repl.autoKernelPicker");
    lumine.config.set("jupyter-repl.autoKernelPicker", true);
  });
  afterEach(() => {
    manager.dispose();
    editor.destroy();
    lumine.config.set("jupyter-repl.autoKernelPicker", previousAutoPicker);
  });

  function holdLaunch(t) {
    let ready;
    t.mock.method(
      require("../../lib/zmq-connection-generation").prototype,
      "start",
      function (_options, onStarted) {
        ready = () => {
          this.transport.setLifecycle("ready");
          onStarted(this.transport);
        };
        return new Promise(() => {});
      },
    );
    return () => ready();
  }

  it("refuses an aborted invocation before discovering a kernelspec", async (t) => {
    const controller = new AbortController();
    controller.abort();
    const discover = t.mock.method(manager, "getKernelSpecForGrammar", () => {});
    assert.equal(
      await manager.startKernelFor(grammar, editor, "cancelled.py", null, {
        signal: controller.signal,
      }),
      null,
    );
    assert.equal(discover.mock.callCount(), 0);
  });

  it("refuses a stale predicate before allocating a launch marker", (t) => {
    const before = store.startingKernels.size;
    const launch = t.mock.method(
      require("../../lib/zmq-connection-generation").prototype,
      "start",
      () => {},
    );
    assert.equal(
      manager.startKernel(spec, grammar, editor, "stale.py", null, { isCurrent: () => false }),
      undefined,
    );
    assert.equal(launch.mock.callCount(), 0);
    assert.equal(store.startingKernels.size, before);
  });

  it("does not spawn after the invocation's binding changes while discovery waits", async (t) => {
    let discover;
    let binding = "original";
    t.mock.method(
      manager,
      "getAllKernelSpecsForGrammar",
      (
        (value) => () =>
          value
      )(
        new Promise((resolve) => {
          discover = resolve;
        }),
      ),
    );
    const launch = t.mock.method(manager, "startKernel", () => {});
    const pending = manager.startKernelFor(grammar, editor, "captured.py", null, {
      isCurrent: () => binding === "original",
    });
    binding = "replacement";
    discover([spec]);
    assert.equal(await pending, null);
    assert.equal(launch.mock.callCount(), 0);
  });

  it("settles a waiting run even when a failed launch still needs process cleanup", async (t) => {
    const KernelTransport = require("../../lib/kernel-transport");
    const transport = new KernelTransport(spec, grammar);
    const launch = Promise.withResolvers();
    t.mock.method(
      manager,
      "getAllKernelSpecsForGrammar",
      (
        (value) => () =>
          Promise.resolve(value)
      )([spec]),
    );
    t.mock.method(manager, "startKernel", () => {
      launch.resolve();
      return transport;
    });
    const started = t.mock.fn();
    const pending = manager.startKernelFor(grammar, editor, "failed.py", started);

    await launch.promise;
    transport.setLifecycle("unresponsive");
    assert.equal(await pending, null);
    assert.equal(started.mock.callCount(), 0);
    transport.destroy();
  });

  it("destroys a ready transport instead of registering it after its binding changes", (t) => {
    const ready = holdLaunch(t);
    let current = true;
    const register = t.mock.method(store, "newKernel", () => {});
    const started = t.mock.fn();
    const transport = manager.startKernel(spec, grammar, editor, "captured.py", started, {
      isCurrent: () => current,
    });
    current = false;
    ready();
    assert.equal(register.mock.callCount(), 0);
    assert.deepEqual(
      started.mock.calls.map((call) => call.arguments),
      [[null]],
    );
    assert.equal(transport._destroyed, true);
    assert.ok(manager._pendingStarts.size === 0);
    assert.equal(store.startingKernels.has(editor), false);
  });

  it("releases an aborted pending launch and refuses its late readiness callback", (t) => {
    const ready = holdLaunch(t);
    const controller = new AbortController();
    const register = t.mock.method(store, "newKernel", () => {});
    const started = t.mock.fn();
    const transport = manager.startKernel(spec, grammar, editor, "cancelled.py", started, {
      signal: controller.signal,
    });
    controller.abort();
    assert.equal(transport._destroyed, true);
    assert.ok(manager._pendingStarts.size === 0);
    assert.equal(store.startingKernels.has(editor), false);
    ready();
    assert.equal(register.mock.callCount(), 0);
    assert.deepEqual(
      started.mock.calls.map((call) => call.arguments),
      [[null]],
    );
  });

  it("resolves an inactive source editor's session with its embedded execution grammar", (t) => {
    const { wrapSession } = require("../helpers/session");
    const publicSession = wrapSession({});
    const kernel = require("../../lib/plugin-api/jupyter-kernel").getInternalKernel(publicSession);
    const foreignSession = wrapSession({ id: "foreign-session" });
    const foreign = require("../../lib/plugin-api/jupyter-kernel").getInternalKernel(
      foreignSession,
    );
    const hostGrammar = { name: "Markdown", scopeName: "text.md" };
    t.mock.method(editor, "getGrammar", () => hostGrammar);
    const filePath = path.resolve("embedded.md");
    t.mock.method(editor, "getPath", () => filePath);
    t.mock.method(
      lumine.workspace,
      "getPaneItems",
      (
        (value) => () =>
          value
      )([]),
    );
    const embedded = t.mock.fn(() => grammar);
    const sourceStore = {
      editor: null,
      globalMode: false,
      getEmbeddedGrammar: embedded,
      kernelMapping: new Map([
        [
          filePath,
          new Map([
            [grammar.name, kernel],
            [hostGrammar.name, foreign],
          ]),
        ],
      ]),
    };
    const events = new Emitter();
    const Provider = require("../../lib/plugin-api/jupyter-provider");
    const provider = new Provider(events, { getStore: () => sourceStore });
    try {
      assert.equal(provider.getKernelForEditor(editor), publicSession);
      assert.ok(embedded.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [editor])));
      assert.equal(lumine.workspace.getPaneItems.mock.callCount(), 0);
    } finally {
      events.dispose();
    }
  });
});
