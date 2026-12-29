const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const etch = require("@lumine-code/etch");
const StatusBar = require("../../lib/services/consumed/status-bar/status-bar-component");
const { StatusBarConsumer } = require("../../lib/services/consumed/status-bar/status-bar");

// The tile used to re-render through mobx observation of the store. It now
// subscribes to the store's kernel event and to each kernel's status event, so
// these specs pin that wiring: a tile that silently stopped following the
// kernel would still look right on its first paint.

// Etch batches updates onto an animation frame, and the spec runner freezes
// timers, so read the DOM only after forcing the pending update out.
const flush = (component) => etch.updateSync(component);

function fakeKernel(overrides = {}) {
  const listeners = [];
  return {
    displayName: "Python 3",
    executionState: "idle",
    executionCount: 0,
    lastExecutionTime: "No execution",
    executionStartTime: null,
    onDidChangeStatus(callback) {
      listeners.push(callback);
      return {
        dispose() {
          const index = listeners.indexOf(callback);
          if (index > -1) listeners.splice(index, 1);
        },
      };
    },
    emitStatus() {
      listeners.slice().forEach((callback) => callback());
    },
    listenerCount: () => listeners.length,
    ...overrides,
  };
}

// A stand-in for the parts of the store the tile reads, with the same event.
function fakeStore(kernel) {
  const callbacks = [];
  return {
    kernel,
    markers: null,
    onDidChangeCurrentKernel(callback) {
      callbacks.push(callback);
      return { dispose() {} };
    },
    setKernel(next) {
      this.kernel = next;
      callbacks.slice().forEach((callback) => callback(next));
    },
  };
}

describe("status bar tile", () => {
  let container;
  let component;

  beforeEach(() => {
    lumine.config.set("jupyter-repl.statusBarDisable", false);
    lumine.config.set("jupyter-repl.statusBarKernelInfo", true);
    container = document.createElement("div");
  });

  afterEach(() => {
    component?.destroy();
    component = null;
  });

  const mount = (store) => {
    component = new StatusBar({ store, container });
    container.appendChild(component.element);
    flush(component);
    return component;
  };

  it("hides the tile when no kernel is running", () => {
    mount(fakeStore(null));

    assert.equal(container.style.display, "none");
    assert.equal(component.element.textContent, "");
  });

  it("shows the kernel name, state, count and last execution time", () => {
    mount(fakeStore(fakeKernel({ executionCount: 3, lastExecutionTime: "1.500 sec" })));

    assert.equal(container.style.display, "");
    assert.equal(component.element.textContent, "Python 3 | idle | 3 | 1.500 sec");
  });

  it("omits the count and timing when detailed info is off", () => {
    lumine.config.set("jupyter-repl.statusBarKernelInfo", false);
    mount(fakeStore(fakeKernel({ executionCount: 3, lastExecutionTime: "1.500 sec" })));

    assert.equal(component.element.textContent, "Python 3 | idle");
  });

  it("redraws when the kernel reports a status change", () => {
    const kernel = fakeKernel();
    mount(fakeStore(kernel));
    assert.equal(component.element.textContent, "Python 3 | idle | 0");

    kernel.executionState = "busy";
    kernel.executionStartTime = Date.now();
    kernel.emitStatus();
    flush(component);

    assert.ok(component.element.textContent.includes("busy"));
  });

  it("renders client-side queue and recovery states without a running timer", () => {
    const kernel = fakeKernel({ executionState: "queued" });
    mount(fakeStore(kernel));

    for (const state of ["queued", "recovering", "unresponsive"]) {
      kernel.executionState = state;
      kernel.emitStatus();
      flush(component);
      assert.ok(component.element.textContent.includes(state));
      assert.equal(component.timerId, null);
    }
  });

  it("follows the store to a new kernel and drops the old subscription", () => {
    const first = fakeKernel({ displayName: "Python 3" });
    const second = fakeKernel({ displayName: "R" });
    const store = fakeStore(first);
    mount(store);
    assert.equal(first.listenerCount(), 1);

    store.setKernel(second);
    flush(component);

    assert.ok(component.element.textContent.includes("R"));
    assert.equal(first.listenerCount(), 0);
    assert.equal(second.listenerCount(), 1);
  });

  it("hides the tile when the status bar is disabled in config", () => {
    mount(fakeStore(fakeKernel()));
    assert.equal(container.style.display, "");

    lumine.config.set("jupyter-repl.statusBarDisable", true);
    flush(component);

    assert.equal(container.style.display, "none");
  });

  it("suspends a disabled tile and resumes with the current busy kernel", () => {
    const first = fakeKernel({ executionState: "busy", executionStartTime: Date.now() });
    const second = fakeKernel({
      displayName: "R",
      executionState: "busy",
      executionStartTime: Date.now(),
    });
    const store = fakeStore(first);
    mount(store);
    lumine.config.set("jupyter-repl.statusBarDisable", true);
    store.setKernel(second);
    flush(component);
    assert.equal(first.listenerCount(), 0);
    assert.equal(second.listenerCount(), 0);
    assert.equal(component.timerId, null);
    assert.equal(component.element.textContent, "");

    lumine.config.set("jupyter-repl.statusBarDisable", false);
    flush(component);
    assert.equal(second.listenerCount(), 1);
    assert.notEqual(component.timerId, null);
    assert.ok(component.element.textContent.startsWith("R | busy"));
  });

  it("uses the new busy kernel's clock immediately and skips unchanged timer renders", (t) => {
    let now = 100000;
    t.mock.method(Date, "now", () => now);
    let tick;
    t.mock.method(container.ownerDocument.defaultView, "setInterval", (callback) => {
      tick = callback;
      return 123;
    });
    t.mock.method(container.ownerDocument.defaultView, "clearInterval", () => {});
    const first = fakeKernel({ executionState: "busy", executionStartTime: now - 1000 });
    const second = fakeKernel({ executionState: "busy", executionStartTime: now - 61000 });
    const store = fakeStore(first);
    mount(store);
    assert.ok(component.element.textContent.endsWith("1.000 sec"));
    store.setKernel(second);
    flush(component);
    assert.ok(component.element.textContent.endsWith("1 min 1 sec"));
    const update = t.mock.method(etch, "update");
    Object.defineProperty(store, "kernel", {
      get() {
        throw new Error("A status tick must not resolve the editor's kernel");
      },
    });
    now += 50;
    tick();
    assert.equal(update.mock.callCount(), 0);
    now += 1000;
    tick();
    assert.equal(update.mock.callCount(), 1);
    flush(component);
    assert.ok(component.element.textContent.endsWith("1 min 2 sec"));
  });

  it("stops its timer when destroyed", () => {
    const kernel = fakeKernel({ executionState: "busy", executionStartTime: Date.now() });
    mount(fakeStore(kernel));
    assert.notEqual(component.timerId, null);

    component.destroy();
    component = null;

    assert.equal(kernel.listenerCount(), 0);
  });
});

