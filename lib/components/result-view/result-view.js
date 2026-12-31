const etch = require("@lumine-code/etch");
const { dom } = etch;
const { AnimationFrame } = require("lumine");
const { OutputDisplay } = require("./display");
const { renderStatus } = require("./status");
const actions = require("./output-actions");
const OutputScroll = require("./output-scroll");
const OutputLayout = require("./output-layout");

const SCROLL_HEIGHT = 600;

// Small enough to pull a result right back, large enough that the chrome it is
// dragged around stays usable at the limit.
const MIN_RESIZE_WIDTH = 64;
const MIN_RESIZE_HEIGHT = 32;

/**
 * One result bubble: the outputs of a single execution, shown either inline
 * beside the code or as a scrollable block.
 *
 * A block carries its chrome on hover: close and expand in a column at the top
 * right, and a resize grip in the bottom-right corner. All of it sits inside
 * the box, pinned to its right edge and clear of whatever gutter the display's
 * own scrollbars take, so a result filling the editor's width keeps it on
 * screen — and all of it is positioned out of the layout, so the box is exactly
 * as tall as its content and a one-line result is one line tall. Closing is
 * also middle click, and every action — these, copy, open, save and reset — is
 * in the context menu.
 */
class ResultViewComponent {
  constructor(props) {
    this.props = props;
    this.destroyed = false;
    this._ownsLayout = !props.layout;
    this.layout = props.layout || new OutputLayout(props.store);
    this.layout.setStore(props.store);
    this.expanded = false;
    this.hasImage = false;
    this.showExpandButton = false;
    // Width and height the display's scrollbars take, which is how far in from
    // the box's edges the chrome has to sit.
    this.gutterRight = 0;
    this.gutterBottom = 0;
    // Size the grip was dragged to, or null for the natural one. Deliberately
    // not carried anywhere: a re-run builds a new bubble, and a size dragged for
    // one result says nothing about what the next one will hold.
    this.resizedWidth = null;
    this.resizedHeight = null;
    this.resizeOrigin = null;
    // Retained output list and display last searched for an image.
    this.probedOutputCount = -1;
    this.probedOutputIdentity = null;
    this.probedDisplay = null;
    this.wheelSubscription = null;
    this.wheelElement = null;
    this.outputScroll = new OutputScroll();

    etch.initialize(this);
    this.windowParticipant = lumine.views.addWindowParticipant(this.element, {
      prepareWindowChange: () => this.endResize(),
      didAttachToWindow: () => {
        this.endResize();
        if (!this.destroyed) this.attachScrollbar();
      },
    });

    this.watchStore();
    this.watchLayout();
    this.afterRender();
  }

  get store() {
    return this.props.store;
  }

  watchStore() {
    this.storeSubscription?.dispose();
    this.storeSubscription = this.store.onDidUpdate(() => {
      if (this.destroyed) return;
      // A clipped block cannot grow when only its hidden suffix changes.
      // Leave both the bubble and the editor's scroll anchor untouched.
      const { outputs } = this.store;
      if (outputs.length === 1 && this.refs.onlyBlock?.stillTruncated(outputs[0])) return;
      this.props.onContentChanged?.();
      if (!this.deferStream()) etch.update(this);
    });
  }

  // Covered tabs can retain their entire layout. Only defer further writes
  // to the same stream. A replacement must still release its old renderer,
  // and an offscreen auto-height editor still sizes its parent.
  deferStream() {
    const { editor, showResult } = this.props;
    const { outputs } = this.store;
    if (
      editor &&
      showResult &&
      outputs.length === 1 &&
      outputs[0].output_type === "stream" &&
      this.refs.onlyBlock?.content.output === outputs[0] &&
      !editor.isDestroyed() &&
      !editor.element.isVisible() &&
      editor.element.isConnected &&
      !editor.getAutoHeight()
    ) {
      if (!this.visibilitySubscription) {
        const subscription = editor.element.onDidChangeVisibility((visible) => {
          if (!visible || this.destroyed || this.visibilitySubscription !== subscription) return;
          this.cancelDeferredStream();
          etch.updateSync(this);
        });
        this.visibilitySubscription = subscription;
      }
      return true;
    }
    if (this.visibilitySubscription) this.cancelDeferredStream();
    return false;
  }

