const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { reduceOutputs, normalizeOutput } = require("../../lib/output/output-utils");
const { escapeCarriageReturn } = require("../../lib/output/ansi-utils");
const OutputStore = require("../../lib/store/output");

// Stream output arrives in as many pieces as the kernel and the socket happen to
// split it into, and `\r` rewrites the line it sits on — so what a chunk means
// depends on what came before it. Nothing covered any of this: every other spec
// calls `startNewRun()` between appends, which takes the push branch and never
// reaches the merge, and no spec anywhere asserted on a carriage return.
//
// The property that matters is that the rendered text depends on the *content*
// of the stream and not on where its chunk boundaries fall.

/** Feed `chunks` through `reduceOutputs` the way `OutputStore` does. */
function accumulate(chunks, name = "stdout") {
  const outputs = [];
  for (const text of chunks) {
    reduceOutputs(outputs, { output_type: "stream", name, text });
  }
  return outputs;
}

/** Split `text` into `count` roughly equal pieces. */
function intoChunks(text, count) {
  const size = Math.max(1, Math.ceil(text.length / count));
  const chunks = [];
  for (let i = 0; i < text.length; i += size) {
    chunks.push(text.slice(i, i + size));
  }
  return chunks.length > 0 ? chunks : [""];
}

describe("stream output accumulation", () => {
  for (const newRun of [false, true]) {
    it(`owns stream records independently across stores${newRun ? " in a new run" : ""}`, () => {
      const first = new OutputStore();
      const second = new OutputStore();
      if (newRun) {
        first.startNewRun();
        second.startNewRun();
      }
      const chunks = ["one ", "two ", "three"].map((text) =>
        Object.freeze({ output_type: "stream", name: "stdout", text }),
      );
      for (const message of chunks) {
        first.appendOutput(message);
        second.appendOutput(message);
      }

      assert.equal(first.outputs[0].text, "one two three");
      assert.equal(second.outputs[0].text, "one two three");
      assert.notEqual(first.outputs[0], second.outputs[0]);
      assert.deepEqual(
        chunks.map((message) => message.text),
        ["one ", "two ", "three"],
      );
      assert.equal(
        chunks.every((message) => message._id === undefined),
        true,
      );

      first.appendOutput({ output_type: "stream", name: "stdout", text: " four" });
      assert.equal(second.outputs[0].text, "one two three");
    });
  }

  it("preserves a copied stream's terminal cursor without changing its source", () => {
    const source = [];
    reduceOutputs(source, { output_type: "stream", name: "stdout", text: "tail\r" });
    const store = new OutputStore();
    store.appendOutput(source[0]);
    store.appendOutput({ output_type: "stream", name: "stdout", text: "X" });

    assert.equal(store.outputs[0].text, "Xail");
    assert.equal(source[0].text, "tail");
  });

  it("keeps rich payload identity and source context on each store's own record", () => {
    const OutputStore = require("../../lib/store/output");
    const {
      captureExecution,
      renderOptionsForOutput,
    } = require("../../lib/traceback/traceback-context");
    const kernel = {};
    const output = Object.freeze({
      output_type: "display_data",
      data: { "text/plain": "before" },
    });
    captureExecution(null, kernel, "value()", 0)(output);
    const first = new OutputStore();
    const second = new OutputStore();
    first.appendOutput(output);
    second.appendOutput(output);

    assert.notEqual(first.outputs[0], output);
    assert.notEqual(first.outputs[0], second.outputs[0]);
    assert.equal(first.outputs[0].data, output.data);
    assert.equal(renderOptionsForOutput(first.outputs[0]), renderOptionsForOutput(output));
    assert.equal(renderOptionsForOutput(second.outputs[0]).kernel, kernel);
    output.data["text/plain"] = "after";
    assert.equal(first.outputs[0].data["text/plain"], "after");
  });

  it("merges consecutive outputs from the same stream", () => {
    const outputs = accumulate(["one ", "two ", "three"]);

    assert.equal(outputs.length, 1);
    assert.equal(outputs[0].text, "one two three");
  });

  it("merges interleaved stdout and stderr into their own outputs", () => {
    const outputs = [];
    const append = (name, text) => reduceOutputs(outputs, { output_type: "stream", name, text });

    append("stdout", "out one ");
    append("stderr", "err one ");
    append("stdout", "out two");
    append("stderr", "err two");

    assert.equal(outputs.length, 2);
    assert.equal(outputs[0].text, "out one out two");
    assert.equal(outputs[1].text, "err one err two");
  });

  it("keeps a non-stream output as its own entry", () => {
    const outputs = accumulate(["text "]);
    reduceOutputs(outputs, { output_type: "execute_result", data: { "text/plain": "42" } });
    reduceOutputs(outputs, { output_type: "stream", name: "stdout", text: "after" });

    assert.equal(outputs.length, 3);
    assert.equal(outputs[0].text, "text ");
    assert.equal(outputs[2].text, "after");
  });

  it("never merges stdout or stderr into a previous execution", () => {
    const store = new OutputStore();
    store.appendOutput({ output_type: "stream", name: "stdout", text: "old run\n" });
    store.startNewRun();
    store.appendOutput({ output_type: "stream", name: "stderr", text: "new warning\n" });
    store.appendOutput({ output_type: "stream", name: "stdout", text: "new result\n" });
    store.appendOutput({ output_type: "stream", name: "stderr", text: "more warnings\n" });

    assert.deepEqual(
      store.outputs.map((output) => output.text),
      ["old run\n", "new warning\nmore warnings\n", "new result\n"],
    );

    store.appendOutput({ output_type: "clear_output", wait: false });
    assert.deepEqual(
      store.outputs.map((output) => output.text),
      ["old run\n"],
    );
  });

  it("keeps a run boundary intact when the oldest history is trimmed", () => {
    const store = new OutputStore(3);
    store.appendOutput({ output_type: "display_data", data: { "text/plain": "first run" } });
    store.startNewRun();
    store.appendOutput({ output_type: "stream", name: "stdout", text: "second run\n" });
    store.startNewRun();
    store.appendOutput({ output_type: "stream", name: "stderr", text: "warning\n" });
    store.appendOutput({ output_type: "stream", name: "stdout", text: "third run\n" });

    assert.deepEqual(
      store.outputs.map((output) => output.text),
      ["second run\n", "warning\n", "third run\n"],
    );
    store.appendOutput({ output_type: "clear_output", wait: false });
    assert.deepEqual(
      store.outputs.map((output) => output.text),
      ["second run\n"],
    );
  });

  it("keeps interleaved dock runs separate when one defers clearing", () => {
    const store = new OutputStore(10, 4096);
    const first = store.startNewRun();
    const second = store.startNewRun();
    const append = (run, text) =>
      store.appendOutput({ output_type: "stream", name: "stdout", text }, run);
    append(first, "old");
    append(second, "keep");
    store.appendOutput({ output_type: "clear_output", wait: true }, first);
    append(second, " me");
    append(first, "replace");

    assert.deepEqual(
      store.getRunOutputs(first).map((output) => output.text),
      ["replace"],
    );
    assert.deepEqual(
      store.getRunOutputs(second).map((output) => output.text),
      ["keep me"],
    );
  });

  it("evicts old dock outputs by weight even while under the entry limit", () => {
    const store = new OutputStore(10, 1600);
    const append = () =>
      store.appendOutput({ output_type: "display_data", data: { "text/plain": "x".repeat(500) } });
    append();
    append();

    assert.equal(store.outputs.length, 1);
    assert.equal(store.outputs[0]._id, 2);
    assert.ok(store.retainedBytes <= 1600);
    store.clear();
    assert.equal(store.retainedBytes, 0);
  });

  it("updates every matching display in the owning run without moving the history slider", () => {
    const store = OutputStore.forDock();
    const a = store.startNewRun();
    const b = store.startNewRun();
    const display = (text, output_type = "display_data") => ({
      output_type,
      transient: { display_id: "shared" },
      data: { "text/plain": text },
      metadata: { title: text },
    });
    store.appendOutput(display("A1"), a);
    store.appendOutput(display("B"), b);
    store.appendOutput(display("A2"), a);
    store.setIndex(1);
    const ids = store.outputs.map((entry) => entry._id);
    const before = store.retainedBytes;
    const snapshots = [];
    store.onDidUpdate(() => snapshots.push(store.outputs.map((entry) => entry.data["text/plain"])));
    store.appendOutput(display("updated", "update_display_data"), a);
    assert.deepEqual(snapshots, [["updated", "B", "updated"]]);
    assert.deepEqual(
      store.outputs.map((entry) => entry._id),
      ids,
    );
    assert.equal(store.outputs[2].metadata.title, "updated");
    assert.equal(store.index, 1);
    assert.ok(store.retainedBytes > before);
    store.appendOutput({ output_type: "clear_output" }, a);
    store.appendOutput(display("retired", "update_display_data"), a);
    assert.deepEqual(snapshots.at(-1), ["B"]);
    assert.equal(snapshots.length, 2);
    store.appendOutput({ output_type: "clear_output" }, b);
    assert.equal(store.retainedBytes, 0);
  });

  it("reconciles display updates with both dock limits and releases evicted rows", () => {
    const store = new OutputStore(2, 1600);
    const send = (id, length, output_type = "display_data") =>
      store.appendOutput({
        output_type,
        transient: { display_id: id },
        data: { "text/plain": "x".repeat(length) },
      });
    send("old", 1);
    const old = store.outputs[0];
    send("middle", 100);
    send("current", 1);
    const current = store.outputs.at(-1);
    send("old", 5, "update_display_data");
    assert.equal(old.data["text/plain"], "x");
    assert.equal(store.outputs.length, 2);
    send("current", 550, "update_display_data");
    assert.equal(store.outputs.length, 1);
    assert.ok(store.outputs[store.index] === current, "Keep selection on the retained row");
    send("current", 2000, "update_display_data");
    assert.match(store.outputs[0].data["text/plain"], /dock history size limit/);
    assert.ok(store.retainedBytes <= 1600);
    send("current", 3, "update_display_data");
    assert.equal(store.outputs[0].data["text/plain"], "xxx");
    store.clear();
    send("current", 20, "update_display_data");
    assert.equal(store.outputs.length, 0);
    assert.equal(store.retainedBytes, 0);
  });

  it("releases the payload of a stream that alone exceeds the dock budget", () => {
    const store = new OutputStore(10, 1600);
    const append = (text) => store.appendOutput({ output_type: "stream", name: "stdout", text });
    append("x".repeat(500));
    append("y".repeat(500));
    append("z".repeat(500));

    assert.equal(store.outputs.length, 1);
    assert.ok(store.outputs[0].text.includes("dock history size limit"));
    assert.ok(store.retainedBytes < 1600);
  });
});

