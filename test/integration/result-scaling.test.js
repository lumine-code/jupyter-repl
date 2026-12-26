const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const OutputStore = require("../../lib/store/output");
const MarkerStore = require("../../lib/store/markers");

// A notebook-sized file carries hundreds of inline results, and every one of
// them used to add work to operations that have nothing to do with it: creating
// a result scanned every existing one, and a keystroke anywhere recomputed
// every bubble's position. These pin the three properties that keep those
// costs off the common paths.
describe("inline result scaling", () => {
  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
  });

  const withStubbedResizeObserver = async (body) => {
    const previous = global.ResizeObserver;
    global.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    try {
      await body();
    } finally {
      global.ResizeObserver = previous;
    }
  };

  describe("the marker store's row index", () => {
    it("releases a bubble closed directly and tolerates later store teardown", async (t) => {
      const ResultView = require("../../lib/components/result-view");
      const MarkerStore = require("../../lib/store/markers");
      await withStubbedResizeObserver(async () => {
        const editor = await lumine.workspace.open();
        const markers = new MarkerStore();
        const view = new ResultView(markers, editor, 0, true);
        view.outputStore.appendOutput({ output_type: "stream", name: "stdout", text: "large" });
        const teardown = t.mock.method(view.component, "destroy");

        view.destroy();
        assert.ok(markers.markers.size === 0);
        assert.ok(markers.bubblesByRow.size === 0);
        markers.clear();
        view.destroy();
        assert.equal(teardown.mock.callCount(), 1);
        editor.destroy();
      });
    });

    it("clears a row without consulting the bubbles on other rows", async (t) => {
      const ResultView = require("../../lib/components/result-view");
      await withStubbedResizeObserver(async () => {
        const editor = await lumine.workspace.open();
        editor.setText(Array.from({ length: 20 }, (_, i) => `x${i} = ${i}`).join("\n"));
        const markers = new MarkerStore();
        const views = Array.from(
          { length: 20 },
          (_, row) => new ResultView(markers, editor, row, true),
        );

        // Reading a bubble's range is what the old linear scan did per bubble.
        // Only the one on the cleared row may be touched now.
        const ranges = views.map((view) => t.mock.method(view.marker, "getBufferRange"));
        assert.equal(markers.clearOnRow(7), true);

        for (let row = 0; row < ranges.length; row++) {
          if (row === 7) continue;
          assert.equal(ranges[row].mock.callCount(), 0);
        }
        assert.equal(markers.markers.size, 19);
        assert.equal(views[7].destroyed, true);

        markers.clear();
        editor.destroy();
      });
    });

    it("still clears a bubble after an edit has moved it to another row", async () => {
      // The index is keyed by row, so it only stays true if a bubble reports
      // the moves its marker makes.
      const ResultView = require("../../lib/components/result-view");
      await withStubbedResizeObserver(async () => {
        const editor = await lumine.workspace.open();
        editor.setText("a = 1\nb = 2\nc = 3\n");
        const markers = new MarkerStore();
        const view = new ResultView(markers, editor, 2, true);

        editor.getBuffer().insert([0, 0], "# inserted\n");
        assert.equal(view.marker.getStartBufferPosition().row, 3);

        assert.equal(markers.clearOnRow(2), false);
        assert.equal(markers.clearOnRow(3), true);
        assert.equal(view.destroyed, true);

        markers.clear();
        editor.destroy();
      });
    });

    it("clears every bubble sharing a row", () => {
      // A ResultView clears its row as it is built, so two on one row is not a
      // state the editor reaches — but the index holds a set per row rather
      // than a single bubble, and nothing else pins that.
      const stub = (id, row) => ({
        destroyed: false,
        marker: { id, getStartBufferPosition: () => ({ row }) },
        destroy() {
          this.destroyed = true;
        },
      });
      const markers = new MarkerStore();
      const first = stub(1, 4);
      const second = stub(2, 4);
      const elsewhere = stub(3, 9);
      markers.new(first);
      markers.new(second);
      markers.new(elsewhere);

      assert.equal(markers.clearOnRow(4), true);
      assert.equal(first.destroyed, true);
      assert.equal(second.destroyed, true);
      assert.equal(elsewhere.destroyed, false);
      assert.equal(markers.markers.size, 1);

      // An emptied row leaves no bucket behind, so a long session's index does
      // not grow one entry per row ever used.
      assert.equal(markers.bubblesByRow.has(4), false);
    });
  });

  describe("a bubble's position", () => {
    it("is left alone by an edit that only moved it down", async (t) => {
      // Typing above a result changes its row and nothing else — not the line
      // it sits on, not any editor metric. Recomputing anyway cost a layout
      // read per bubble below the cursor on every keystroke.
      const ResultView = require("../../lib/components/result-view");
      await withStubbedResizeObserver(async () => {
        const editor = await lumine.workspace.open();
        editor.setText("a = 1\nb = 2\nc = 3\n");
        const markers = new MarkerStore();
        const view = new ResultView(markers, editor, 2, true);

        const updates = t.mock.method(view.layout, "updatePosition");
        editor.getBuffer().insert([0, 0], "# inserted\n");

        assert.equal(view.marker.getStartBufferPosition().row, 3);
        assert.equal(updates.mock.callCount(), 0);

        markers.clear();
        editor.destroy();
      });
    });

    it("is recomputed when an edit changes the line it sits on", async (t) => {
      const ResultView = require("../../lib/components/result-view");
      await withStubbedResizeObserver(async () => {
        const editor = await lumine.workspace.open();
        editor.setText("a = 1\nb = 2\nc = 3\n");
        const markers = new MarkerStore();
        const view = new ResultView(markers, editor, 2, true);

        const updates = t.mock.method(view.layout, "updatePosition");
        // The marker sits at the end of its line, so lengthening that line
        // moves its column — which is exactly what lineLength is built from.
        editor.getBuffer().insert([2, 0], "longer_name_");

        assert.ok(updates.mock.callCount() > 0);

        markers.clear();
        editor.destroy();
      });
    });
  });

  describe("the result layout's position", () => {
    it("announces an update only when a value really changed", async () => {
      // Every listener re-renders, and position refreshes arrive wholesale
      // with all values usually identical.
      const store = new OutputStore();
      const OutputLayout = require("../../lib/components/result-view/output-layout");
      const layout = new OutputLayout(store);
      let updates = 0;
      let dataUpdates = 0;
      layout.onDidUpdate(() => updates++);
      store.onDidUpdate(() => dataUpdates++);

      layout.updatePosition({ lineLength: 10, charWidth: 8 });
      assert.equal(updates, 1);

      layout.updatePosition({ lineLength: 10, charWidth: 8 });
      assert.equal(updates, 1);

      layout.updatePosition({ lineLength: 11, charWidth: 8 });
      assert.equal(updates, 2);
      assert.equal(layout.position.lineLength, 11);
      assert.equal(layout.position.charWidth, 8);
      assert.ok(dataUpdates === 0);
      layout.destroy();
    });
  });

  describe("shared editor metrics", () => {
    it("places results before the editor measures a dock resize in either direction", async () => {
      globalThis.attachToDOM(lumine.workspace.getElement());
      const editor = await lumine.workspace.open();
      const element = editor.element;
      const component = element.getComponent();
      const ResultView = require("../../lib/components/result-view");
      const markers = new MarkerStore();
      try {
        element.style.cssText = "position: fixed; inset: 0; width: 600px; height: 300px";
        editor.setSoftWrapped(true);
        component.didShow();
        component.didResize();
        const charWidth = editor.getDefaultCharWidth();
        const gutterWidth = element.offsetWidth - element.getWidth();
        const resize = (columns) => {
          element.style.width = `${gutterWidth + Math.ceil(columns * charWidth)}px`;
          component.didResize();
        };
        // The first result gains room when its line wraps. The second loses
        // room even though its marker stays at the same screen column.
        editor.setText("x".repeat(47) + "\n" + "y".repeat(35) + "\nnext");
        resize(54);
        const etch = require("@lumine-code/etch");
        const views = [0, 1].map((row) => {
          const view = new ResultView(markers, editor, row);
          view.outputStore.appendOutput({
            output_type: "stream",
            name: "stdout",
            text: "123456789012",
          });
          etch.updateSync(view.component);
          return view;
        });
        component.updateSync();
        const inline = () =>
          views.map((view) => view.component.element.classList.contains("inline-container"));
        assert.deepEqual(inline(), [false, true]);
        resize(40);
        assert.deepEqual(inline(), [true, false]);
        resize(54);
        assert.deepEqual(inline(), [false, true]);
        for (const softWrapped of [false, true]) {
          editor.update({ softWrapped, softWrapMaxColumn: 37 });
          component.updateSync();
          const column = editor.getSoftWrapColumn();
          resize(40);
          assert.equal(editor.getSoftWrapColumn(), column);
          assert.equal(inline()[1], false);
          resize(54);
          assert.equal(editor.getSoftWrapColumn(), column);
          assert.equal(inline()[1], true);
        }
      } finally {
        markers.destroy();
        editor.destroy();
      }
    });

    it("coalesces viewport and font updates per editor and releases every subscription", async (t) => {
      const { Disposable, Point } = require("lumine");
      const ResultView = require("../../lib/components/result-view");
      const MarkerStore = require("../../lib/store/markers");
      const previous = global.ResizeObserver;
      const observations = [];
      global.ResizeObserver = class {
        constructor(callback) {
          this.callback = callback;
          this.targets = new Set();
          this.disconnected = false;
          observations.push(this);
        }
        observe(target) {
          this.targets.add(target);
        }
        unobserve(target) {
          this.targets.delete(target);
        }
        disconnect() {
          this.disconnected = true;
          this.targets.clear();
        }
      };
      let editor, markers;
      try {
        editor = await lumine.workspace.open();
        editor.setText("a\nb");
        markers = new MarkerStore();
        let width = 800,
          charWidth = 8,
          lineHeight = 16,
          column = 2;
        const widthRead = t.mock.method(editor.element, "getWidth", () => width);
        const charRead = t.mock.method(editor, "getDefaultCharWidth", () => charWidth);
        t.mock.method(editor, "getLineHeightInPixels", () => lineHeight);
        const screenPosition = editor.screenPositionForBufferPosition.bind(editor);
        t.mock.method(editor, "screenPositionForBufferPosition", (position) => {
          const actual = screenPosition(position);
          return new Point(actual.row, column);
        });
        const readers = [];
        t.mock.method(lumine.views, "readDocument", (callback) => readers.push(callback));
        const config = new Map();
        const released = [];
        t.mock.method(lumine.config, "onDidChange", (key, callback) => {
          config.set(key, callback);
          return new Disposable(() => released.push(key));
        });
        const first = new ResultView(markers, editor, 0);
        const second = new ResultView(markers, editor, 1);
        const viewport = editor.element.querySelector(".scroll-view");
        const source = observations.filter(
          (observer) => observer.targets.has(editor.element) && observer.targets.has(viewport),
        );
        assert.equal(source.length, 1);
        const observer = source[0];
        let dataUpdates = 0;
        first.outputStore.onDidUpdate(() => dataUpdates++);
        second.outputStore.onDidUpdate(() => dataUpdates++);
        widthRead.mock.resetCalls();
        charRead.mock.resetCalls();

        width = 400;
        charWidth = 10;
        lineHeight = 20;
        column = 5;
        observer.callback([]);
        observer.callback([]);
        assert.equal(readers.length, 1);
        assert.equal(widthRead.mock.callCount(), 0);
        readers.shift()();
        assert.equal(widthRead.mock.callCount(), 1);
        assert.equal(charRead.mock.callCount(), 1);
        for (const view of [first, second]) {
          assert.deepEqual(view.layout.position, {
            editorWidth: 400,
            charWidth: 10,
            lineHeight: 20,
            lineLength: 50,
          });
          assert.equal(view._geometryDirty, true);
          assert.equal(view._contentDirty, false);
        }
        assert.notEqual(first.layout.position, second.layout.position);
        assert.ok(dataUpdates === 0);

        first.destroy();
        assert.equal(observer.disconnected, false);
        charWidth = 12;
        lineHeight = 24;
        column = 3;
        config.get("editor.fontFamily")();
        config.get("editor.fontSize")();
        assert.equal(readers.length, 1);
        readers.shift()();
        assert.equal(first.layout.position.charWidth, 10);
        assert.equal(second.layout.position.charWidth, 12);
        assert.equal(second.layout.position.lineLength, 36);
        assert.ok(dataUpdates === 0);

        width = 500;
        observer.callback([]);
        const lateRead = readers.shift();
        second.destroy();
        assert.equal(observer.disconnected, true);
        assert.deepEqual(
          released.sort(),
          ["editor.fontFamily", "editor.fontSize", "editor.lineHeight"].sort(),
        );
        lateRead();
        observer.callback([]);
        assert.ok(readers.length === 0);
        assert.equal(second.layout.position.editorWidth, 400);
      } finally {
        try {
          markers?.clear();
          editor?.destroy();
        } finally {
          global.ResizeObserver = previous;
        }
      }
    });
  });
});
