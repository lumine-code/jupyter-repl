const { CompositeDisposable, Disposable } = require("lumine");
const OutputStore = require("../../store/output");
const ResultViewComponent = require("./result-view");
const OutputLayout = require("./output-layout");
const { observeEditorOutputMetrics, readEditorOutputMetrics } = require("./editor-output-metrics");

// The context-menu commands dispatch at whatever DOM node was clicked; this
// answers which bubble that node belongs to. Weak, so a destroyed bubble
// needs no unregistration.
const viewsByElement = new WeakMap();

// Every bubble that grew has to invalidate its own decoration, but one editor
// update flushes all of them. A run-all fills many bubbles in the same frame,
// and each asking for its own synchronous update measured at half the wall
// time of a twenty-bubble run — 273 editor updates where 20 would do.
//
// The drain goes through `lumine.views`, which is the scheduler
// `TextEditorComponent#scheduleUpdate` writes to: it batches every writer into
// one animation frame, so the flush runs before the frame's style, layout and
// paint and a bubble's growth still lands in the same painted frame. Two
// things follow from sharing that scheduler rather than calling
// requestAnimationFrame directly. The flush runs in the same batch as the
// update core scheduled for the same invalidation, instead of racing it. And
// coalescing now spans tasks: results stream in one macrotask each, and the
// microtask drain this replaced bought one full editor update per result —
// 2653 of them for a 3000-cell run.
const resultsAwaitingSync = new Set();
let syncRequest;

function scheduleEditorSync(result) {
  const alreadyScheduled = resultsAwaitingSync.size > 0;
  resultsAwaitingSync.add(result);
  if (alreadyScheduled) {
    return;
  }

  syncRequest = lumine.views.updateDocument(() => {
    syncRequest = null;
    const editors = new Set();
    for (const view of resultsAwaitingSync) editors.add(view.editor);
    resultsAwaitingSync.clear();
    for (const editorToSync of editors) {
      if (editorToSync.isDestroyed?.()) continue;
      editorToSync.component?.updateSync();
    }
  });
}

/**
 * The ResultView owning a DOM node, or null. Walks up to the bubble wrapper,
 * so any node inside a result — output, image, the close button — resolves.
 * @param {Node} node
 * @returns {ResultView | null}
 */
function resultViewForNode(node) {
  const wrapper = node?.closest?.(".jupyter-repl.marker");
  return (wrapper && viewsByElement.get(wrapper)) || null;
}

class ResultView {
  destroyed = false;

  destroy = ({ focusEditor = false } = {}) => {
    if (this.destroyed) return;
    this.destroyed = true;
    // A window or workspace can discard its document queue before it runs.
    // A retired batch must not block measurements in the next workspace.
    if (resultsAwaitingSync.delete(this) && !resultsAwaitingSync.size) {
      syncRequest?.dispose();
      syncRequest = null;
    }
    this.markerStore.delete(this.marker.id);

    const editor = this.editor;

    if (focusEditor && editor != null && !editor.isDestroyed()) {
      editor.element.focus();
    }

    this.releasePresentationObserver();
    // A bubble closed mid-drag must not leave the editor's anchor pinned to a
    // decoration that is about to stop existing.
    this.setUserResizing(false);
    this.element?.removeEventListener("mousedown", this._middleClickHandler);
    this.disposer.dispose();
    if (this.decoration) {
      this.decoration.destroy();
    }
    this.marker.destroy();
  };