describe("notebook output normalization", () => {
  it("joins textual MIME lines while preserving structured JSON arrays and primitives", () => {
    const array = [{ value: 1 }, { value: 2 }];
    const output = {
      output_type: "display_data",
      data: {
        "text/plain": ["one\n", "two"],
        "image/png": ["AA", "BB"],
        "application/json": array,
        "application/vnd.example+json": false,
        "application/vnd.example.json": 0,
      },
    };

    const normalized = normalizeOutput(output);
    assert.equal(normalized.data["text/plain"], "one\ntwo");
    assert.equal(normalized.data["image/png"], "AABB");
    assert.equal(normalized.data["application/json"], array);
    assert.equal(normalized.data["application/vnd.example+json"], false);
    assert.equal(normalized.data["application/vnd.example.json"], 0);
    assert.deepEqual(output.data["text/plain"], ["one\n", "two"]);
  });
});

describe("carriage returns in stream output", () => {
  // Each of these is a whole stream; the point is that no matter how it is cut
  // up on the way in, it must read the same on the way out.
  const corpora = [
    "loading...\rdone\nnext\n",
    "a\rb\rc\nd\re\n",
    "\r\r\rxyz\n\rq\rw\n",
    "plain\nlines\nonly\n",
    "tail\r",
    "\n\r\n\r",
    "p 1%\rp 50%\rp 100%\ndone\n",
    "\r",
    "abcdef\rXY\rZ\n",
    "\rlead\n",
    "mid\rdle\rx",
    "a\r\nb\r\n",
  ];

  it("renders the same text however the stream is chunked", () => {
    for (const corpus of corpora) {
      const whole = accumulate([corpus])[0].text;

      for (let count = 2; count <= 8; count++) {
        const chunks = intoChunks(corpus, count);
        assert.equal(accumulate(chunks)[0].text, whole);
      }
    }
  });

  it("agrees with escaping the whole stream at once", () => {
    for (const corpus of corpora) {
      for (let count = 1; count <= 8; count++) {
        assert.equal(accumulate(intoChunks(corpus, count))[0].text, escapeCarriageReturn(corpus));
      }
    }
  });

  it("applies a carriage return that arrives in a single chunk", () => {
    // The first chunk used to be stored verbatim, so a `\r` in an output that
    // never received a second chunk reached the DOM unapplied.
    assert.equal(accumulate(["loading...\rdone"])[0].text, "doneing...");
  });

  it("keeps the text of CRLF line endings", () => {
    // A trailing `\r` used to erase its line, so every line of CRLF output came
    // out blank.
    assert.equal(accumulate(["a\r\nb\r\n"])[0].text, "a\nb\n");
  });

  it("returns the cursor on a trailing carriage return rather than erasing", () => {
    assert.equal(accumulate(["tail\r"])[0].text, "tail");
    assert.equal(accumulate(["tail\r", "X"])[0].text, "Xail");
  });

  it("overwrites from the cursor when a write follows an earlier one", () => {
    assert.equal(accumulate(["abcdef\rXY"])[0].text, "XYcdef");
    assert.equal(accumulate(["abcdef\rXY", "Z"])[0].text, "XYZdef");
  });

  it("collapses a progress bar to the line it last wrote", () => {
    // The shape a tqdm-style bar produces: thousands of rewrites of one line.
    // Both the retained text and the work per chunk have to stay bounded.
    const chunks = [];
    for (let i = 0; i < 20000; i++) {
      chunks.push(`\r[${i}/20000]`);
    }
    const outputs = accumulate(chunks);

    assert.equal(outputs.length, 1);
    assert.equal(outputs[0].text, "[19999/20000]");
  });

  it("commits a progress bar when its line finally ends", () => {
    const outputs = accumulate(["\rworking 1%", "\rworking 99%", "\rdone\n", "after\n"]);

    // "done" overwrites only the first four columns, which is why a real
    // progress bar pads its line — the tail of the longer write survives.
    assert.equal(outputs[0].text, "doneing 99%\nafter\n");
  });
});
