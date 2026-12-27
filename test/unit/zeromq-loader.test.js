const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

describe("the scoped Windows ZeroMQ temporary directory", () => {
  let withZeroMQTemporaryDirectory, previousTMP, previousTEMP, directory;

  beforeEach((t) => {
    ({ withZeroMQTemporaryDirectory } = require("../../lib/transport/zeromq-loader"));
    previousTMP = process.env.TMP;
    previousTEMP = process.env.TEMP;
    const home = path.resolve("spec-home");
    t.mock.method(os, "homedir", () => home);
    directory = path.join(home, ".lumine", "cache", "zeromq-ipc");
    t.mock.method(fs, "mkdirSync", () => {});
  });

  afterEach(() => {
    if (previousTMP === undefined) delete process.env.TMP;
    else process.env.TMP = previousTMP;
    if (previousTEMP === undefined) delete process.env.TEMP;
    else process.env.TEMP = previousTEMP;
  });

  it("leaves the environment and filesystem alone on other platforms", () => {
    process.env.TMP = "original";
    const exports = {};
    assert.equal(
      withZeroMQTemporaryDirectory(() => {
        assert.equal(process.env.TMP, "original");
        return exports;
      }, "linux"),
      exports,
    );
    assert.equal(fs.mkdirSync.mock.callCount(), 0);
    assert.equal(process.env.TMP, "original");
  });

  for (const value of ["original", "", undefined]) {
    for (const fail of [false, true]) {
      it(`restores ${value === undefined ? "unset" : JSON.stringify(value)} TMP after ${fail ? "a failed" : "a successful"} load`, () => {
        if (value === undefined) delete process.env.TMP;
        else process.env.TMP = value;
        process.env.TEMP = "unchanged-temp";
        const exports = {};
        const load = () => {
          assert.equal(process.env.TMP, directory);
          assert.equal(process.env.TEMP, "unchanged-temp");
          if (fail) throw new Error("native load failed");
          return exports;
        };

        if (fail) {
          assert.throws(
            () => withZeroMQTemporaryDirectory(load, "win32"),
            (error) => error instanceof Error && error.message === "native load failed",
          );
        } else {
          assert.equal(withZeroMQTemporaryDirectory(load, "win32"), exports);
        }
        assert.ok(
          fs.mkdirSync.mock.calls.some((call) =>
            isDeepStrictEqual(call.arguments, [directory, { recursive: true }]),
          ),
        );
        assert.equal(process.env.TMP, value);
        assert.equal(process.env.TEMP, "unchanged-temp");
      });
    }
  }

  it("does not change the environment or invoke the loader when creating the cache fails", (t) => {
    process.env.TMP = "original";
    process.env.TEMP = "unchanged-temp";
    fs.mkdirSync.mock.mockImplementation(() => {
      throw new Error("cache directory unavailable");
    });
    const load = t.mock.fn();

    assert.throws(
      () => withZeroMQTemporaryDirectory(load, "win32"),
      (error) => error instanceof Error && error.message === "cache directory unavailable",
    );
    assert.equal(load.mock.callCount(), 0);
    assert.equal(process.env.TMP, "original");
    assert.equal(process.env.TEMP, "unchanged-temp");
  });
});
