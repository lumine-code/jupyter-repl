const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { createRequire } = require("node:module");
const path = require("node:path");
const current = createRequire(path.join(__dirname, "../../package.json"));

function mount(t, surface, first) {
  const etch = current("@lumine-code/etch");
  const Store = current("./lib/store/output");
  const store = surface === "result-view" ? new Store() : Store.forDock();
  store.appendOutput(first);
  const Component = current("./lib/components/result-view/" + surface);
  const props = () => ({ store, outputs: store.outputs, source: store, showResult: true });
  const view = new Component(props());
  t.after(() => view.destroy());
  globalThis.attachToDOM(view.element);
  const flush = () => {
    if (surface === "list") view.update(props());
    etch.updateSync(view);
  };
  return { store, view, flush, root: view.element };
}

const stream = (text) => ({ output_type: "stream", name: "stdout", text });
const display = (data, output_type = "display_data") => ({
  output_type,
  transient: { display_id: "one" },
  data,
});

for (const surface of ["result-view", "history", "list"]) {
  describe("live output in " + surface, () => {
    it("keeps a truncated ANSI prefix until it is overwritten or the limit changes", async (t) => {
      const ansi = current("anser");
      const parse = t.mock.method(ansi, "ansiToJson");
      const get = lumine.config.get.bind(lumine.config);
      let limit = 8;
      t.mock.method(lumine.config, "get", (key, ...args) =>
        key === "jupyter-repl.outputMaxLength" ? limit : get(key, ...args),
      );
      const { store, root, flush } = mount(t, surface, stream("\x1b[31mred!"));
      const first = root.querySelector(".output-stream span");
      assert.equal(first.textContent, "red");
      for (let index = 0; index < 20; index++) {
        store.appendOutput(stream("x"));
        flush();
      }
      assert.equal(parse.mock.callCount(), 1);
      assert.ok(first === root.querySelector(".output-stream span"), "Retain the visible ANSI run");
      assert.ok(root.querySelector(".output-truncated"));
      store.appendOutput(stream("\r\x1b[32mnew"));
      flush();
      assert.equal(root.querySelector(".output-stream").textContent, "new");
      assert.equal(parse.mock.callCount(), 2);
      store.appendOutput(stream("\nprogress"));
      flush();
      const afterCommit = parse.mock.callCount();
      store.appendOutput(stream("\rnext"));
      flush();
      assert.equal(parse.mock.callCount(), afterCommit);
      const copy = t.mock.method(lumine.clipboard, "write", () => {});
      await current("./lib/components/result-view/output-actions").copyToClipboard(
        root,
        store.outputs,
      );
      const full = "new!" + "x".repeat(20) + "\nnextress";
      globalThis.assertCalledWith(copy, full);
      limit = 0;
      flush();
      assert.equal(root.querySelector(".output-stream").textContent, full);
      assert.equal(root.querySelector(".output-truncated"), null);
    });

    it("keeps the previous chart through deferred clears and swaps only when ready", async (t) => {
      const { runtime } = current("./lib/components/result-view/vega");
      const type = "application/vnd.vegalite.v6+json";
      const chart = (mark) => display({ [type]: { mark } });
      const pending = Promise.withResolvers();
      const finish = t.mock.fn();
      t.mock.method(runtime, "load", async () => (target, spec) => {
        target.textContent = spec.mark;
        return spec.mark === "bar" ? { finalize: finish } : pending.promise;
      });
      const { store, root, flush } = mount(t, surface, chart("bar"));
      const host = root.querySelector(".output-vega");
      await globalThis.waitForFrames(() => host.textContent === "bar", {
        description: "first chart",
      });
      const first = host.firstElementChild;
      const firstId = store.outputs[0]._id;
      store.appendOutput({ output_type: "clear_output", wait: true });
      flush();
      assert.ok(first === host.firstElementChild && first.isConnected, "Keep chart while waiting");
      store.appendOutput(chart("line"));
      flush();
      assert.notEqual(store.outputs[0]._id, firstId);
      assert.ok(host === root.querySelector(".output-vega"), "Reuse the chart renderer");
      await globalThis.waitForFrames(() => host.lastElementChild?.textContent === "line", {
        description: "staged replacement chart",
      });
      assert.equal(first.isConnected, true);
      assert.equal(getComputedStyle(first).visibility, "visible");
      assert.equal(finish.mock.callCount(), 0);
      pending.resolve({ finalize() {} });
      await globalThis.waitForFrames(() => host.textContent === "line", {
        description: "chart swap",
      });
      assert.equal(finish.mock.callCount(), 1);
      assert.equal(getComputedStyle(host.firstElementChild).visibility, "visible");
    });
  });
}

it("updates image actions in a non-final inline row while keeping the other row intact", (t) => {
  const { store, view, root, flush } = mount(t, "result-view", display({ "text/plain": "old" }));
  store.appendOutput(stream("other"));
  flush();
  const other = root.querySelector(".output-stream");
  for (const [data, hasImage] of [
    [{ "image/png": "AAAA" }, true],
    [{ "text/plain": "new" }, false],
  ]) {
    store.appendOutput(display(data, "update_display_data"));
    flush();
    view.afterRender();
    assert.equal(view.hasImage, hasImage);
    assert.ok(other === root.querySelector(".output-stream"), "Preserve the other row");
  }
  assert.equal(root.querySelector(".output-text").textContent, "new");
});
