const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

// The package is migrating off the `/** @babel */` pragma onto plain
// CommonJS. During the migration both formats coexist, and the seam between
// them is silent: nothing type-checks a `require`, so a module that exports its
// class as `module.exports` but is read as `.default` just yields `undefined`
// and fails much later. These specs pin the two rules that seam depends on.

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
  it("keeps the pragma only on files that still need Babel", () => {
    const offenders = [];
    eachLibFile((full, rel) => {
      const source = fs.readFileSync(full, "utf8");
      if (!isBabel(source)) {
        return;
      }
      // JSX and the mobx `@observer` decorator are the only things left that
      // Babel is carrying. A pragma without either is dead weight.
      const needsBabel = /@jsx\s|["']react["']|["']mobx-react["']|^\s*@observer/m.test(source);
      if (!needsBabel) {
        offenders.push(rel);
      }
    });
    assert.deepEqual(offenders, []);
  });

  it("requires etch in every .jsx file that contains a tag", () => {
    // The JSX factory is `etch.dom` (lumine/src/babel.config.js), so a tag
    // compiles to a reference to `etch` that never appears in the source.
    // eslint therefore cannot see it missing, and the file throws
    // "etch is not defined" only when something finally renders it.
    const offenders = [];
    eachLibFile((full, rel) => {
      if (!rel.endsWith(".jsx")) {
        return;
      }
      const source = fs.readFileSync(full, "utf8");
      const hasTag = /<[A-Za-z][\w.-]*[\s/>]|<>/.test(source);
      const requiresEtch = /require\(\s*["']@lumine-code\/etch["']\s*\)/.test(source);
      if (hasTag && !requiresEtch) {
        offenders.push(rel);
      }
    });
    assert.deepEqual(offenders, []);
  });

  it("uses only classes as JSX tags", () => {
    // Etch calls a function tag with `new` and takes `.element` off the result,
    // so a plain function used as a tag renders `undefined` and the patch dies
    // with "appendChild: parameter 1 is not of type 'Node'" — far from the
    // component at fault, and only on the branch that renders it. A stateless
    // renderer has to be called, not spelled as a tag.
    const offenders = [];
    eachLibFile((full, rel) => {
      if (!rel.endsWith(".jsx")) {
        return;
      }
      const source = fs.readFileSync(full, "utf8");
      const tags = new Set(
        [...source.matchAll(/<([A-Z][A-Za-z0-9_]*)[\s/>]/g)].map((match) => match[1]),
      );
      for (const tag of tags) {
        // Imported components are checked where they are defined.
        const declaredHere = new RegExp(`^(class|function)\\s+${tag}\\b`, "m").test(source);
        const isFunction = new RegExp(`^function\\s+${tag}\\b`, "m").test(source);
        if (declaredHere && isFunction) {
          offenders.push(`${rel}: <${tag}> is a function, not a class`);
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
