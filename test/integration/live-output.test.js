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

function styledRuns(root) {
  const runs = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const style = node.parentElement.style.cssText;
    if (runs.at(-1)?.style === style) runs.at(-1).text += node.data;
    else runs.push({ text: node.data, style });
  }
  return runs;
}

it("preserves ANSI state, split controls and rewritten lines across cached text", (t) => {
  const etch = current("@lumine-code/etch");
  const { renderStreamText } = current("./lib/components/output");
  const { store, root, flush } = mount(t, "history", stream("start\n".repeat(400)));
  const parts = [
    "\x1b[31;1mone\n".repeat(220),
    "still red and bold\n\x1b[39mstill bold\n",
    "\x1b[0mnormal\n".repeat(230),
    "\x1b[48;2;1;2;3mbackground\n".repeat(120),
    ..."\x1b[38;5;160mred\x1b[7mreversed\x1b[27mend\x1b[m",
    "\n\x1b[32mprogress: 25%",
    "\r\x1b[34mreplaced",
    "\r",
    "next\n",
    "\x1b[2Kother\n",
  ];
  for (const part of parts) {
    store.appendOutput(stream(part));
    flush();
    const expected = etch.render(renderStreamText(store.outputs[0]));
    assert.deepEqual(styledRuns(root.querySelector("pre")), styledRuns(expected));
  }
});

it("retains completed runs and an earlier selection while only parsing the tail", (t) => {
  const prefix = "\x1b[31mred\x1b[0m: one line of output\n".repeat(800);
  const { store, root, flush } = mount(t, "history", stream(prefix));
  const pre = root.querySelector("pre");
  const first = pre.querySelector("span[style]").firstChild;
  const selection = document.getSelection();
  t.after(() => selection.removeAllRanges());
  selection.setBaseAndExtent(first, 3, first, 0);
  const parse = t.mock.method(current("anser").prototype, "ansiToJson");
  for (let i = 0; i < 20; i++) {
    store.appendOutput(stream("\r\x1b[33mstep " + i + "\x1b[0m"));
    flush();
  }
  const work = parse.mock.calls.reduce((sum, call) => sum + call.arguments[0].length, 0);
  assert.ok(work < prefix.length * 2, "Do not reparse the whole log for each progress message");
  assert.ok(first === pre.querySelector("span[style]").firstChild, "Keep the first styled run");
  assert.ok(
    selection.anchorNode === first && selection.focusNode === first,
    "Retain both endpoints",
  );
  assert.equal(selection.anchorOffset, 3);
  assert.equal(selection.focusOffset, 0);
  assert.equal(selection.toString(), "red");
  assert.ok(pre.textContent.endsWith("step 19"));
});

it("keeps line boundaries intact for copy, reversed selection and browser find", async (t) => {
  const first = "x".repeat(2050) + " BEFORE\n";
  const { store, root, view, flush } = mount(t, "result-view", stream(first));
  view.layout.updatePosition({ editorWidth: 700, lineLength: 0, charWidth: 8, lineHeight: 18 });
  store.appendOutput(stream("AFTER\n\nlast line"));
  flush();
  const pre = root.querySelector("pre");
  const expected = first + "AFTER\n\nlast line";
  assert.ok(pre.clientWidth > 0 && pre.clientHeight > 0, "Provide visible text for selection");
  assert.equal(pre.textContent, expected);
  assert.equal(pre.innerText, expected);
  const selection = document.getSelection();
  t.after(() => selection.removeAllRanges());
  const walker = document.createTreeWalker(pre, NodeFilter.SHOW_TEXT);
  const start = walker.nextNode();
  const end = walker.nextNode();
  assert.ok(end, "The query must cross a cached chunk boundary");
  selection.setBaseAndExtent(end, 5, start, first.length - 7);
  assert.equal(selection.toString(), "BEFORE\nAFTER");
  selection.removeAllRanges();
  assert.equal(window.find("BEFORE\nAFTER", true, false, true), true);
  assert.ok(pre.contains(selection.anchorNode), "Find must land in the live result");
  const copy = t.mock.method(lumine.clipboard, "write", () => {});
  await current("./lib/components/result-view/output-actions").copyToClipboard(root, store.outputs);
  globalThis.assertCalledWith(copy, expected);
});

it("resumes a covered editor's stream on the first visible frame", async (t) => {
  const pkg = await lumine.packages.activatePackage("language-text");
  await pkg.resourceLoadPromise;
  const workspace = lumine.workspace.getElement();
  globalThis.attachToDOM(workspace);
  const previous = workspace.style.cssText;
  workspace.style.cssText = "width: 800px; height: 600px;";
  t.after(() => {
    workspace.style.cssText = previous;
  });
  const editor = await lumine.workspace.open();
  editor.setText("first\nsecond\nthird\n");
  const markers = new (current("./lib/store/markers"))();
  const View = current("./lib/components/result-view");
  const result = new View(markers, editor, 1, true);
  t.after(() => {
    markers.destroy();
    editor.destroy();
  });
  const append = (text) => result.outputStore.appendOutput(stream(text));
  append("one\ntwo\n");
  await globalThis.waitForFrames(
    () => editor.element.isVisible() && result.element.querySelector("pre")?.offsetHeight > 0,
    { description: "visible multiline output" },
  );
  const pre = result.element.querySelector("pre");
  const pane = lumine.workspace.paneForItem(editor);
  const other = await lumine.workspace.open();
  t.after(() => other.destroy());
  await globalThis.waitForFrames(() => !editor.element.isVisible(), {
    description: "covered source editor",
  });
  assert.equal(editor.element.isConnected, true);
  const render = t.mock.method(result.component, "render");
  for (let i = 0; i < 3; i++) {
    append("more\n");
    await new Promise(requestAnimationFrame);
  }
  assert.equal(render.mock.callCount(), 0);
  assert.equal(pre.textContent, "one\ntwo\n");
  pane.activateItem(editor);
  await new Promise(requestAnimationFrame);
  assert.equal(editor.element.isVisible(), true);
  assert.ok(result.element.querySelector("pre") === pre, "Keep the existing stream");
  assert.equal(pre.textContent, "one\ntwo\nmore\nmore\nmore\n");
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
