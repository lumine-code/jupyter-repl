const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("fs");
const os = require("os");
const path = require("path");
const Config = require("../../lib/config");

// These specs cover the migration away from the `season`/CSON gateways file.
// The old code required `season` from the editor resourcePath (now scoped to
// @lumine-code/season, so the bare path no longer resolves) purely to read and
// write a CSON gateways file. Gateways are now stored as plain JSON.
describe("jupyter-repl gateways config", () => {
  let configDir;

  beforeEach((t) => {
    configDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "jupyter-repl-config-")));
    t.mock.method(
      lumine,
      "getConfigDirPath",
      (
        (value) => () =>
          value
      )(configDir),
    );
  });

  afterEach(() => {
    // Retries because Windows keeps a directory non-empty until the last handle on a child
    // closes, and `force` swallows only ENOENT.
    fs.rmSync(configDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it("stores the gateways file as JSON", () => {
    assert.equal(Config.getGatewaysPath(), path.join(configDir, "gateways.json"));
  });

  it("creates an empty gateways.json on first use", () => {
    const gatewaysPath = Config.getGatewaysPath();
    assert.equal(fs.existsSync(gatewaysPath), false);

    Config.ensureGatewaysFile(gatewaysPath);

    assert.equal(fs.existsSync(gatewaysPath), true);
    assert.deepEqual(JSON.parse(fs.readFileSync(gatewaysPath, "utf8")), []);
  });

  it("reads gateway objects from gateways.json", () => {
    const gateways = [{ name: "Local", baseUrl: "http://localhost:8888", token: "abc" }];
    fs.writeFileSync(Config.getGatewaysPath(), JSON.stringify(gateways));

    assert.deepEqual(Config.getGateways(), gateways);
    assert.deepEqual(Config.getJson("gateways"), gateways);
  });

  it("migrates the legacy gateways string setting into gateways.json", (t) => {
    const legacy = [{ name: "Legacy", baseUrl: "http://example.com" }];
    t.mock.method(lumine.config, "get", (key) =>
      key === "jupyter-repl.gateways" ? JSON.stringify(legacy) : undefined,
    );
    t.mock.method(lumine.config, "unset", () => {});

    Config.ensureGatewaysFile(Config.getGatewaysPath());

    assert.deepEqual(JSON.parse(fs.readFileSync(Config.getGatewaysPath(), "utf8")), legacy);
    assert.ok(
      lumine.config.unset.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, ["jupyter-repl.gateways"]),
      ),
    );
  });

  it("reports an error and returns the default when gateways.json is broken", (t) => {
    fs.writeFileSync(Config.getGatewaysPath(), "{ not valid json ");
    t.mock.method(lumine.notifications, "addError", () => {});

    assert.deepEqual(Config.getGateways(["fallback"]), ["fallback"]);
    assert.ok(lumine.notifications.addError.mock.callCount() > 0);
  });

  it("rejects a gateways.json that is not an array", (t) => {
    fs.writeFileSync(Config.getGatewaysPath(), JSON.stringify({ not: "an array" }));
    t.mock.method(lumine.notifications, "addError", () => {});

    assert.deepEqual(Config.getGateways([]), []);
    assert.ok(lumine.notifications.addError.mock.callCount() > 0);
  });

  it("preserves existing gateway options and never replaces an invalid file", () => {
    const file = Config.getGatewaysPath();
    const entry = { name: "one", options: { baseUrl: "http://localhost:8080/", custom: true } };
    fs.writeFileSync(file, JSON.stringify([entry]));
    Config.addGateway("two", "http://localhost:8081/");
    assert.deepEqual(Config.getGateways()[0], entry);
    assert.throws(() => Config.addGateway("two", "http://localhost:8081/"));
    fs.writeFileSync(file, "broken");
    assert.throws(() => Config.addGateway("three", "http://localhost:8082/"));
    assert.equal(fs.readFileSync(file, "utf8"), "broken");
  });

  it("loads config without the removed season module", () => {
    // Regression guard: importing and exercising config.js must not throw the
    // way the old `require(<resourcePath>/node_modules/season)` did in Lumine.
    assert.doesNotThrow(() => Config.getGateways());
  });
});
