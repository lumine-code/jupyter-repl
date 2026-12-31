const etch = require("@lumine-code/etch");
const { dom } = etch;
const { CompositeDisposable } = require("lumine");
const { displayContent } = require("./display");
const { outputFontSize } = require("./output-actions");

/**
 * A watch's accumulated values, with a slider to scrub back through them.
 */
class History {
  constructor({ store, observeStore = true }) {
    this.store = store;
    this.observeStore = observeStore;
    etch.initialize(this);
    this.watchStore();

    this.disposables = new CompositeDisposable(
      lumine.commands.add(this.element, {
        "core:move-left": () => this.store.decrementIndex(),
        "core:move-right": () => this.store.incrementIndex(),
      }),
    );
  }

  onIndexChange = (event) => {
    this.store.setIndex(Number(event.target.value));
  };

  preserveFocus = (event) => {
    if (event.button === 0) event.preventDefault();
  };

  renderSlider() {
    const { index, outputs } = this.store;
    return dom(
      "div",
      { className: "slider" },
      dom(
        "div",
        { className: "current-output" },
        dom("button", {
          type: "button",
          className: "btn btn-xs icon icon-chevron-left native-key-bindings",
          attributes: { "aria-label": "Previous output" },
          onMouseDown: this.preserveFocus,
          onClick: () => this.store.decrementIndex(),
        }),
        dom("span", null, String(index + 1), "/", String(outputs.length)),
        dom("button", {
          type: "button",
          className: "btn btn-xs icon icon-chevron-right native-key-bindings",
          attributes: { "aria-label": "Next output" },
          onMouseDown: this.preserveFocus,
          onClick: () => this.store.incrementIndex(),
        }),
      ),
      dom("input", {
        className: "input-range",
        max: String(outputs.length - 1),
        min: "0",
        onChange: this.onIndexChange,
        type: "range",
        value: String(index),
      }),
    );
  }

  render() {
    const output = this.store.outputs[this.store.index];
    // Etch keeps one element per component, so an empty history renders an
    // empty container rather than nothing at all.
    if (!output) {
      this.content = null;
      return dom("div", { className: "history output-area" });
    }

    this.content = displayContent(
      this.content,
      output,
      lumine.config.get("jupyter-repl.outputMaxLength"),
    );
    return dom(
      "div",
      { className: "history output-area" },
      this.renderSlider(),
      dom(
        "div",
        {
          key: output._viewId ?? output._id,
          className: "multiline-container native-key-bindings",
          tabIndex: -1,
          style: { fontSize: outputFontSize() },
          attributes: {
            "data-scrollbar": "auto",
            "data-scroll-wheel": "",
            "data-scrollbar-layout": "overlay",
            "data-wrap-output": String(lumine.config.get("jupyter-repl.wrapOutput") ?? true),
          },
        },
        this.content.node,
      ),
    );
  }

  watchStore() {
    this.storeSubscription?.dispose();
    this.storeSubscription = this.observeStore
      ? this.store.onDidUpdate(() => etch.update(this))
      : null;
  }

  update({ store = this.store, observeStore = this.observeStore } = {}) {
    if (store !== this.store || observeStore !== this.observeStore) {
      this.store = store;
      this.observeStore = observeStore;
      this.watchStore();
    }
    return etch.update(this);
  }

  destroy() {
    this.storeSubscription?.dispose();
    this.disposables.dispose();
    // destroySync, not destroy: etch defers an ordinary destroy to the next
    // animation frame, and by then the caller has already torn down what owned
    // this. If that frame never arrives — package deactivation, window close —
    // nothing here is cleaned up at all, and a renderer holding a live view
    // keeps receiving updates into DOM nobody can see.
    return etch.destroySync(this);
  }
}

module.exports = History;
