describe("Result owner cleanup focus", () => {
  let main, markers, first, second, view;
  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    jasmine.attachToDOM(lumine.views.getView(lumine.workspace));
    main = (await lumine.packages.activatePackage("jupyter-repl")).mainModule;
    main.deserializeOutputPane();
    first = await lumine.workspace.open();
    first.setText("old result");
    const store = require("../lib/store");
    markers = store.markersMapping.get(first.id) || store.newMarkerStore(first.id, first);
    const ResultView = require("../lib/components/result-view");
    view = new ResultView(markers, first, 0);
    const pane = lumine.workspace.getActivePane().splitRight();
    second = lumine.workspace.buildTextEditor();
    pane.addItem(second);
    pane.activateItem(second);
    pane.activate();
    await lumine.views.getNextUpdatePromise();
    second.element.focus();
    expect(lumine.workspace.getFocusedTextEditor()).toBe(second);
  });
  afterEach(async () => {
    markers.clear();
    first.destroy();
    second.destroy();
    await lumine.packages.deactivatePackage("jupyter-repl");
  });

  function renderOutput(text) {
    view.outputStore.appendOutput({ output_type: "stream", name: "stdout", text });
    view.layout.updatePosition({
      editorWidth: 500,
      lineLength: 0,
      charWidth: 8,
      lineHeight: 16,
    });
    require("@lumine-code/etch").updateSync(view.component);
    return view.component.refs.display;
  }

  function ctrlClick(element) {
    element.dispatchEvent(
      new element.ownerDocument.defaultView.MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        ctrlKey: true,
      }),
    );
  }

  it("does not present a late Ctrl-click output or replace the source pane's preview", async () => {
    const workspace = lumine.workspace;
    const origin = workspace.paneForItem(first);
    const other = workspace.paneForItem(second);
    origin.activate();
    const display = renderOutput("captured output");
    const preview = workspace.buildTextEditor();
    origin.addItem(preview);
    origin.setPendingItem(preview);
    const target = workspace.buildTextEditor();
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    const original = workspace.createItemForURI.bind(workspace);
    const create = spyOn(workspace, "createItemForURI").and.callFake(async (uri, ...args) => {
      if (uri != null && uri !== "") return original(uri, ...args);
      started.resolve();
      await release.promise;
      return target;
    });

    try {
      expect(view.layout.isPlain).toBe(true);
      ctrlClick(display);
      await globalThis.conditionPromise(() => create.calls.any(), "Ctrl-click started editor open");
      await started.promise;
      other.activate();
      release.resolve();
      await globalThis.conditionPromise(
        () => target.isDestroyed(),
        "retired output editor disposed",
      );
      expect(workspace.getActivePane()).toBe(other);
      expect(origin.getPendingItem()).toBe(preview);
      expect(preview.isDestroyed()).toBe(false);
    } finally {
      release.resolve();
      target.destroy();
      preview.destroy();
    }
  });

  it("opens the context-menu result in the clicked detached pane and waits for its text", async () => {
    const workspace = lumine.workspace;
    renderOutput("text from the clicked result");
    const auxiliary = await workspace.detachItem(first);
    const pane = workspace.paneForItem(first);
    const open = spyOn(workspace, "open").and.callThrough();
    let target;
    try {
      await lumine.commands.dispatch(view.element, "jupyter-repl:open-result-in-editor");
      expect(open).toHaveBeenCalledTimes(1);
      const call = open.calls.mostRecent();
      expect(call?.args[1]?.pane).toBe(pane);
      target = await call?.returnValue;
      expect(target?.getText()).toBe("text from the clicked result");
      expect(workspace.paneForItem(target)).toBe(pane);
      expect(pane.getContainer().getWindow()).toBe(auxiliary);
    } finally {
      target?.destroy();
      await workspace.discardEditorWindows();
    }
  });

  it("reports a rejected Ctrl-click editor open through the result error channel", async () => {
    lumine.workspace.paneForItem(first).activate();
    const display = renderOutput("captured output");
    spyOn(lumine.workspace, "open").and.rejectWith(new Error("Cannot create output editor"));
    spyOn(console, "error");
    const notify = spyOn(lumine.notifications, "addError");

    ctrlClick(display);

    await globalThis.conditionPromise(() => notify.calls.any(), "rejected output open reported");
    expect(notify).toHaveBeenCalledOnceWith("Failed to open result in editor", {
      detail: "Cannot create output editor",
    });
  });

  it("keeps the currently focused editor when a background result owner is withdrawn", () => {
    markers.destroy();
    expect(view.destroyed).toBe(true);
    expect(lumine.workspace.getFocusedTextEditor()).toBe(second);
  });
  it("keeps the currently focused editor when the package is deactivated", async () => {
    await lumine.packages.deactivatePackage("jupyter-repl");
    expect(view.destroyed).toBe(true);
    expect(lumine.workspace.getFocusedTextEditor()).toBe(second);
  });
  it("still returns focus to the result editor after an explicit middle-click close", () => {
    view.element.dispatchEvent(new MouseEvent("mousedown", { button: 1, bubbles: true }));
    expect(view.destroyed).toBe(true);
    expect(lumine.workspace.getFocusedTextEditor()).toBe(first);
  });
  it("still returns focus to the result editor after clicking its close button", () => {
    view.component.props.destroy();
    expect(view.destroyed).toBe(true);
    expect(lumine.workspace.getFocusedTextEditor()).toBe(first);
  });
  it("still returns focus to the result editor after the result close command", () => {
    lumine.commands.dispatch(view.element, "jupyter-repl:close-result");
    expect(view.destroyed).toBe(true);
    expect(lumine.workspace.getFocusedTextEditor()).toBe(first);
  });

  it("closes the result owned by a nonactive editor command target", async () => {
    expect(lumine.workspace.getActiveTextEditor()).toBe(second);
    await lumine.commands.dispatch(first.element, "jupyter-repl:close-result");
    expect(view.destroyed).toBe(true);
  });
});
