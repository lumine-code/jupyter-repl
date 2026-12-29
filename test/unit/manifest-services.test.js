const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const manifest = require("../../package.json");

describe("the services this package declares", () => {
  it("still provides the kernel hub the extracted panels consume", () => {
    assert.equal(
      manifest.providedServices["jupyter.kernel"].versions["1.0.0"],
      "provideJupyterKernel",
    );
  });

  it("provides the output renderer the family renders with", () => {
    assert.equal(
      manifest.providedServices["jupyter.output"].versions["1.0.0"],
      "provideJupyterOutput",
    );
  });

  it("uses the editor's MathJax installation", () => {
    assert.equal(manifest.dependencies["@mathjax/src"], undefined);
    assert.equal(manifest.devDependencies["@mathjax/src"], undefined);
  });

  it("provides the execution pipeline the cell commands moved onto", () => {
    // Every jupyter-cells run command and jupyter-view's toolbar dispatch
    // through this; a typo here strands both packages silently.
    assert.equal(
      manifest.providedServices["jupyter.execution"].versions["1.0.0"],
      "provideJupyterExecution",
    );
    // The breakpoints service retired with the cell layer; the model is
    // jupyter-cells' to provide, under jupyter.cells.
    assert.equal(manifest.providedServices["jupyter.breakpoints"], undefined);
    assert.equal(
      manifest.consumedServices["jupyter.cells"].versions["^1.0.0"],
      "consumeJupyterCells",
    );
  });

  it("keeps service registration declarative and activation logic in JavaScript", () => {
    assert.equal(manifest.providedServices["mcp.tools"].versions["1.0.0"], "provideMcpTools");
    assert.equal(
      manifest.consumedServices["jupyter.notebook"].versions["^1.0.0"],
      "consumeJupyterNotebook",
    );
  });
});

describe("the output scroll setting", () => {
  it("keeps scroll chaining off by default", () => {
    assert.deepEqual(manifest.configSchema.outputScrollChaining, {
      title: "Enable output scroll chaining",
      description: "If enabled, scrolling a result at an edge continues in the editor.",
      type: "boolean",
      default: false,
    });
  });
});

describe("the shipped widget bundle", () => {
  it("includes the base64 codec in the shipped widget bundle", () => {
    const fs = require("node:fs");
    const bundle = fs.readFileSync(require.resolve("../../lib/vendor/jupyter-widgets"), "utf8");
    assert.doesNotMatch(bundle, /\brequire\(["']base64-js["']\)/);
  });
});

describe("what activation is allowed to load", () => {
  // Activating and providing the service parses only package-local code. The native kernel
  // transport and the heavy renderers must stay behind lazy, function-body
  // requires until something actually uses them.
  //
  // Checked statically, not through require.cache: other spec files load the
  // kernel stack legitimately, so the cache says nothing about activation. A
  // top-level require sits at column 0 in this codebase (prettier), and a
  // function-body require is indented — that distinction is the whole test.
  it("keeps the kernel transport and the heavy renderers off the startup path", () => {
    const fs = require("fs");
    const bannedExternals = new Set([
      "zeromq",
      "plotly.js-dist",
      "@mathjax/src",
      "sanitize-html",
      "vega",
      "vega-embed",
      "vega-lite",
      // The widget stack. `jupyter-widgets` is the pre-bundled copy under
      // lib/vendor, about 700 KB; the scoped names are banned too so a direct
      // require of one is caught rather than resolving to the same weight by
      // another road.
      "@jupyter-widgets/base",
      "@jupyter-widgets/base-manager",
      "@jupyter-widgets/controls",
      "@jupyter-widgets/output",
      "@lumino/widgets",
    ]);
    const bannedLocals = new Set([
      "jmp",
      "zmq-kernel",
      "ws-kernel",
      "ws-kernel-picker",
      // Loads the widget bundle. widget-registry, which is what the renderer
      // actually consults, is dependency-free and deliberately not banned.
      "widget-manager",
      "widget-output",
      "jupyter-widgets",
      "sanitize-html",
      "vega-embed",
    ]);
    const libRoot = path.join(__dirname, "../..", "lib");

    const resolveLocal = (fromDir, specifier) => {
      const base = path.resolve(fromDir, specifier);
      for (const candidate of [
        base,
        `${base}.js`,
        `${base}.jsx`,
        path.join(base, "index.js"),
        path.join(base, "index.jsx"),
      ]) {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return candidate;
        }
      }
      return null;
    };

    const seen = new Set();
    const queue = [path.join(libRoot, "main.js"), path.join(libRoot, "output/output-service.js")];
    const offences = [];

    while (queue.length > 0) {
      const file = queue.pop();
      if (seen.has(file)) continue;
      seen.add(file);

      for (const line of fs.readFileSync(file, "utf8").split("\n")) {
        // Only a top-level require loads at activation.
        if (/^\s/.test(line)) continue;
        const match = line.match(/require\("([^"]+)"\)/);
        if (!match) continue;
        const specifier = match[1];

        if (!specifier.startsWith(".")) {
          if (bannedExternals.has(specifier)) {
            offences.push(`${path.basename(file)} -> ${specifier}`);
          }
          continue;
        }

        const resolved = resolveLocal(path.dirname(file), specifier);
        if (!resolved) continue;
        if (bannedLocals.has(path.basename(resolved, ".js"))) {
          offences.push(`${path.basename(file)} -> ${specifier}`);
          continue;
        }
        queue.push(resolved);
      }
    }

    // Guard the guard: an empty walk would pass vacuously.
    assert.ok(seen.size > 20);
    assert.deepEqual(offences, []);
  });
});