  cancelDeferredStream() {
    this.visibilitySubscription?.dispose();
    this.visibilitySubscription = null;
  }

  watchLayout() {
    this.layoutSubscription?.dispose();
    this.layoutSubscription = this.layout.onDidUpdate(({ sync } = {}) => {
      if (this.destroyed) return;
      if (sync) etch.updateSync(this);
      else etch.update(this);
    });
  }

  // The bubble sits on a code line, so it is positioned against the metrics the
  // layout records for that line rather than by the surrounding layout.
  inlineStyle() {
    const { position } = this.layout;
    return {
      marginLeft: `${position.lineLength + position.charWidth}px`,
      // Stop the box from inheriting the editor's (possibly large) line-height,
      // which would make it a full line tall. A compact line-height keeps the
      // box hugging its text.
      lineHeight: "normal",
      // The marker container is a flex row whose default align-items:stretch
      // would stretch this box to the full line height. Opt out so the box keeps
      // its own (compact) height; the transform below then centers it.
      alignSelf: "flex-start",
      // Pull the box fully onto its code line (negative margin reserves no extra
      // height, so lines aren't pushed apart), then visually center the compact
      // box within the line via transform so its text aligns with the editor
      // text. The `50%` resolves to the box's own (now compact) height.
      marginTop: `-${position.lineHeight}px`,
      transform: `translateY(calc(${position.lineHeight / 2}px - 50%))`,
      userSelect: "text",
    };
  }

  handleClick = (event) => {
    if (event.ctrlKey || event.metaKey) {
      return this.openInEditor();
    } else {
      actions.copyToClipboard(this.refs.display, this.store.outputs);
    }
  };

  openInEditor(outputs = this.store.outputs, context) {
    const display = this.refs.display;
    return actions.openInEditor(display, outputs, {
      target: display ?? this.element,
      context,
      isCurrent: () => !this.destroyed && (!display || this.refs.display === display),
    });
  }

  // A click that ends a text selection is the user selecting, not asking for a
  // copy of everything.
  checkForSelection = (event) => {
    const selection = this.element.ownerDocument.getSelection();
    if (selection && selection.toString()) {
      return;
    }
    this.handleClick(event);
  };

  saveImage = () => {
    actions.saveImage(this.refs.display, this.props.editor);
  };

  toggleExpand = () => {
    this.endResize();
    this.expanded = !this.expanded;
    // A dragged height is a statement about this one box; fitting it to the
    // content, or putting it back under the cap, replaces that statement.
    this.resizedHeight = null;
    lumine.commands.invalidateAvailability();
    etch.update(this);
  };

  /**
   * Whether the box is a fixed-height scroller rather than one that fits its
   * content. A dragged height always is, whatever expand was left at.
   */
  get isScroller() {
    return this.resizedHeight != null || !this.expanded;
  }

  resetSize = () => {
    this.endResize();
    if (this.resizedWidth == null && this.resizedHeight == null) {
      return;
    }
    this.resizedWidth = null;
    this.resizedHeight = null;
    lumine.commands.invalidateAvailability();
    etch.update(this);
  };

