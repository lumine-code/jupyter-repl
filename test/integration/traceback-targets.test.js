const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
let targets;
const path = require("path");

describe("traceback DOM target registrations", () => {
  let host;
  let span;
  let registrations;

  beforeEach(() => {
    targets = require("../../lib/traceback/traceback-targets");
    host = document.createElement("div");
    host.className = "structured-traceback";
    span = document.createElement("span");
    span.className = "traceback-location";
    host.appendChild(span);
    document.body.appendChild(host);
    registrations = [];
  });
  afterEach(() => {
    for (const registration of registrations) registration.dispose();
    host.remove();
  });

  it("re-resolves the verified target on activation and honors abort and lifecycle guards", async (t) => {
    let current = true;
    const first = t.mock.fn();
    const second = t.mock.fn();
    let link = { open: first };
    registrations.push(targets.registerTarget(span, () => link, { isCurrent: () => current }));
    const controller = new AbortController();
    const suggestion = targets.getSuggestionForElement(span, { signal: controller.signal });
    link = { open: second };
    await suggestion.callback();
    assert.equal(first.mock.callCount(), 0);
    assert.equal(second.mock.callCount(), 1);
    current = false;
    await suggestion.callback();
    assert.equal(suggestion.isCurrent(), false);
    current = true;
    controller.abort();
    await suggestion.callback();
    assert.equal(second.mock.callCount(), 1);
  });

  it("does not let a disposed old registration withdraw a replacement on the same span", async (t) => {
    const old = targets.registerTarget(span, () => ({ open: t.mock.fn() }));
    registrations.push(old);
    const previous = targets.getSuggestionForElement(span);
    const open = t.mock.fn();
    registrations.push(targets.registerTarget(span, () => ({ open })));
    const revision = span.getAttribute("data-hyperclick-revision");
    old.dispose();
    assert.equal(span.getAttribute("data-hyperclick-revision"), revision);
    assert.equal(previous.isCurrent(), false);
    await previous.callback();
    await targets.getSuggestionForElement(span).callback();
    assert.equal(open.mock.callCount(), 1);
  });

  it("rejects detached, unregistered and moved-out-of-scope elements", async (t) => {
    const open = t.mock.fn();
    registrations.push(targets.registerTarget(span, () => ({ open })));
    const suggestion = targets.getSuggestionForElement(span);
    span.remove();
    assert.equal(targets.getSuggestionForElement(span), null);
    await suggestion.callback();
    document.body.appendChild(span);
    assert.equal(suggestion.isCurrent(), false);
    await suggestion.callback();
    assert.equal(open.mock.callCount(), 0);
    span.remove();
    assert.equal(targets.getSuggestionForElement(document.createElement("span")), null);
  });
});

describe("the Jupyter hyperclick facade's DOM lifecycle", () => {
  let pkg;
  let view;

  afterEach(async () => {
    view?.destroy();
    view = null;
    if (pkg && lumine.packages.isPackageActive(pkg.name))
      await lumine.packages.deactivatePackage(pkg.name);
    if (pkg && lumine.packages.isPackageLoaded(pkg.name))
      await lumine.packages.unloadPackage(pkg.name);
    pkg = null;
  });

  it("preserves its word provider and revokes retained DOM callbacks when its package retires", async (t) => {
    pkg = lumine.packages.loadPackage(path.resolve(__dirname, "../.."));
    await lumine.packages.activatePackage(pkg.name);
    const main = pkg.mainModule;
    const Traceback = require("../../lib/components/result-view/traceback");
    const open = t.mock.fn();
    view = new Traceback({
      output: { traceback: ["Cell In[1], line 1"] },
      resolveTracebackFrame: () => ({ open }),
    });
    document.body.appendChild(view.element);
    const span = view.element.querySelector(".traceback-location");
    const provider = main.provideHyperclick();
    assert.equal(typeof provider.getSuggestionForWord, "function");
    assert.equal(provider.elementSelector, ".structured-traceback .traceback-location");
    const suggestion = provider.getSuggestionForElement(span);
    assert.equal(suggestion.element, span);
    await lumine.packages.deactivatePackage(pkg.name);
    assert.equal(provider.getSuggestionForElement(span), undefined);
    assert.equal(suggestion.isCurrent(), false);
    await suggestion.callback();
    assert.equal(open.mock.callCount(), 0);
    await lumine.packages.activatePackage(pkg.name);
    const current = pkg.mainModule.provideHyperclick();
    assert.notEqual(current, provider);
    await current.getSuggestionForElement(span).callback();
    assert.equal(open.mock.callCount(), 1);
    await suggestion.callback();
    assert.equal(open.mock.callCount(), 1);
  });
});
