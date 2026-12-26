const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { Range } = require("lumine");

const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function waitFor(condition, description) {
  const start = performance.now();
  while (!condition()) {
    if (performance.now() - start > 5000) throw new Error(`Timed out waiting for ${description}`);
    await delay(10);
  }
}

describe("traceback navigation through the published hyperclick provider", () => {
  let jupyterPackage;
  let hyperclickPackage;
  let hyperclick;
  let Traceback;
  let etch;
  let root;
  let views;
  let elements;
  let dockItems;
  let editors;
  let decorations;
  let markers;
  let services;
  let previousDelay;

  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;

    previousDelay = lumine.config.get("hyperclick.hoverDelay");
    const sibling = path.resolve(__dirname, "../../..", "hyperclick");
    hyperclickPackage = lumine.packages.loadPackage(
      fs.existsSync(path.join(sibling, "package.json")) ? sibling : "hyperclick",
    );
    await lumine.packages.activatePackage(hyperclickPackage.name);
    lumine.config.set("hyperclick.hoverDelay", 30);
    jupyterPackage = lumine.packages.loadPackage(path.resolve(__dirname, "../.."));
    await lumine.packages.activatePackage(jupyterPackage.name);
    hyperclick = hyperclickPackage.mainModule;
    Traceback = require("../../lib/components/result-view/traceback");
    etch = require("@lumine-code/etch");
    root = lumine.views.getView(lumine.workspace);
    if (!root.isConnected) globalThis.attachToDOM(root);
    views = [];
    elements = [];
    dockItems = [];
    editors = [];
    decorations = [];
    markers = [];
    services = [];
    const published = jupyterPackage.mainModule.provideHyperclick();
    assert.equal(
      hyperclick.registry.registrations.some((entry) => entry.provider === published),
      true,
    );
  });

  afterEach(async () => {
    for (const service of services || []) service.dispose();
    for (const view of views || []) view.destroy();
    for (const decoration of decorations || []) decoration.destroy();
    for (const marker of markers || []) marker.destroy();
    for (const item of dockItems || []) await lumine.workspace.paneForItem(item)?.destroyItem(item);
    for (const element of elements || []) element.remove();
    for (const editor of editors || []) editor.destroy();
    await lumine.workspace.discardEditorWindows();
    for (const pkg of [jupyterPackage, hyperclickPackage]) {
      if (pkg && lumine.packages.isPackageActive(pkg.name))
        await lumine.packages.deactivatePackage(pkg.name);
      if (pkg && lumine.packages.isPackageLoaded(pkg.name))
        await lumine.packages.unloadPackage(pkg.name);
    }
    if (previousDelay === undefined) lumine.config.unset("hyperclick.hoverDelay");
    else lumine.config.set("hyperclick.hoverDelay", previousDelay);
    jupyterPackage = hyperclickPackage = null;
  });

  function mouse(type, target, altKey = false) {
    const bounds = target.getBoundingClientRect();
    const event = new MouseEvent(type, {
      bubbles: true,
      cancelable: true,
      composed: true,
      button: 0,
      altKey,
      clientX: bounds.left + 1,
      clientY: bounds.top + 1,
    });
    target.dispatchEvent(event);
    return event;
  }

  function releaseAlt() {
    window.dispatchEvent(new KeyboardEvent("keyup", { key: "Alt", altKey: false, bubbles: true }));
  }

  async function dock(props) {
    const view = new Traceback(props);
    views.push(view);
    const element = document.createElement("div");
    element.className = "jupyter-repl traceback-dock-fixture";
    element.appendChild(view.element);
    const item = {
      element,
      getTitle: () => "Traceback fixture",
      getURI: () => "lumine://jupyter-traceback-hyperclick-fixture",
      getDefaultLocation: () => "right",
      getAllowedLocations: () => ["right"],
      destroy: () => element.remove(),
    };
    dockItems.push(item);
    elements.push(element);
    await lumine.workspace.open(item, { location: "right", activatePane: false });
    await waitFor(() => view.element.isConnected, "dock traceback attachment");
    return view;
  }

  async function inline(props) {
    const editor = await lumine.workspace.open();
    editors.push(editor);
    editor.setText("alpha\n");
    const editorElement = lumine.views.getView(editor);
    editorElement.style.width = "600px";
    editorElement.style.height = "200px";
    const view = new Traceback(props);
    views.push(view);
    const element = document.createElement("div");
    element.className = "jupyter-repl marker traceback-inline-fixture";
    element.appendChild(view.element);
    elements.push(element);
    const marker = editor.markBufferPosition([0, 5], { invalidate: "never" });
    markers.push(marker);
    decorations.push(
      editor.decorateMarker(marker, { type: "block", item: element, position: "after" }),
    );
    editorElement.component?.updateSync();
    await waitFor(() => view.element.isConnected, "inline traceback block decoration");
    return { editor, view };
  }

  for (const surface of ["dock", "inline"]) {
    it(`uses Alt hover delay and Alt mousedown for a real local file traceback in the ${surface}`, async (t) => {
      const props = {
        output: {
          output_type: "error",
          ename: "RuntimeError",
          traceback: [`  File "${__filename}", line 4, in fixture`, "RuntimeError: failed"],
        },
      };
      const view = surface === "dock" ? await dock(props) : (await inline(props)).view;
      const span = view.element.querySelector(".traceback-location");
      const open = t.mock.method(
        lumine.workspace,
        "open",
        (
          (value) => () =>
            value
        )(Promise.resolve({})),
      );
      mouse("mousemove", span);
      const plainDown = mouse("mousedown", span);
      const plainClick = mouse("click", span);
      await delay(40);
      assert.equal(open.mock.callCount(), 0);
      assert.equal(span.classList.contains("hyperclick-dom-link"), false);
      assert.notEqual(getComputedStyle(span).cursor, "pointer");
      assert.equal(plainDown.defaultPrevented, false);
      assert.equal(plainClick.defaultPrevented, false);

      mouse("mousemove", span, true);
      assert.equal(span.classList.contains("hyperclick-dom-link"), false);
      assert.notEqual(hyperclick.elementController.hoverTimer, null);
      await waitFor(() => span.classList.contains("hyperclick-dom-link"), "Alt hover affordance");
      assert.equal(getComputedStyle(span).cursor, "pointer");
      releaseAlt();
      assert.equal(span.classList.contains("hyperclick-dom-link"), false);
      assert.notEqual(getComputedStyle(span).cursor, "pointer");

      mouse("mousemove", span, true);
      await waitFor(
        () => span.classList.contains("hyperclick-dom-link"),
        "second Alt hover affordance",
      );
      const down = mouse("mousedown", span, true);
      await waitFor(() => open.mock.callCount() === 1, "traceback source navigation");
      const click = mouse("click", span, true);
      await delay(20);
      assert.equal(down.defaultPrevented, true);
      assert.equal(click.defaultPrevented, true);
      assert.equal(open.mock.callCount(), 1);
      const [filename, options] = open.mock.calls.at(-1).arguments;
      assert.equal(filename, __filename);
      assert.equal(options.pane, lumine.workspace.resolveCommandContext(span).documentPane);
      assert.equal(options.searchAllPanes, "window");
      assert.equal(options.initialLine, 3);
      assert.equal(options.initialColumn, 0);
    });
  }

  function syntaxErrorOutput() {
    return {
      output: {
        output_type: "error",
        ename: "SyntaxError",
        traceback: [
          `  File "${__filename}", line 3, in fixture`,
          "    abcdef",
          "     ^^^",
          "SyntaxError: invalid syntax",
        ],
      },
    };
  }

  function followTraceback(view) {
    const span = view.element.querySelector(".traceback-location");
    const suggestion = jupyterPackage.mainModule.provideHyperclick().getSuggestionForElement(span);
    return suggestion.callback();
  }

  it("reuses the clicked traceback window's source and selects the syntax-error range", async () => {
    const workspace = lumine.workspace;
    const { editor, view } = await inline(syntaxErrorOutput());
    const auxiliary = await workspace.openEditorWindow({ show: false });
    const anchor = auxiliary.getEditorContainer().getActivePane();
    await workspace.movePaneItem(editor, { targetPane: anchor });
    const sibling = anchor.splitRight({ activate: false });
    const mainPane = workspace.getMainWindow().getEditorContainer().getActivePane();
    const mainTarget = await workspace.open(__filename, { pane: mainPane });
    const localTarget = await workspace.open(__filename, { pane: sibling });
    editors.push(mainTarget, localTarget);
    assert.notEqual(mainTarget, localTarget);
    mainTarget.setCursorBufferPosition([0, 0]);
    localTarget.setCursorBufferPosition([0, 0]);
    anchor.activate();

    await followTraceback(view);

    assert.equal(auxiliary.getEditorContainer().getActivePane(), sibling);
    assert.deepEqual(localTarget.getSelectedBufferRange().serialize(), [
      [2, 1],
      [2, 4],
    ]);
    assert.deepEqual(mainTarget.getSelectedBufferRange().serialize(), [
      [0, 0],
      [0, 0],
    ]);
  });

  it("does not present a late fallback traceback result after a different pane takes over", async (t) => {
    const workspace = lumine.workspace;
    const { editor, view } = await inline(syntaxErrorOutput());
    const origin = workspace.paneForItem(editor);
    const other = origin.splitRight({ activate: false });
    const preview = workspace.buildTextEditor();
    const target = workspace.buildTextEditor();
    editors.push(preview, target);
    origin.addItem(preview);
    origin.setPendingItem(preview);
    target.setText("zero\none\nabcdef\nlast");
    target.setCursorBufferPosition([0, 0]);
    const select = t.mock.method(target, "setSelectedBufferRange", () => {});
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    services.push(
      workspace.addPathOpener({
        id: "repl-test-held-traceback",
        label: "Held traceback fixture",
        canOpen: (file) => file === __filename,
        handlesItem: (item) => item === target,
        async open() {
          started.resolve();
          await release.promise;
          return target;
        },
      }),
    );

    const following = followTraceback(view);
    try {
      assert.equal(
        await Promise.race([started.promise.then(() => true), following.then(() => false)]),
        true,
      );
      other.activate();
    } finally {
      release.resolve();
      await following;
    }

    await waitFor(() => target.isDestroyed(), "disposal of the late traceback editor");
    assert.equal(workspace.getActivePane(), other);
    assert.equal(origin.getPendingItem(), preview);
    assert.equal(select.mock.callCount(), 0);
  });

  it("drops the active affordance when identical text reuses a traceback span for a new destination", async (t) => {
    const first = t.mock.fn();
    const second = t.mock.fn();
    const output = { traceback: ["Cell In[3], line 1", "RuntimeError: failed"] };
    const view = await dock({ output, resolveTracebackFrame: () => ({ open: first }) });
    const span = view.element.querySelector(".traceback-location");
    mouse("mousemove", span, true);
    await waitFor(() => span.classList.contains("hyperclick-dom-link"), "old target affordance");
    const revision = span.getAttribute("data-hyperclick-revision");
    view.update({ output: { ...output }, resolveTracebackFrame: () => ({ open: second }) });
    etch.updateSync(view);
    await waitFor(
      () => !span.classList.contains("hyperclick-dom-link"),
      "obsolete target revocation",
    );
    assert.equal(view.element.querySelector(".traceback-location"), span);
    assert.notEqual(span.getAttribute("data-hyperclick-revision"), revision);
    mouse("mousedown", span, true);
    await waitFor(() => second.mock.callCount() === 1, "current target navigation");
    mouse("click", span, true);
    assert.equal(first.mock.callCount(), 0);
    assert.equal(second.mock.callCount(), 1);
  });

  it("keeps an unresolved inline traceback from activating source-word providers behind the output", async (t) => {
    const { editor, view } = await inline({
      output: { traceback: ["Cell In[99], line 1", "RuntimeError: unresolved"] },
    });
    assert.equal(view.element.querySelector(".traceback-location"), null);
    assert.equal(view.element.hasAttribute("data-hyperclick-boundary"), true);
    const wordOpen = t.mock.fn();
    const wordLookup = t.mock.fn((_editor, _text, range) => ({ range, callback: wordOpen }));
    services.push(
      lumine.packages.serviceHub.provide("hyperclick.provider", "1.0.0", {
        priority: 100,
        providerName: "source-word fixture",
        getSuggestionForWord: wordLookup,
      }),
    );
    const controller = hyperclick.editors.get(editor);
    const wordRange = t.mock.method(
      controller,
      "wordRangeForEvent",
      (
        (value) => () =>
          value
      )(new Range([0, 0], [0, 5])),
    );
    t.mock.method(
      document,
      "elementFromPoint",
      (
        (value) => () =>
          value
      )(view.element),
    );
    mouse("mousemove", view.element, true);
    mouse("mousedown", view.element, true);
    mouse("click", view.element, true);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Alt", altKey: true, bubbles: true }));
    await delay(50);
    assert.equal(wordRange.mock.callCount(), 0);
    assert.equal(wordLookup.mock.callCount(), 0);
    assert.equal(wordOpen.mock.callCount(), 0);
    assert.equal(controller.pointerPosition, null);
    assert.equal(view.element.querySelector(".hyperclick-dom-link"), null);
  });
});