  /**
   * Drag the bottom-right corner. The size lands on the scroller rather than on
   * the box, because the scroller is what decides wrapping and what grows the
   * scrollbars — the box then follows it, and the overlays keep measuring the
   * one element that moved.
   *
   * Plain mouse events, not pointer capture: etch declares no pointer props, and
   * a window-level pair covers the same ground. A move arriving with no button
   * held is a release that happened outside the window, which is the one thing
   * capture would have caught for free.
   */
  startResize = (event) => {
    const display = this.refs.display;
    if (event.button !== 0 || !display || this.destroyed) {
      return;
    }
    this.endResize();
    if (this.destroyed || this.resizeOrigin || display !== this.refs.display) return;
    // The editor ignores a mousedown inside a block decoration, so nothing
    // upstream starts a selection — but the press must not reach the bubble's
    // own handlers, and the default drag-select has to go.
    event.preventDefault();
    event.stopPropagation();

    const editor = this.props.editor;
    // Read live. The shared metrics refresh runs after core measures a pane
    // resize, but the drag can start before that pass — a clamp is only worth
    // having if it is the width the editor has now.
    if (editor && !editor.isDestroyed?.()) {
      this.layout.updatePosition({
        editorWidth: editor.element.getWidth(),
        charWidth: editor.getDefaultCharWidth(),
      });
    }
    const { editorWidth, charWidth } = this.layout.position;

    if (this.destroyed || display !== this.refs.display || !this.element.ownerDocument.defaultView)
      return;
    this.resizeOrigin = {
      frame: new AnimationFrame(),
      dirty: false,
      painted: false,
      x: event.clientX,
      y: event.clientY,
      width: display.offsetWidth,
      height: display.offsetHeight,
      maxWidth: editorWidth > 0 ? editorWidth - 2 * charWidth : Infinity,
    };
    this.resizeWindow = this.element.ownerDocument.defaultView;
    this.resizeWindow.addEventListener("mousemove", this.moveResize, true);
    this.resizeWindow.addEventListener("mouseup", this.endResize, true);
    this.resizeWindow.addEventListener("pointercancel", this.endResize, true);
    if (editor && !editor.isDestroyed?.())
      this.resizeOrigin.visibility = editor.element.onDidChangeVisibility?.((visible) => {
        if (!visible) this.endResize();
      });
    this.resizeWindow.addEventListener("blur", this.endResize);
    // The owner relaxes its re-measure budget for the duration: a drag is a
    // hand, and a hand cannot oscillate.
    this.props.onUserResize?.(true);
  };

  moveResize = (event) => {
    const origin = this.resizeOrigin;
    if (!origin) return;
    if (!(event.buttons & 1)) return this.endResize();
    this.resizeTo(event);
    if (!origin.dirty) return;
    // The first step updates the grip immediately. Subsequent motion can
    // arrive many times per frame, even when only one size can be painted.
    if (!origin.painted) this.paintResize();
    else origin.frame.schedule(this.resizeWindow, this.paintResize);
  };

  resizeTo = (event) => {
    const origin = this.resizeOrigin;
    const width = Math.max(
      MIN_RESIZE_WIDTH,
      Math.min(origin.width + event.clientX - origin.x, origin.maxWidth),
    );
    const height = Math.max(MIN_RESIZE_HEIGHT, origin.height + event.clientY - origin.y);
    if (width === this.resizedWidth && height === this.resizedHeight) return;
    this.resizedWidth = width;
    this.resizedHeight = height;
    origin.dirty = true;
  };

  paintResize = () => {
    const origin = this.resizeOrigin;
    if (!origin?.dirty || this.destroyed) return;
    origin.dirty = false;
    origin.painted = true;
    etch.updateSync(this);
  };

  endResize = (event) => {
    const origin = this.resizeOrigin;
    if (!origin) return;
    if (event?.type === "mouseup") {
      if (event.button !== 0 && event.buttons & 1) return;
      if (
        event.button === 0 &&
        (origin.painted || event.clientX !== origin.x || event.clientY !== origin.y)
      )
        this.resizeTo(event);
    }
    this.resizeOrigin = null;
    this.resizeWindow.removeEventListener("mousemove", this.moveResize, true);
    this.resizeWindow.removeEventListener("mouseup", this.endResize, true);
    this.resizeWindow.removeEventListener("pointercancel", this.endResize, true);
    this.resizeWindow.removeEventListener("blur", this.endResize);
    this.resizeWindow = null;
    origin.frame.dispose();
    origin.visibility?.dispose();
    try {
      if (origin.dirty && !this.destroyed) etch.updateSync(this);
    } finally {
      if (!this.resizeOrigin) this.props.onUserResize?.(false);
    }
  };

  // The buttons and grip sit outside the scrolling display. Route them
  // through its wheel handler and edge policy just like its scrollbar.
  onControlWheel = (event) => {
    if (this.wheelElement) this.scrollbar?.routeWheel(event);
  };

