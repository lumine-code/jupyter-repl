const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const etch = require("@lumine-code/etch");
const OutputStore = require("../../lib/store/output");
const ResultViewComponent = require("../../lib/components/result-view/result-view");
const ScrollList = require("../../lib/components/result-view/list");

function stream(text) {
  return { output_type: "stream", name: "stdout", text };
}

function setAutoScroll(t, value) {
  const getConfig = lumine.config.get.bind(lumine.config);
  t.mock.method(lumine.config, "get", (keyPath, ...args) =>
    keyPath === "jupyter-repl.autoScroll" ? value : getConfig(keyPath, ...args),
  );
}

function setScrollMetrics(element) {
  Object.defineProperties(element, {
    clientHeight: { configurable: true, value: 100 },
    scrollHeight: { configurable: true, value: 200, writable: true },
    scrollTop: { configurable: true, value: 0, writable: true },
  });
}

for (const surface of ["result bubble", "dock output"]) {
  describe(`following output in the ${surface}`, () => {
    let component, scroller, appendOutput, afterRender;

    beforeEach(() => {
      if (surface === "result bubble") {
        const store = new OutputStore();
        store.appendOutput(stream("first\n"));
        component = new ResultViewComponent({ store, editor: null, showResult: true });
        scroller = component.refs.display;
        appendOutput = () => store.appendOutput(stream("next\n"));
        afterRender = () => component.afterRender();
      } else {
        const outputs = [stream("first\n")];
        component = new ScrollList({ outputs });
        scroller = component.element;
        appendOutput = () => {
          outputs.push(stream("next\n"));
          component.update({ outputs });
        };
        afterRender = () => component.readAfterUpdate();
      }
      setScrollMetrics(scroller);
    });

    afterEach(() => {
      component?.destroy();
      component = null;
    });

    function renderOutput(height) {
      appendOutput();
      scroller.scrollHeight = height;
      etch.updateSync(component);
      // The spec runner freezes the frame clock, so run the layout hook
      // explicitly, as the result-view specs do.
      afterRender();
    }

    function scrollTo(top) {
      scroller.scrollTop = top;
      scroller.dispatchEvent(new Event("scroll"));
    }

    it("follows appended output, pauses while reading earlier output, and resumes at the bottom", (t) => {
      setAutoScroll(t, true);
      afterRender();
      assert.equal(scroller.scrollTop, 100);

      renderOutput(300);
      assert.equal(scroller.scrollTop, 200);

      scrollTo(25);
      renderOutput(400);
      assert.equal(scroller.scrollTop, 25);
      renderOutput(500);
      assert.equal(scroller.scrollTop, 25);

      scrollTo(400);
      renderOutput(600);
      assert.equal(scroller.scrollTop, 500);
    });

    it("treats a fractional bottom offset as following", (t) => {
      setAutoScroll(t, true);
      scrollTo(99.5);

      renderOutput(300);

      assert.equal(scroller.scrollTop, 200);
    });

    it("keeps following when an asynchronous result grows before a queued follow scroll arrives", (t) => {
      setAutoScroll(t, true);
      afterRender();
      assert.equal(scroller.scrollTop, 100);

      // An embedded widget or iframe grows outside the output patch, before
      // the browser delivers the scroll event queued by that patch.
      scroller.scrollHeight = 300;
      scroller.dispatchEvent(new Event("scroll"));
      renderOutput(400);

      assert.equal(scroller.scrollTop, 300);
    });

    it("recognizes the latest offset when several follow writes share one scroll event", (t) => {
      setAutoScroll(t, true);
      afterRender();
      renderOutput(300);
      renderOutput(400);
      assert.equal(scroller.scrollTop, 300);

      scroller.scrollHeight = 500;
      scroller.dispatchEvent(new Event("scroll"));
      renderOutput(600);

      assert.equal(scroller.scrollTop, 500);
    });

    it("pauses for a user scroll before the queued follow event and resumes at the bottom", (t) => {
      setAutoScroll(t, true);
      afterRender();
      scroller.scrollHeight = 300;

      // The queued event now observes the user's offset rather than the
      // commanded one, so it must pause even though a follow write is pending.
      scrollTo(50);
      renderOutput(400);
      assert.equal(scroller.scrollTop, 50);

      scrollTo(300);
      renderOutput(500);
      assert.equal(scroller.scrollTop, 400);
    });

    for (const delivered of [false, true]) {
      it(`respects an upward move before its event with the follow event ${delivered ? "delivered" : "pending"}`, (t) => {
        setAutoScroll(t, true);
        afterRender();
        assert.equal(scroller.scrollTop, 100);
        if (delivered) scroller.dispatchEvent(new Event("scroll"));

        // A wheel or thumb move has reached the port, but the next output
        // patch runs before Chromium dispatches its scroll notification.
        scroller.scrollTop = 25;
        renderOutput(300);
        assert.equal(scroller.scrollTop, 25);
        scroller.dispatchEvent(new Event("scroll"));
        renderOutput(400);
        assert.equal(scroller.scrollTop, 25);
        scrollTo(300);
        renderOutput(500);
        assert.equal(scroller.scrollTop, 400);
      });
    }

    it("keeps following a clamped bottom through a shrink and a subsequent append", (t) => {
      setAutoScroll(t, true);
      afterRender();
      assert.equal(scroller.scrollTop, 100);
      scroller.scrollTop = 24.5;
      renderOutput(125);
      renderOutput(400);
      assert.equal(scroller.scrollTop, 300);
      scroller.scrollTop = 0;
      renderOutput(100);
      renderOutput(500);
      assert.equal(scroller.scrollTop, 400);
    });

    it("ignores zero layout and a late scroll event while paused in a hidden port", (t) => {
      setAutoScroll(t, true);
      afterRender();
      scrollTo(25);
      Object.defineProperty(scroller, "clientHeight", { value: 0 });
      scroller.scrollHeight = 0;
      scrollTo(0);
      afterRender();
      Object.defineProperty(scroller, "clientHeight", { value: 100 });
      scroller.scrollTop = 25;
      renderOutput(400);
      assert.equal(scroller.scrollTop, 25);
    });

    it("preserves the scroll position when autoscroll is disabled", (t) => {
      setAutoScroll(t, false);
      scrollTo(100);

      renderOutput(300);

      assert.equal(scroller.scrollTop, 100);
    });

    it("removes the scroll listener when destroyed", (t) => {
      const remove = t.mock.method(scroller, "removeEventListener");
      const listener = component.outputScroll.onScroll;

      component.destroy();
      component = null;

      globalThis.assertCalledWith(remove, "scroll", listener);
    });
  });
}

