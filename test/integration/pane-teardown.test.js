const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const BasePane = require("../../lib/panes/base-pane");

// A pane drops an item only when the item tells it so. Every path that ends a
// panel by calling `item.destroy()` rather than `pane.destroyItem(item)` — the
// deactivation disposable does exactly that — would otherwise leave the tab
// behind, holding an element that has already been emptied.

function newPane(config = {}) {
  return new BasePane({
    title: "Test",
    uri: "lumine://jupyter-repl/spec-pane",
    defaultLocation: "bottom",
    allowedLocations: ["bottom"],
    ...config,
  });
}

describe("BasePane teardown", () => {
  it("leaves no tab behind when destroyed directly", () => {
    const item = newPane();
    const pane = lumine.workspace.getBottomDock().getActivePane();
    pane.addItem(item);

    assert.ok(pane.getItems().includes(item));

    item.destroy();

    assert.ok(!pane.getItems().includes(item));
  });

  it("tears its component down exactly once", () => {
    let destroyed = 0;
    const item = newPane({
      component: { element: document.createElement("div"), destroy: () => destroyed++ },
    });

    item.destroy();
    item.destroy();

    assert.equal(destroyed, 1);
  });

  it("announces its destruction to a subscriber", () => {
    const item = newPane();
    let called = 0;
    item.onDidDestroy(() => called++);

    item.destroy();

    assert.equal(called, 1);
  });

  it("removes the tab and all subscriptions even when the view fails to clean up", (t) => {
    const fault = new Error("failed view cleanup");
    const onDispose = t.mock.fn();
    const item = newPane({
      component: {
        element: document.createElement("div"),
        destroy: () => {
          throw fault;
        },
      },
      onDispose,
    });
    const pane = lumine.workspace.getBottomDock().getActivePane();
    pane.addItem(item);
    assert.throws(
      () => item.destroy(),
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(fault),
    );
    assert.equal(item.isDestroyed(), true);
    assert.equal(pane.hasItem(item), false);
    assert.equal(item.emitter.disposed, true);
    item.destroy();
    assert.equal(onDispose.mock.callCount(), 1);
  });
});