  constructor(markerStore, editor, row, showResult = true, getDockOutputs = null) {
    const element = document.createElement("div");
    element.classList.add("jupyter-repl", "marker");
    // The bubble owns its context menu: it sits inside the editor's DOM, but
    // Undo, Paste and the rest of the host's items act on the buffer, not on
    // a result. The boundary keeps the menu to the bubble's own actions.
    element.setAttribute("data-context-menu-boundary", "");
    // Middle click closes a result anywhere on it — status icon, inline value
    // or block alike — the way it closes a tab. On the wrapper so every form
    // the bubble takes is covered by the one listener, and stopped so the
    // editor never sees a press that was aimed at the result.
    this._middleClickHandler = (event) => {
      if (event.button === 1 && !this.destroyed) {
        event.preventDefault();
        event.stopPropagation();
        this.destroy({ focusEditor: true });
      }
    };
    element.addEventListener("mousedown", this._middleClickHandler);
    this.element = element;
    viewsByElement.set(element, this);
    this.disposer = new CompositeDisposable();
    this.markerStore = markerStore;
    this.editor = editor;
    markerStore.clearOnRow(row);
    this.marker = editor.markBufferPosition([row, Infinity], {
      invalidate: "touch",
    });
    this.outputStore = new OutputStore();
    this.getDockOutputs = getDockOutputs;
    this.layout = new OutputLayout(this.outputStore);
    this.refreshPosition();
    this.decoration = editor.decorateMarker(this.marker, {
      type: "block",
      item: element,
      position: "after",
    });
    let alignmentDirty = false;
    this.marker.onDidChange(
      (event) => {
        if (this.destroyed) return;
        if (!event.isValid) {
          markerStore.delete(this.marker.id);
          return;
        }
        markerStore.rowChanged(this);
        const { oldHeadScreenPosition, newHeadScreenPosition } = event;
        if (!oldHeadScreenPosition || !newHeadScreenPosition) {
          // The buffer row is already current. Wait for the settled screen
          // position to align output in a hidden editor with a cold layout.
          alignmentDirty = true;
          return;
        }
        // Moving the result to another row with the same screen column does
        // not affect alignment. Direct movement and deferred layout still do.
        if (
          !alignmentDirty &&
          event.textChanged &&
          newHeadScreenPosition.column === oldHeadScreenPosition.column
        )
          return;
        alignmentDirty = false;
        this.refreshPosition();
      },
      { deferScreenPositionsWhenHidden: true },
    );
    markerStore.new(this);

    // The editor records a block decoration's height when the decoration is
    // inserted and, for elements it has on screen, whenever they resize. A
    // bubble filled by a batch is neither: its content streams into a
    // detached element — no ResizeObserver fires there — so the height the
    // editor keeps is the queued icon's, and the document grows bubble by
    // bubble as scrolling reveals them. Mark the content dirty as results
    // arrive, and after the patch that renders them ask the editor to
    // re-measure; it measures detached elements in its off-screen area, so
    // the scrollbar is truthful before the user ever scrolls.
    this._contentDirty = false;
    this._geometryDirty = false;
    // The height the editor was last asked to measure. Anything else the box
    // reports is content that resized itself — see claimSelfResize.
    this._measuredHeight = null;
    this._selfResizeBudget = 0;
    this._lastSelfResizeAt = 0;
    this.disposer.add(
      this.layout.onDidUpdate(() => {
        this._geometryDirty = true;
      }),
    );

    // Set while the user is dragging the resize grip. See claimSelfResize.
    this._userResizing = false;
    this._scrollAnchorPin = null;

    this.component = new ResultViewComponent({
      store: this.outputStore,
      layout: this.layout,
      editor,
      destroy: () => this.destroy({ focusEditor: true }),
      showResult,
      onContentChanged: () => {
        this._contentDirty = true;
      },
      onContentRendered: () => this.invalidateDecorationDimensions(),
      onUserResize: (active) => this.setUserResizing(active),
    });
    element.appendChild(this.component.element);
    this.disposer.add(new Disposable(() => this.component.destroy()));
    this.disposer.add(new Disposable(() => this.layout.destroy()));
    this.disposer.add(
      observeEditorOutputMetrics(editor, (metrics, options) =>
        this.refreshPosition(metrics, options),
      ),
    );

    // The bubble lives in a block decoration the editor attaches and lays out
    // asynchronously, so a resize is also the component's cue to re-measure:
    // the toolbar's expand button and the auto-scroll both read scrollHeight,
    // and a final output that patched before attachment measured a detached
    // element as zero — with no further outputs, nothing else would ever
    // correct it.
    this.bindPresentationObserver();
    this.disposer.add(
      editor.element.onDidDetach(() => this.releasePresentationObserver()),
      editor.element.onDidAttach(() => {
        this.bindPresentationObserver();
        this.refreshPosition();
        this.invalidateDecorationDimensions();
      }),
    );
    if (markerStore.destroyed) this.destroy();
    else {
      const retirement = markerStore.onDidDestroy?.(() => this.destroy());
      if (retirement) {
        if (this.destroyed) retirement.dispose();
        else this.disposer.add(retirement);
      }
    }
  }

  getActionOutputs() {
    return this.getDockOutputs?.() ?? this.outputStore.outputs;
  }