it("keeps the dock page when a user scroll precedes a new row and its own event", (t) => {
  setAutoScroll(t, true);
  const outputs = Array.from({ length: 60 }, (_, _id) => ({ ...stream(String(_id)), _id }));
  const list = new ScrollList({ outputs });
  t.after(() => list.destroy());
  const port = list.element;
  setScrollMetrics(port);
  list.readAfterUpdate();
  assert.equal(port.scrollTop, 100);
  const first = port.querySelector(".scroll-list-item");
  port.scrollTop = 25;
  outputs.push({ ...stream("60"), _id: 60 });
  list.update({ outputs });
  etch.updateSync(list);
  list.readAfterUpdate();
  assert.ok(first === port.querySelector(".scroll-list-item"), "Keep the first visible output");
  assert.equal(port.scrollTop, 25);
  port.dispatchEvent(new Event("scroll"));
  list.showLatest();
  etch.updateSync(list);
  list.readAfterUpdate();
  assert.equal(port.scrollTop, 100);
  assert.equal(port.lastElementChild.textContent, "60");
});

it("follows Latest and a new dock source independently of the previous bottom", (t) => {
  setAutoScroll(t, true);
  const outputs = Array.from({ length: 60 }, (_, _id) => ({ ...stream(String(_id)), _id }));
  const list = new ScrollList({ outputs });
  t.after(() => list.destroy());
  const port = list.element;
  setScrollMetrics(port);
  list.readAfterUpdate();
  assert.equal(port.scrollTop, 100);
  list.showOlder();
  etch.updateSync(list);
  list.readAfterUpdate();
  assert.equal(port.scrollTop, 0);
  list.showLatest();
  etch.updateSync(list);
  list.readAfterUpdate();
  assert.equal(port.scrollTop, 100);
  port.scrollTop = 0;
  list.update({ source: {}, outputs });
  etch.updateSync(list);
  list.readAfterUpdate();
  assert.equal(port.scrollTop, 100);

  // A queued page reset from the old source must not win on the new one.
  list.showOlder();
  list.update({ source: {}, outputs: [stream("new")] });
  etch.updateSync(list);
  list.readAfterUpdate();
  assert.equal(port.scrollTop, 100);
});
