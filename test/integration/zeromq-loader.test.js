const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

describe("the ZeroMQ loader", () => {
  it("returns the original module exports and restores the caller's TMP", () => {
    const { loadZeroMQ } = require("../../lib/transport/zeromq-loader");
    const previous = process.env.TMP;
    const exports = loadZeroMQ();
    assert.equal(exports, require("zeromq"));
    assert.equal(loadZeroMQ(), exports);
    assert.equal(process.env.TMP, previous);
  });
});