  // A scrollable result normally owns the whole wheel gesture, including the
  // events it receives at an edge. Scroll chaining restores the old hand-off:
  // the editor receives an event only after the result reaches that edge.
  onWheel = (event) => {
    const element = this.wheelElement;
    if (!element) {
      return;
    }
    if (element.style.overscrollBehavior === "contain") {
      event.stopPropagation();
      return;
    }

    const { clientHeight, scrollHeight, clientWidth, scrollWidth, scrollTop, scrollLeft } = element;
    const scrollsVertically = clientHeight < scrollHeight;
    const scrollsHorizontally = clientWidth < scrollWidth;
    let { deltaX, deltaY } = event;
    if (event.shiftKey && !deltaX && process.platform !== "darwin") [deltaX, deltaY] = [deltaY, 0];
    const canScrollUp = scrollTop > 0 && deltaY < 0;
    const canScrollDown = scrollTop < scrollHeight - clientHeight && deltaY > 0;
    const canScrollLeft = scrollLeft > 0 && deltaX < 0;
    const canScrollRight = scrollLeft < scrollWidth - clientWidth && deltaX > 0;
    if (
      (scrollsVertically && (canScrollUp || canScrollDown)) ||
      (scrollsHorizontally && (canScrollLeft || canScrollRight))
    ) {
      event.stopPropagation();
    }
  };

  render() {
    // A queued patch can run after the editor has already been covered.
    if (this.virtualNode && this.deferStream()) return this.virtualNode;
    const { outputs, status } = this.store;
    const inlineStyle = this.inlineStyle();

    if (outputs.length === 0 || !this.props.showResult) {
      // The store owns the execution lifecycle (queued -> running -> ok |
      // error) and is stamped explicitly on restart, shutdown, or kernel
      // death — the bubble never consults the kernel.
      return renderStatus(status, inlineStyle);
    }

    const { isPlain, position } = this.layout;
    const maxLength = lumine.config.get("jupyter-repl.outputMaxLength");
    const blockStyle = {
      maxWidth: `${position.editorWidth - 2 * position.charWidth}px`,
      // Responsive frames fill the available width until the user chooses a
      // size. Then the bubble follows its display, as every other result does.
      width: this.resizedWidth == null ? "" : "auto",
      margin: "0px",
      userSelect: "text",
    };

    return dom(
      "div",
      {
        className: `${isPlain ? "inline-container" : "multiline-container"} native-key-bindings`,
        tabIndex: -1,
        onClick: isPlain ? this.checkForSelection : null,
        style: isPlain ? inlineStyle : blockStyle,
        attributes: {
          "data-wrap-output": String(lumine.config.get("jupyter-repl.wrapOutput") ?? true),
        },
      },
      dom(
        "div",
        {
          className: "jupyter_cell_display",
          ref: "display",
          attributes: {
            "data-scrollbar": "always",
            "data-scrollbar-layout": "gutter",
            "data-scroll-wheel": "",
          },
          style: {
            // Empty rather than absent: etch only writes the style keys its
            // vdom names, so a key that comes and goes would leave the last
            // value it wrote on the element forever.
            width: this.resizedWidth == null ? "" : `${this.resizedWidth}px`,
            height: this.resizedHeight == null ? "" : `${this.resizedHeight}px`, // A dragged height is the height; anything else would cap it.
            maxHeight:
              this.resizedHeight != null ? "none" : this.expanded ? "100%" : `${SCROLL_HEIGHT}px`,
            overflowY: "auto",
          },
        },
        outputs.map((output) =>
          dom(OutputDisplay, {
            ref: !isPlain && outputs.length === 1 ? "onlyBlock" : null,
            key: output._viewId ?? output._id ?? output.output_type,
            output: output,
            maxLength: maxLength,
          }),
        ),
      ),
      isPlain
        ? null // Chrome inside the right edge but out of the layout: the box stays
        : // exactly as tall as its content, never gives up width, and stays
          // reachable however wide it grows. Only what is about the box itself
          // is here — copy, open, save and reset are words in the context menu,
          // which needs neither room nor hover to find.
          dom(
            "div",
            {
              className: "result-actions close-icon-host",
              style: { right: `${this.gutterRight}px` },
              onWheel: this.wheelElement ? this.onControlWheel : null,
            },
            dom("button", {
              type: "button",
              className: "result-close close-icon icon icon-x native-key-bindings",
              attributes: { "aria-label": "Close result" },
              onClick: this.props.destroy,
            }),
            this.showExpandButton
              ? dom("button", {
                  type: "button",
                  className: `result-expand native-key-bindings icon icon-${this.expanded ? "fold" : "unfold"}`,
                  attributes: {
                    "aria-label": this.expanded ? "Collapse result" : "Expand result",
                    "aria-expanded": String(this.expanded),
                  },
                  onClick: this.toggleExpand,
                })
              : null,
          ),
      isPlain
        ? null // The corner, which is where a resize grip is looked for. It owns the
        : // corner outright — that is why expand moved up into the column.
          dom("div", {
            className: "result-resize",
            style: { right: `${this.gutterRight}px`, bottom: `${this.gutterBottom}px` },
            onMouseDown: this.startResize,
            onWheel: this.wheelElement ? this.onControlWheel : null,
          }),
    );
  }