describe("status bar consumer", () => {
  it("does not create a tile until a kernel exists", (t) => {
    const store = fakeStore(null);
    store.subscriptions = { add: t.mock.fn() };
    const tile = { destroy: t.mock.fn() };
    const statusBar = {
      addLeftTile: t.mock.fn(() => tile),
    };
    const consumer = new StatusBarConsumer();

    const disposable = consumer.addStatusBar(store, statusBar, () => {});
    assert.equal(statusBar.addLeftTile.mock.callCount(), 0);
    globalThis.assertCalledWith(store.subscriptions.add, disposable);

    store.setKernel(fakeKernel());
    assert.ok(statusBar.addLeftTile.mock.callCount() > 0);

    disposable.dispose();
    assert.ok(tile.destroy.mock.callCount() > 0);
  });

  it("shows only the primary command's keyboard hint in the tooltip", (t) => {
    const store = fakeStore(fakeKernel());
    store.subscriptions = { add: t.mock.fn() };
    const tile = { destroy: t.mock.fn() };
    const statusBar = {
      addLeftTile: t.mock.fn(() => tile),
    };
    const tooltip = { dispose: t.mock.fn() };
    const tooltipSpy = t.mock.method(lumine.tooltips, "add", () => tooltip);
    const dispatchSpy = t.mock.method(lumine.commands, "dispatch", () => {});
    const consumer = new StatusBarConsumer();

    const disposable = consumer.addStatusBar(store, statusBar);
    const statusBarElement = statusBar.addLeftTile.mock.calls.at(-1).arguments[0].item;

    const [tooltipElement, tooltipOptions] = tooltipSpy.mock.calls.at(-1).arguments;
    assert.equal(tooltipElement, statusBarElement);
    assert.equal(tooltipOptions.title(), "Python 3: idle. Click for kernel commands.");
    assert.equal(tooltipOptions.keyBindingCommand, "jupyter-repl:toggle-kernel-commands");
    assert.equal(tooltipOptions.keyBindingExtra, undefined);

    // The tile itself, not the span inside it: the span is only as tall as its
    // text and narrower than the theme's tile padding, so a listener there
    // leaves most of the tile's visible area dead.
    statusBarElement.click();

    globalThis.assertCalledWith(
      dispatchSpy,
      lumine.views.getView(lumine.workspace),
      "jupyter-repl:toggle-kernel-commands",
    );

    disposable.dispose();
    assert.ok(tooltip.dispose.mock.callCount() > 0);
  });

  it("stops dispatching once the tile is disposed", (t) => {
    const store = fakeStore(fakeKernel());
    store.subscriptions = { add: t.mock.fn() };
    const statusBar = {
      addLeftTile: t.mock.fn(globalThis.mockResult.value({ destroy: t.mock.fn() })),
    };
    t.mock.method(lumine.tooltips, "add", globalThis.mockResult.value({ dispose: () => {} }));
    const dispatchSpy = t.mock.method(lumine.commands, "dispatch", () => {});
    const consumer = new StatusBarConsumer();

    const disposable = consumer.addStatusBar(store, statusBar);
    const statusBarElement = statusBar.addLeftTile.mock.calls.at(-1).arguments[0].item;
    disposable.dispose();

    statusBarElement.click();

    assert.equal(dispatchSpy.mock.callCount(), 0);
  });
});
