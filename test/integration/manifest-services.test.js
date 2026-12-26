const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const manifest = require(path.join(__dirname, "../..", "package.json"));

// A service whose method has been renamed away is not an error anywhere: the
// editor logs a warning nobody reads and the other side simply never connects.
// Every panel that left this package depends on `jupyter.kernel`, so a typo
// here breaks four packages silently.

describe("the services this package declares", () => {
  it("exposes a method for each one", () => {
    const main = require(path.join(__dirname, "../..", manifest.main));
    const declared = [
      ...Object.values(manifest.providedServices || {}),
      ...Object.values(manifest.consumedServices || {}),
    ].flatMap((service) => Object.values(service.versions));

    assert.ok(declared.length > 0);
    for (const method of declared) {
      assert.equal(typeof main[method], "function");
    }
  });
});

describe("the jupyter.output surface", () => {
  let service;
  beforeEach(() => {
    const main = require(path.join(__dirname, "../..", manifest.main));
    service = main.provideJupyterOutput();
  });

  it("exposes everything the contract documents", () => {
    const documented = [
      "renderDisplay",
      "renderOutput",
      "renderRichMedia",
      "renderStatus",
      "MEDIA_RENDERERS",
      "SUPPORTED_MEDIA_TYPES",
      "pickRenderers",
      "isTextOutputOnly",
      "ansiNodes",
      "ansiToText",
      "escapeCarriageReturn",
      "truncateOutput",
      "sanitizeHtml",
      "reduceOutputs",
      "reduceOutputEvents",
      "createOutputAccumulator",
      "importOutputs",
      "markdownToOutput",
      "normalizeOutput",
      "msgSpecToNotebookFormat",
      "getOutputPlainText",
      "OUTPUT_TYPES",
      "getImage",
      "getAllText",
      "hasCopyableContent",
      "copyToClipboard",
      "saveImage",
      "openInEditor",
    ];

    for (const key of documented) {
      assert.notEqual(service[key] ?? `missing: ${key}`, `missing: ${key}`);
    }
  });

  it("hands out vnodes that are elements, never bare fragments", () => {
    // A fragment is a Symbol private to one etch copy; it does not survive the
    // package boundary a service crosses. Every renderer must root its output
    // in a real element.
    const etch = require("@lumine-code/etch");
    const dummies = {
      "application/json": {},
      "application/javascript": "1 + 1",
      "text/vnd.plotly.v1+html":
        '<script>Plotly.newPlot("chart", [{"x":[1],"y":[2]}], {"title":"x"});</script>',
      "text/html": "<b>x</b>",
      "text/markdown": "# x",
      "text/latex": "$x$",
      "image/svg+xml": "<svg xmlns='http://www.w3.org/2000/svg'></svg>",
      "image/webp": "AAAA",
      "text/plain": "x",
    };

    for (const mediaType of service.SUPPORTED_MEDIA_TYPES) {
      const data = mediaType in dummies ? dummies[mediaType] : {};
      const vnode = service.MEDIA_RENDERERS[mediaType](data, {});
      assert.notEqual(vnode ?? `no vnode for ${mediaType}`, `no vnode for ${mediaType}`);
      assert.notEqual(vnode.tag, etch.Fragment);
    }
  });
});