  bindPresentationObserver() {
    if (this.destroyed) return;
    this.releasePresentationObserver();
    const window = this.editor.element.ownerDocument.defaultView;
    const observer = new window.ResizeObserver((entries) => {
      if (this.resizeObserver === observer) this.handleElementResize(entries);
    });
    this.resizeObserver = observer;
    observer.observe(this.element);
  }

  releasePresentationObserver() {
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this._measuredHeight = null;
    if (this._measureTimer != null) this._contentDirty = true;
    this.cancelDetachedMeasure();
  }

  cancelDetachedMeasure() {
    if (this._measureTimer != null) this._measureWindow?.clearTimeout(this._measureTimer);
    this._measureTimer = null;
    this._measureWindow = null;
  }

  refreshPosition(metrics, options) {
    const editor = this.editor;
    if (this.destroyed || editor.isDestroyed?.() || !editor.element) return;
    metrics ||= readEditorOutputMetrics(editor);
    this.layout.updatePosition(
      {
        ...metrics,
        // Width/font changes can rewrap this line without moving its buffer
        // marker. Re-read the screen column against the newly measured editor.
        lineLength:
          editor.screenPositionForBufferPosition(this.marker.getStartBufferPosition()).column *
          metrics.charWidth,
      },
      options,
    );
  }

  /**
   * Opens and closes everything a drag on the resize grip needs, which is two
   * things that both have to last exactly as long as the gesture.
   *
   * The budget bypass is local: `claimSelfResize` would otherwise starve four
   * frames in and stop marking the bubble dirty. The scroll-anchor pin is the
   * editor's: growing a block decoration displaces everything after it, and the
   * measure pass answers that by holding the cursor's row — or, when the cursor
   * is off screen, the viewport midpoint — still. Either one slides this bubble
   * by whatever the drag just added, so the grip climbs out from under the
   * pointer at twice the speed it is dragged. Pinning the anchor to the bubble
   * makes its top edge the fixed thing instead, which is what a hand on the
   * bottom-right corner is asking for.
   */
  setUserResizing(active) {
    const wasResizing = this._userResizing;
    this._userResizing = active;
    if (active) {
      if (!this._scrollAnchorPin && this.decoration && !this.editor.isDestroyed?.()) {
        this._scrollAnchorPin = this.editor.element.pinScrollAnchorToBlockDecoration(
          this.decoration,
        );
      }
      return;
    }
    this._scrollAnchorPin?.dispose();
    this._scrollAnchorPin = null;
    if (wasResizing) lumine.commands.invalidateAvailability();
  }

  handleElementResize(entries) {
    if (this.destroyed) return;
    // Content that changed its own size announces no store update, so nothing
    // would otherwise mark it dirty and the height the editor holds would stay
    // one frame — or one gesture — behind.
    if (this.claimSelfResize(entries)) {
      this._geometryDirty = true;
    }
    // Only the bubble's own re-measure (expand button, auto-scroll). The
    // editor observes rendered decoration elements itself, and its measure
    // pass announces height changes to every row-to-pixel consumer — the
    // manual nudges this used to send duplicated both halves of that.
    this.component.update();
  }

  /**
   * How many self-driven re-measures a bubble may ask for in one burst, and how
   * long a quiet gap has to be to refill that allowance.
   */
  static SELF_RESIZE_BUDGET = 4;
  static SELF_RESIZE_BURST_MS = 250;

