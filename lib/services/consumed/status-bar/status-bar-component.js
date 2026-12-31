const etch = require("@lumine-code/etch");
const { dom } = etch;
const { CompositeDisposable, Disposable } = require("lumine");
const { formatElapsedTime } = require("../../../utils");

// While a kernel is busy the elapsed time is redrawn from a timer rather than
// from a kernel message, because the kernel sends nothing between starting and
// finishing. Etch coalesces these into one text-node write per frame.
const TICK_MS = 50;

class StatusBar {
  constructor({ store, container }) {
    this.container = container;
    this.timerWindow = container?.ownerDocument.defaultView ?? window;
    this.timerId = null;
    this.kernelSubscription = null;
    this.disabled = Boolean(lumine.config.get("jupyter-repl.statusBarDisable"));
    this.showKernelInfo = Boolean(lumine.config.get("jupyter-repl.statusBarKernelInfo"));
    this.kernel = this.disabled ? null : store.kernel;
    this.elapsed = this.elapsedSinceStart();

    etch.initialize(this);
    this.writeAfterUpdate();

    this.disposables = new CompositeDisposable(
      lumine.config.onDidChange("jupyter-repl.statusBarDisable", ({ newValue }) => {
        this.disabled = Boolean(newValue);
        this.watchCurrentKernel(this.disabled ? null : store.kernel);
      }),
      lumine.config.onDidChange("jupyter-repl.statusBarKernelInfo", ({ newValue }) => {
        this.showKernelInfo = Boolean(newValue);
        if (this.kernel) etch.update(this);
      }),
      store.onDidChangeCurrentKernel(() => {
        if (!this.disabled) this.watchCurrentKernel(store.kernel);
      }),
      new Disposable(() => this.stopTimer()),
      new Disposable(() => this.kernelSubscription?.dispose()),
    );

    this.watchCurrentKernel(this.kernel);
  }

  // Resolving the kernel can query a detached editor's embedded grammar.
  // Do that when the binding changes, never on a timer tick or during render.
  watchCurrentKernel(kernel) {
    this.kernelSubscription?.dispose();
    this.kernel = kernel;
    this.kernelSubscription = kernel ? kernel.onDidChangeStatus(() => this.syncTimer()) : null;
    this.syncTimer();
  }

  syncTimer() {
    if (this.kernel?.executionState !== "busy") {
      this.stopTimer();
    } else {
      this.elapsed = this.elapsedSinceStart();
      this.timerId ??= this.timerWindow.setInterval(() => {
        // After the first minute the displayed precision drops to seconds.
        const elapsed = this.elapsedSinceStart();
        if (elapsed === this.elapsed) return;
        this.elapsed = elapsed;
        etch.update(this);
      }, TICK_MS);
    }
    etch.update(this);
  }

  stopTimer() {
    if (this.timerId !== null) {
      this.timerWindow.clearInterval(this.timerId);
      this.timerId = null;
    }
  }

  // The kernel owns the start time, so the count survives the tile re-rendering
  // for an unrelated reason (a config change, another kernel finishing).
  elapsedSinceStart() {
    const startTime = this.kernel?.executionStartTime;
    return formatElapsedTime(startTime ? Date.now() - startTime : 0);
  }

  // Every segment is kernel-wide: the state, the count, and the timer follow
  // the kernel process across all of its clients, so a cell run from a
  // console attached to the same kernel reads exactly like one run here.
  segments(kernel) {
    const isBusy = kernel.executionState === "busy";
    const segments = [kernel.displayName, kernel.executionState];

    if (this.showKernelInfo) segments.push(kernel.executionCount);
    if (isBusy) segments.push(this.elapsed);
    else if (this.showKernelInfo && kernel.executionCount !== 0)
      segments.push(kernel.lastExecutionTime);

    return segments.join(" | ");
  }

  render() {
    // Etch keeps one DOM element per component, so the root tag stays whether
    // or not there is anything to show; the tile itself is hidden in
    // writeAfterUpdate. A span rather than an anchor: this is the tile's
    // content, and nothing here is a link. The click listener belongs to the
    // tile, not here — this span is only as tall as its text.
    return dom("span", null, this.kernel ? this.segments(this.kernel) : "");
  }

  // A DOM write that belongs to the surrounding tile rather than to this
  // component's own tree, so etch runs it after the patch.
  writeAfterUpdate() {
    if (this.container) {
      const display = this.kernel ? "" : "none";
      if (this.container.style.display !== display) this.container.style.display = display;
    }
  }

  update() {
    return etch.update(this);
  }

  destroy() {
    this.disposables.dispose();
    return etch.destroy(this);
  }
}

module.exports = StatusBar;
