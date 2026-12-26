const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

// The settings schema lives in package.json's `configSchema` rather than being
// exported as `config` from main.js, so the editor can show and default the
// settings without activating the package. These specs guard that move: the
// schema has to stay well-formed, and it has to keep covering every setting the
// source actually reads.
describe("jupyter-repl configSchema", () => {
  const packageRoot = path.resolve(__dirname, "../..");
  let configSchema;

  beforeEach(() => {
    configSchema = JSON.parse(
      fs.readFileSync(path.join(packageRoot, "package.json"), "utf8"),
    ).configSchema;
  });

  it("is declared in package.json", () => {
    assert.notEqual(configSchema, undefined);
    assert.ok(Object.keys(configSchema).length > 0);
  });

  it("is not also exported from main.js", () => {
    // Two sources of truth would silently diverge; package.json is the one the
    // editor reads before activation.
    const main = require("../../lib/main");
    assert.equal(main.config, undefined);
  });

  it("gives every setting a type and a title", () => {
    for (const [key, entry] of Object.entries(configSchema)) {
      assert.notEqual(entry.type, undefined, `${key} is missing a type`);
      assert.notEqual(entry.title, undefined, `${key} is missing a title`);
    }
  });

  it("gives every setting a default matching its declared type", () => {
    const matches = {
      boolean: (value) => typeof value === "boolean",
      string: (value) => typeof value === "string",
      integer: (value) => Number.isInteger(value),
      number: (value) => typeof value === "number",
      array: (value) => Array.isArray(value),
      object: (value) => value !== null && typeof value === "object",
    };

    for (const [key, entry] of Object.entries(configSchema)) {
      if (entry.properties) continue;
      assert.notEqual(entry.default, undefined, `${key} is missing a default`);
      assert.equal(
        matches[entry.type](entry.default),
        true,
        `${key} default ${JSON.stringify(entry.default)} is not a ${entry.type}`,
      );
    }
  });

  it("keeps every enum default among its own choices", () => {
    for (const [key, entry] of Object.entries(configSchema)) {
      if (!entry.enum) continue;
      const values = entry.enum.map((choice) =>
        choice !== null && typeof choice === "object" ? choice.value : choice,
      );
      assert.ok(values.includes(entry.default), `${key} default is not one of its enum values`);
    }
  });

  it("leaves the settings unordered", () => {
    // Lumine lays the settings out on its own; an `order` key here would only
    // go stale as entries come and go.
    for (const [key, entry] of Object.entries(configSchema)) {
      assert.equal(entry.order, undefined, `${key} still declares an order`);
    }
  });

  it("declares every setting the source reads", () => {
    // `gateways` is deliberately absent: it is the legacy string setting that
    // config.js migrates into gateways.json and then unsets.
    const migratedAway = new Set(["gateways"]);
    const read = new Set();

    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.name.endsWith(".js")) {
          const source = fs.readFileSync(full, "utf8");
          const pattern =
            /lumine\.config\.(?:get|set|observe|onDidChange|unset)\(\s*["'`]jupyter-repl\.([\w]+)/g;
          for (const match of source.matchAll(pattern)) {
            read.add(match[1]);
          }
        }
      }
    };
    walk(path.join(packageRoot, "lib"));

    assert.ok(read.size > 0);
    const undeclared = [...read].filter((key) => !migratedAway.has(key) && !configSchema[key]);
    assert.deepEqual(undeclared, []);
  });
});