  // Etch runs this after each patch, which is where the rendered DOM can be
  // measured and the wheel handler re-attached.
  readAfterUpdate() {
    this.afterRender();
  }

  attachScrollbar() {
    const display = this.refs.display;
    this.scrollbar =
      display && lumine.scrollbars?.attach(display, { layout: "gutter", policy: "always" });
  }

  afterRender() {
    if (this.destroyed || this.visibilitySubscription) return;
    const display = this.refs.display;
    const isPlain = this.layout.isPlain;
    if (display !== this.scrollbarElement) {
      this.scrollbarObservation?.dispose();
      this.scrollbar?.dispose();
      this.scrollbarElement = display;
      this.attachScrollbar();
      this.scrollbarObservation =
        display &&
        lumine.scrollbars?.observe(display, () => {
          if (!this.destroyed) this.afterRender();
        });
    }

    // Every metric is read before anything writes: scrollToBottom sets
    // scrollTop, and reading scrollHeight after that write forces a synchronous
    // layout. This runs after every patch, so once per frame while output
    // streams in.
    const scrollHeight = display ? display.scrollHeight : 0;
    const clientHeight = display ? display.clientHeight : 0;
    const scrollable =
      display && (scrollHeight > clientHeight || display.scrollWidth > display.clientWidth);
    // Keep the resize grip and action buttons beside the scrollbar's gutter.
    // The shared viewport already excludes it; only the controls need an inset.
    const geometry = display && lumine.scrollbars?.getGeometry(display);
    const gutterRight = geometry
      ? geometry.canScrollVertically
        ? geometry.verticalSize
        : 0
      : display
        ? display.offsetWidth - display.clientWidth
        : 0;
    const gutterBottom = geometry
      ? geometry.canScrollHorizontally
        ? geometry.horizontalSize
        : 0
      : display
        ? display.offsetHeight - display.clientHeight
        : 0;

    this.outputScroll.attach(display);
    this.scrollToBottom(display, scrollHeight, clientHeight, isPlain);
    // A listener on either control also makes native wheel input there
    // wait for JavaScript. Only install it while there is an inner range.
    const controlsChanged = Boolean(this.wheelElement) !== Boolean(scrollable);
    this.syncWheelHandler(scrollable ? display : null);

    // A clear-and-replace or trimmed history can keep the same count while
    // changing the last output's identity. Stream merges preserve that record,
    // so neither those chunks nor geometry changes need another DOM search.
    // A display rebuilt after hidden status output needs its own first probe.
    const outputs = this.store.outputs;
    const outputCount = outputs.length;
    const lastOutput = outputs[outputCount - 1];
    const outputIdentity = lastOutput?._id ?? lastOutput;
    if (
      outputCount !== this.probedOutputCount ||
      this.store.displayRevision !== this.probedDisplayRevision ||
      outputIdentity !== this.probedOutputIdentity ||
      display !== this.probedDisplay
    ) {
      this.probedOutputCount = outputCount;
      this.probedDisplayRevision = this.store.displayRevision;
      this.probedOutputIdentity = outputIdentity;
      this.probedDisplay = display;
      const hasImage = display ? actions.getImage(display) !== null : false;
      const imageChanged = hasImage !== this.hasImage;
      this.hasImage = hasImage;
      if (imageChanged) lumine.commands.invalidateAvailability();
    }

    // Not cacheable the same way: a growing stream merges into one output, so
    // the count holds still while the height climbs past the threshold. This
    // one does render — the expand overlay appears with it — so a flip needs
    // another pass, and only a flip, or measuring would loop forever. Once a
    // height has been dragged the cap no longer describes the box, so overflow
    // is what the question becomes.
    const showExpandButton =
      this.resizedHeight != null ? scrollHeight > clientHeight : scrollHeight > SCROLL_HEIGHT;
    let changed = showExpandButton !== this.showExpandButton;
    this.showExpandButton = showExpandButton;
    if (changed) lumine.commands.invalidateAvailability();

    // A gutter appears and disappears with the content, so the offsets are
    // state like the flag above. The overlays are out of the layout and cannot
    // move a scrollbar, so re-rendering on a change settles rather than loops.
    changed = changed || gutterRight !== this.gutterRight || gutterBottom !== this.gutterBottom;
    this.gutterRight = gutterRight;
    this.gutterBottom = gutterBottom;

    if (changed || controlsChanged) {
      etch.update(this);
    }

    // The DOM now shows the latest content; if it changed, the owning view
    // asks the editor to re-measure the block decoration's height.
    this.props.onContentRendered?.();
  }

