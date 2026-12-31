const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { wrap } = require("node:module");
const { Script } = require("node:vm");

const LIB = path.join(__dirname, "../..", "lib");

function eachLibFile(visit) {
  (function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (/\.jsx?$/.test(entry.name)) {
        visit(full, path.relative(LIB, full).split(path.sep).join("/"));
      }
    }
  })(LIB);
}

function isBabel(source) {
  return source.startsWith("/** @babel */");
}

describe("module format", () => {
  it("parses the package's own CommonJS modules without the editor compiler", () => {
    eachLibFile((full, rel) => {
      if (rel.startsWith("vendor/")) return;
      const source = fs.readFileSync(full, "utf8");
      assert.equal(path.extname(rel), ".js", rel);
      assert.ok(!isBabel(source), rel);
      assert.doesNotThrow(() => new Script(wrap(source), { filename: rel }));
    });
  });

  it("loads the Etch factory in every module that builds views", () => {
    const offenders = [];
    eachLibFile((full, rel) => {
      if (rel.startsWith("vendor/")) return;
      const source = fs.readFileSync(full, "utf8");
      const hasTag = /\bdom\s*\(/.test(source);
      const requiresEtch = /require\(\s*["']@lumine-code\/etch["']\s*\)/.test(source);
      if (hasTag && !requiresEtch) {
        offenders.push(rel);
      }
    });
    assert.deepEqual(offenders, []);
  });

  it("uses classes for Etch component tags", () => {
    // Etch constructs component tags with new and reads their element.
    // A stateless renderer has to be called directly.
    const offenders = [];
    eachLibFile((full, rel) => {
      if (rel.startsWith("vendor/")) return;
      const source = fs.readFileSync(full, "utf8");
      const tags = new Set(
        [...source.matchAll(/\bdom\(\s*([A-Z][A-Za-z0-9_]*)\s*[,)]/g)].map((match) => match[1]),
      );
      for (const tag of tags) {
        // Imported components are checked where they are defined.
        const isFunction = new RegExp(`^function\\s+${tag}\\b`, "m").test(source);
        if (isFunction) {
          offenders.push(`${rel} uses ${tag} as a constructor`);
        }
      }
    });
    assert.deepEqual(offenders, []);
  });

  it("has no CommonJS module reading a Babel default that is not there", () => {
    // `@lumine-code/babel-preset` runs with `addModuleExports: true` and
    // `addModuleExportsDefaultProperty: false`. A Babel module whose only
    // export is the default therefore exports it as `module.exports`, with no
    // `.default` property; one that also has named exports keeps `.default`.
    const shapes = new Map();
    eachLibFile((full, rel) => {
      const source = fs.readFileSync(full, "utf8");
      if (!isBabel(source)) {
        shapes.set(rel, "cjs");
        return;
      }
      const hasDefault = /^export\s+default[\s{]/m.test(source);
      const hasNamed =
        /^export\s+(class|function|const|let|var|async)\b/m.test(source) ||
        /^export\s*\{/m.test(source);
      shapes.set(rel, hasDefault && !hasNamed ? "default-is-module-exports" : "namespace");
    });

    const resolveFrom = (fromRel, spec) => {
      const base = path
        .join(path.dirname(fromRel), spec)
        .split(path.sep)
        .join("/")
        .replace(/^\.\//, "");
      for (const candidate of [`${base}.js`, `${base}.jsx`, `${base}/index.js`]) {
        if (shapes.has(candidate)) return candidate;
      }
      return null;
    };

    const offenders = [];
    eachLibFile((full, rel) => {
      const source = fs.readFileSync(full, "utf8");
      if (isBabel(source)) {
        return;
      }
      source.split(/\r?\n/).forEach((line, index) => {
        const match = line.match(/require\(\s*["'](\.[^"']+)["']\s*\)(\s*\.\s*default\b)?/);
        if (!match) return;
        const target = resolveFrom(rel, match[1]);
        if (!target) return;
        const readsDefault = Boolean(match[2]);
        const shape = shapes.get(target);
        if (shape === "default-is-module-exports" && readsDefault) {
          offenders.push(`${rel}:${index + 1} reads .default from ${target}, which has none`);
        }
        if (shape === "cjs" && readsDefault) {
          offenders.push(`${rel}:${index + 1} reads .default from CommonJS ${target}`);
        }
      });
    });
    assert.deepEqual(offenders, []);
  });
});
