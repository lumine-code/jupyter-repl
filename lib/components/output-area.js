const etch = require("@lumine-code/etch");
const { dom } = etch;
const { CompositeDisposable } = require("lumine");
const { OUTPUT_AREA_URI } = require("../output/output-dock");
const { renderEmptyMessage } = require("./empty-message");
const { getOutputPlainText } = require("../output/output-utils");

class OutputLoading {
  element = lumine.views.createDockLoadingView({ icon: "code", message: "Waiting for output…" });

  update() {}
}

/**
 * The dock view of the current kernel's output, either as a scrubbable history
 * or as one continuous list.
 */
class OutputArea {
  constructor({ store, visible = true }) {
    this.store = store;
    this.visible = visible;
    this.showHistory = true;
    this.outputSubscription = null;

    etch.initialize(this);

    this.disposables = new CompositeDisposable(
      this.store.onDidChangeCurrentKernel(() => this.watchCurrentKernel()),
    );

    this.watchCurrentKernel();
  }

  get kernel() {
    return this.store.kernel;
  }

  // Output belongs to a kernel, so the subscription moves whenever the store
  // reports a different one.
  watchCurrentKernel() {
    if (this.disposables.disposed) return;
    this.outputSubscription?.dispose();
    const kernel = this.kernel;
    const hide =
      this.previousKernel && !kernel && !lumine.config.get("jupyter-repl.outputAreaDock");
    this.previousKernel = kernel;
    const outputStore = kernel?.outputStore;
    this.outputSubscription = outputStore
      ? outputStore.onDidUpdate(() => {
          if (!this.disposables.disposed && this.previousKernel === kernel) this.update();
        })
      : null;
    this.update();
    if (hide) {
      // Hiding the dock may synchronously change the kernel or close this view.
      const item = lumine.workspace.getPaneItemForURI(OUTPUT_AREA_URI);
      if (item?.component === this) lumine.workspace.hide(item);
    }
  }

  setHistory = () => {
    if (this.showHistory) return;
    this.showHistory = true;
    this.update();
  };

  setScrollList = () => {
    if (!this.showHistory) return;
    this.showHistory = false;
    this.update();
  };

  getOutputText(output) {
    return getOutputPlainText([output]);
  }

  handleClick = () => {
    const outputStore = this.kernel?.outputStore;
    if (!outputStore) {
      return;
    }
    const output = outputStore.outputs[outputStore.index];
    const copyOutput = output && this.getOutputText(output);

    if (copyOutput) {
      lumine.clipboard.write(require("anser").ansiToText(copyOutput));
      lumine.notifications.addSuccess("Copied to clipboard");
    } else {
      lumine.notifications.addWarning("Nothing to copy");
    }
  };

  renderToolbar(outputStore) {
    return dom(
      "div",
      { className: "block output-area-toolbar" },
      dom(
        "div",
        { className: "btn-group" },
        dom("button", {
          type: "button",
          className: `btn icon icon-clock native-key-bindings${this.showHistory ? " selected" : ""}`,
          attributes: { "aria-label": "Show output history" },
          onClick: this.setHistory,
        }),
        dom("button", {
          type: "button",
          className: `btn icon icon-three-bars native-key-bindings${!this.showHistory ? " selected" : ""}`,
          attributes: { "aria-label": "Show scrollable output" },
          onClick: this.setScrollList,
        }),
      ),
      dom(
        "div",
        { style: { float: "right" } },
        this.showHistory
          ? dom("button", { className: "btn icon icon-clippy", onClick: this.handleClick }, "Copy")
          : null,
        dom(
          "button",
          { className: "btn icon icon-trashcan", onClick: () => outputStore.clear() },
          "Clear",
        ),
      ),
    );
  }

  render() {
    if (!this.visible) {
      if (this.retainOutput()) return this.virtualNode;
      this.renderedStore = null;
      return dom("div", { className: "sidebar output-area" });
    }
    this.dirty = false;
    const outputStore = this.kernel?.outputStore;
    this.renderedStore = outputStore;
    if (!outputStore?.outputs.length) {
      return dom(
        "div",
        { className: "sidebar output-area" },
        outputStore?.hasPendingRuns ? dom(OutputLoading, null) : renderEmptyMessage(),
      );
    }

    const History = require("./result-view/history");
    const ScrollList = require("./result-view/list");

    return dom(
      "div",
      { className: "sidebar output-area" },
      this.renderToolbar(outputStore),
      this.showHistory
        ? dom(History, { key: outputStore, store: outputStore, observeStore: false })
        : dom(ScrollList, { key: outputStore, outputs: outputStore.outputs, source: outputStore }),
    );
  }

  retainOutput() {
    return (
      this.renderedStore?.outputs.length && this.renderedStore === this.previousKernel?.outputStore
    );
  }

  setVisible(visible) {
    if (this.disposables.disposed || this.visible === visible) return;
    this.visible = visible;
    if (visible && this.dirty) etch.updateSync(this);
  }

  update() {
    this.dirty = true;
    // Keep a hidden result and its scroll position, but release its
    // renderer if the history is cleared or the user switches kernels.
    if (this.visible || (this.renderedStore && !this.retainOutput())) return etch.update(this);
  }

  destroy() {
    if (this.disposables.disposed) return;
    this.outputSubscription?.dispose();
    this.disposables.dispose();
    // destroySync, not destroy: etch defers an ordinary destroy to the next
    // animation frame, and by then the caller has already torn down what owned
    // this. If that frame never arrives — package deactivation, window close —
    // nothing here is cleaned up at all, and a renderer holding a live view
    // keeps receiving updates into DOM nobody can see.
    return etch.destroySync(this);
  }
}

module.exports = OutputArea;