  /**
   * Whether an observation is content resizing itself, rather than the
   * measurement pass's own round trip.
   *
   * A widget expanding an accordion, an image finishing its decode, a progress
   * bar growing a label: all change the bubble's height with no store update to
   * mark it dirty. The editor observes decoration elements itself and would
   * correct the height a frame later, but a frame late is exactly the flicker
   * the synchronous path below exists to remove.
   *
   * Three things keep this from reopening the loop that gate was written for.
   * The height comes from the observation, so a measurement that leaves the box
   * alone produces nothing to answer. It is compared against the height the
   * editor was last asked to measure, so the round trip's own report is
   * recognised and dropped. And what survives both is budgeted: content that
   * sizes itself from the box it is measured in — a widget at full width inside
   * a scroller whose bar appears with the height it causes — alternates between
   * two genuinely different heights, and only a budget stops that. A quiet gap
   * refills it, because a gesture is orders of magnitude slower than an
   * oscillation.
   *
   * A drag on the resize grip is the exception, and has to be. It changes the
   * height every frame for as long as it lasts, so it never leaves the quiet gap
   * that refills the budget: four frames in, the allowance would be spent and
   * the editor would hold the pre-drag height while the content reflowed under
   * it, misplacing every line below the bubble until the hand stopped. A hand is
   * also the one input that cannot oscillate, which is the only thing the budget
   * exists to stop.
   */
  claimSelfResize(entries) {
    // A detached bubble has no layout and cannot resize itself — and the
    // detached branch below is the one that parks the element in the editor's
    // measuring area, which is the round trip that would loop. Only an attached
    // bubble reports its own growth.
    if (!this.element.isConnected) return false;

    const entry = entries && entries[entries.length - 1];
    const height = entry?.borderBoxSize?.[0]?.blockSize ?? entry?.contentRect?.height ?? null;
    if (height == null || height === this._measuredHeight) return false;

    if (this._userResizing) return true;

    const now = Date.now();
    if (now - (this._lastSelfResizeAt ?? 0) > ResultView.SELF_RESIZE_BURST_MS) {
      this._selfResizeBudget = ResultView.SELF_RESIZE_BUDGET;
    }
    this._lastSelfResizeAt = now;
    if (!this._selfResizeBudget) return false;
    this._selfResizeBudget -= 1;
    return true;
  }

  /**
   * How often a detached bubble asks to be re-measured while its content is
   * still streaming in. Measuring a detached element means the editor moves
   * the whole subtree into its measuring area and lays it out, so a print
   * loop must not pay that price every frame; the settle after the last
   * chunk always measures, so the final height is never stale.
   */
  static DETACHED_MEASURE_THROTTLE_MS = 250;

  /**
   * Ask the editor to re-measure this bubble's decoration when its content
   * has changed. Gated by the dirty flag: the measurement pass's own round
   * trip (parking the element in the measuring area fires the resize
   * observer, which re-runs the render hooks) must not re-invalidate forever.
   *
   * An attached bubble measures synchronously, in the same frame that grew
   * its DOM. Left to the editor's resize observer the correction comes a
   * frame late — observers fire after paint — so every visible result
   * landing pushed the content for one frame before the anchored scroll
   * caught up, a per-element flicker across a whole run. Pre-paint, the
   * growth and the compensation land in one painted frame.
   *
   * A detached bubble has nothing on screen to hold steady, so it is
   * throttled instead, with a trailing call so the last state always lands.
   */
  invalidateDecorationDimensions() {
    if (
      this.destroyed ||
      (!this._contentDirty && !this._geometryDirty) ||
      this.editor.isDestroyed?.()
    )
      return;

    if (this.element.isConnected) {
      this.cancelDetachedMeasure();
      this._contentDirty = false;
      // The inner scroller can grow indefinitely after reaching its cap.
      // Only a change to the outer box moves the lines below it. Compare
      // fractional heights, just as core does when measuring a decoration.
      const height = this.element.getBoundingClientRect().height;
      if (!this._geometryDirty && height === this._measuredHeight) return;
      this._geometryDirty = false;
      this._measuredHeight = height;
      this.editor.element.invalidateBlockDecorationDimensions(this.decoration);
      if (!this.destroyed) scheduleEditorSync(this);
      return;
    }

    // Detached: nothing observes it and nothing can have resized it, so there
    // is no measured height worth remembering.
    this._measuredHeight = null;

    const now = Date.now();
    const elapsed = now - (this._lastDetachedMeasure ?? 0);
    if (elapsed >= ResultView.DETACHED_MEASURE_THROTTLE_MS) {
      this._contentDirty = false;
      this._geometryDirty = false;
      this._lastDetachedMeasure = now;
      this.editor.element.invalidateBlockDecorationDimensions(this.decoration);
    } else if (this._measureTimer == null) {
      const window = this.editor.element.ownerDocument.defaultView;
      this._measureWindow = window;
      const timer = window.setTimeout(() => {
        if (this._measureTimer !== timer || this._measureWindow !== window) return;
        this._measureTimer = null;
        this._measureWindow = null;
        if (this.destroyed || this.editor.isDestroyed?.()) return;
        this._contentDirty = false;
        this._geometryDirty = false;
        this._lastDetachedMeasure = Date.now();
        this.editor.element.invalidateBlockDecorationDimensions(this.decoration);
      }, ResultView.DETACHED_MEASURE_THROTTLE_MS - elapsed);
      this._measureTimer = timer;
    }
  }
}

module.exports = ResultView;
module.exports.resultViewForNode = resultViewForNode;