  syncWheelHandler(display) {
    if (this.wheelElement === display) return;
    if (this.wheelElement) {
      this.wheelElement.removeEventListener("wheel", this.onWheel);
      this.wheelSubscription.dispose();
      this.wheelSubscription = null;
    }
    this.wheelElement = display;
    if (display) {
      display.addEventListener("wheel", this.onWheel, { passive: true });
      this.wheelSubscription = lumine.config.onDidChange(
        "jupyter-repl.outputScrollChaining",
        this.updateWheelBoundary,
      );
    }
    this.updateWheelBoundary();
  }

  updateWheelBoundary = () => {
    const display = this.refs.display;
    if (!display || this.destroyed) return;
    // stopPropagation covers the editor's JS handler. Chromium can also
    // chain a fresh gesture to the native editor port after a pause.
    const chain =
      this.wheelElement && lumine.config.get("jupyter-repl.outputScrollChaining") === true;
    const value = this.wheelElement && !chain ? "contain" : "";
    // Changing overscroll behavior alone can leave Chromium's scroll node
    // using the old boundary after a live switch. Update its scrolling hint
    // at the same time. Fitting results need neither property.
    const hint = chain ? "scroll-position" : "";
    if (display.style.overscrollBehavior === value && display.style.willChange === hint) return;
    display.style.overscrollBehavior = value;
    display.style.willChange = hint;
    // Rail input follows the measured chain. Refresh the controller for
    // the current document, including after a move to a detached window.
    this.attachScrollbar();
  };

  scrollToBottom(display, scrollHeight, clientHeight, isPlain) {
    if (!display || !this.isScroller || isPlain) {
      return;
    }
    this.outputScroll.scrollToBottom(scrollHeight, clientHeight);
  }

  update(props) {
    if (this.destroyed) return Promise.resolve();
    if (props) {
      const store = this.store;
      if (Object.hasOwn(props, "editor") && props.editor !== this.props.editor)
        this.cancelDeferredStream();
      const layout = this.layout;
      const owned = this._ownsLayout;
      this.props = { ...this.props, ...props };
      const nextLayout = this.props.layout || (owned ? layout : new OutputLayout(this.store));
      this._ownsLayout = !this.props.layout;
      if (this.store !== store) {
        this.probedOutputCount = -1;
        this.watchStore();
      }
      if (nextLayout !== layout) {
        this.layoutSubscription.dispose();
        if (owned) layout.destroy();
        this.layout = nextLayout;
        this.layout.setStore(this.store);
        this.watchLayout();
      } else {
        this.layout.setStore(this.store);
      }
    }
    return etch.update(this);
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.cancelDeferredStream();
    // A bubble closed mid-drag would otherwise leave its window listeners
    // behind, still writing to a component nobody can see.
    this.endResize();
    this.windowParticipant.dispose();
    this.outputScroll.destroy();
    this.scrollbarObservation?.dispose();
    this.scrollbar?.dispose();
    this.scrollbar = this.scrollbarElement = null;
    this.syncWheelHandler(null);
    this.storeSubscription.dispose();
    this.layoutSubscription.dispose();
    if (this._ownsLayout) this.layout.destroy();
    // destroySync, not destroy: etch defers an ordinary destroy to the next
    // animation frame, and by then the caller has already torn down what owned
    // this. If that frame never arrives — package deactivation, window close —
    // nothing here is cleaned up at all, and a renderer holding a live view
    // keeps receiving updates into DOM nobody can see.
    return etch.destroySync(this);
  }
}

module.exports = ResultViewComponent;
