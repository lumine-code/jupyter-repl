const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("canonical output event reduction", () => {
  let reduceOutputEvents;
  beforeEach(() => {
    ({ reduceOutputEvents } = require("../../lib/output/output-utils"));
  });

  it("keeps a deferred clear until the next output and preserves input records", () => {
    const events = [
      Object.freeze({ output_type: "stream", name: "stdout", text: "old" }),
      Object.freeze({ output_type: "clear_output", wait: true }),
    ];
    assert.equal(reduceOutputEvents(events)[0].text, "old");
    events.push(Object.freeze({ output_type: "stream", name: "stdout", text: "new" }));
    assert.deepEqual(
      reduceOutputEvents(events).map((output) => output.text),
      ["new"],
    );
    assert.equal(events[0].text, "old");
  });

  it("updates every matching display in one run without appending an update record", () => {
    const display = Object.freeze({
      output_type: "display_data",
      data: Object.freeze({ "text/plain": "before" }),
      transient: { display_id: "shared" },
    });
    const result = reduceOutputEvents([
      display,
      display,
      {
        output_type: "update_display_data",
        data: { "text/plain": "after" },
        transient: { display_id: "shared" },
      },
    ]);
    assert.equal(result.length, 2);
    assert.deepEqual(
      result.map((output) => output.data["text/plain"]),
      ["after", "after"],
    );
    assert.equal(display.data["text/plain"], "before");
  });

  it("merges streams across arbitrary chunk boundaries and clears immediately", () => {
    const result = reduceOutputEvents([
      { output_type: "stream", name: "stdout", text: "discard" },
      { output_type: "clear_output", wait: false },
      { output_type: "stream", name: "stdout", text: "abcdef\r" },
      { output_type: "stream", name: "stdout", text: "12" },
      { output_type: "stream", name: "stdout", text: "3\nnext" },
    ]);
    assert.equal(result.length, 1);
    assert.equal(result[0].text, "123def\nnext");
  });

  it("only touches matching displays and forgets cleared records", () => {
    const { createOutputAccumulator } = require("../../lib/output/output-utils");
    const run = createOutputAccumulator();
    const record = (id, value, type = "display_data") => ({
      output_type: type,
      transient: { display_id: id },
      data: { "text/plain": value },
    });
    run.append(record("plot", "initial"));
    const plot = run.outputs[0];
    for (let i = 0; i < 1000; i++) run.append(record(String(i), "other"));
    let probes = 0;
    for (const output of run.outputs.slice(1)) {
      const transient = output.transient;
      Object.defineProperty(output, "transient", {
        get() {
          probes++;
          return transient;
        },
      });
    }
    run.append(record("plot", "current", "update_display_data"));
    assert.equal(plot.data["text/plain"], "current");
    assert.equal(probes, 0);
    run.append({ output_type: "clear_output", wait: true });
    run.append(record("plot", "next"));
    run.append(record("plot", "latest", "update_display_data"));
    assert.equal(plot.data["text/plain"], "current");
    assert.equal(run.outputs[0].data["text/plain"], "latest");
    const current = run.outputs[0];
    run.append({ output_type: "clear_output", wait: false });
    run.append(record("plot", "late", "update_display_data"));
    assert.equal(current.data["text/plain"], "latest");
    assert.equal(run.outputs.length, 0);
  });

  it("preserves terminal overwrite semantics across bulk, CRLF and split writes", () => {
    const { escapeCarriageReturn } = require("../../lib/output/stream-text");
    const text = "before\rOK\r\n" + "next line\n".repeat(200) + "abcdef\r12\r\nend\rZ";
    for (const size of [1, 2, 17, 256, text.length]) {
      const events = [];
      for (let start = 0; start < text.length; start += size) {
        events.push({
          output_type: "stream",
          name: "stdout",
          text: text.slice(start, start + size),
        });
      }
      assert.equal(reduceOutputEvents(events)[0].text, escapeCarriageReturn(text));
    }
  });
});
