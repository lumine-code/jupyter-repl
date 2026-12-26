const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { Disposable, Emitter, Range } = require("lumine");

async function flush() {
  for (let turn = 0; turn < 8; turn++) await Promise.resolve();
}

describe("source assistance in the addressed editor's session", () => {
  let main,
    store,
    editor,
    expression,
    panel,
    events,
    first,
    second,
    ownership,
    globalMode,
    settings;
  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    if (lumine.packages.isPackageLoaded("jupyter-repl"))
      await lumine.packages.unloadPackage("jupyter-repl");
    const language = await lumine.packages.activatePackage("language-python");
    await language.resourceLoadPromise;
    const pack = await lumine.packages.activatePackage(path.resolve(__dirname, "../.."));
    main = pack.mainModule;
    store = require("../../lib/store");
    globalMode = store.globalMode;
    store.globalMode = false;
    settings = ["jupyter-repl.autocomplete", "autocomplete.minimumWordLength"].map((key) => [
      key,
      lumine.config.get(key),
    ]);
    lumine.config.set("jupyter-repl.autocomplete", true);
    lumine.config.set("autocomplete.minimumWordLength", 1);
    editor = await lumine.workspace.open();
    editor.setGrammar(lumine.grammars.grammarForScopeName("source.python"));
    expression = lumine.workspace.buildTextEditor({ mini: true });
    expression.setGrammar(editor.getGrammar());
    expression.setText("va");
    expression.moveToEndOfLine();
    const Kernel = require("../../lib/kernel");
    const KernelTransport = require("../../lib/kernel-transport");
    class Transport extends KernelTransport {
      supportsComms = false;
      requests = [];
      constructor(name) {
        super({ display_name: name, language: "python" }, editor.getGrammar());
        this.setLifecycle("ready");
        this.setExecutionState("idle");
      }
      complete(code, receive) {
        const record = { type: "complete_request", code, receive };
        this.requests.push(record);
        return new Disposable(() => {
          record.receive = null;
        });
      }
      inspect(code, _cursor, receive) {
        const record = { type: "inspect_request", code, receive };
        this.requests.push(record);
        return new Disposable(() => {
          record.receive = null;
        });
      }
      reply(record, content) {
        record.receive?.(
          {
            header: { msg_id: "reply", msg_type: record.type.replace(/_request$/, "_reply") },
            parent_header: { msg_id: "request", msg_type: record.type },
            content,
          },
          "shell",
        );
      }
    }
    first = new Kernel(new Transport("Center"));
    second = new Kernel(new Transport("Panel"));
    store.newKernel(first, `Unsaved Editor ${editor.id}`, editor, editor.getGrammar());
    store.commitNotebookKernel(store.prepareNotebookKernel(second, "panel-owned-completion"));
    store.updateEditor(editor);
    store.updateActivePaneItem(editor);
    events = new Emitter();
    panel = {
      element: document.createElement("div"),
      kernel: second.getPluginWrapper(),
      getURI: () => "lumine://jupyter-completion-context-test",
      getTitle: () => "Completion context",
      getDefaultLocation: () => "bottom",
      getAllowedLocations: () => ["bottom"],
      getJupyterKernel: () => panel.kernel,
      onDidChangeJupyterKernel: (callback) => events.on("kernel", callback),
      onDidDestroy: (callback) => events.on("destroy", callback),
      destroy() {
        if (panel.destroyed) return;
        panel.destroyed = true;
        events.emit("destroy");
        events.dispose();
        panel.element.remove();
      },
    };
    panel.element.appendChild(expression.element);
    ownership = lumine.textEditors.add(expression, { role: "input" });
    await lumine.workspace.open(panel, { location: "bottom", activatePane: false });
    await lumine.workspace.open(editor);
    await flush();
  });
  afterEach(async () => {
    panel?.destroy();
    ownership?.dispose();
    expression?.destroy();
    first?.destroy();
    second?.destroy();
    editor?.destroy();
    store.globalMode = globalMode;
    for (const [key, value] of settings) lumine.config.set(key, value);
    if (lumine.packages.isPackageLoaded("jupyter-repl"))
      await lumine.packages.unloadPackage("jupyter-repl");
    await lumine.fileWatchClient.settlePendingTeardown();
  });

  const suggestions = (signal) =>
    main.provideAutocomplete().getSuggestions({
      editor: expression,
      bufferPosition: { row: 0, column: 2 },
      prefix: "va",
      signal,
    });

  it("resolves a pane editor and an attached panel input without enumerating other tabs", (t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    lumine.workspace.showDockItem(panel);
    const provider = main.provideJupyterKernel();
    const scan = t.mock.method(lumine.workspace, "getPaneItems");
    assert.equal(provider.getKernelForEditor(editor), first.getPluginWrapper());
    assert.equal(provider.getKernelForEditor(expression), second.getPluginWrapper());
    assert.equal(scan.mock.callCount(), 0);
  });

  for (const centerHasKernel of [true, false]) {
    it(`uses the panel's session while the center ${centerHasKernel ? "has another" : "has no"} kernel`, async () => {
      if (!centerHasKernel) first.destroy();
      const provider = main.provideJupyterKernel();
      assert.equal(provider.getActiveKernel(), centerHasKernel ? first.getPluginWrapper() : null);
      assert.equal(provider.getKernelForEditor(expression), second.getPluginWrapper());
      assert.equal(main.provideAutocomplete().enabled, true);
      const pending = suggestions();
      await flush();
      assert.ok(first.transport.requests.length === 0);
      assert.equal(second.transport.requests.length, 1);
      second.transport.reply(second.transport.requests[0], {
        matches: ["value"],
        cursor_start: 0,
        cursor_end: 2,
      });
      assert.equal((await pending)[0].text, "value");
    });
  }

  it("inspects a selected suggestion in its captured session after the center context changes", async () => {
    const pending = suggestions();
    await flush();
    second.transport.reply(second.transport.requests[0], {
      matches: ["value"],
      cursor_start: 0,
      cursor_end: 2,
    });
    const [suggestion] = await pending;
    first.destroy();
    const details = main.provideAutocomplete().getSuggestionDetailsOnSelect(suggestion);
    await flush();
    assert.equal(second.transport.requests[1].type, "inspect_request");
    second.transport.reply(second.transport.requests[1], {
      found: true,
      data: { "text/plain": "Panel value" },
    });
    assert.equal((await details).description, "Panel value");
  });

  it("invalidates pending and cached dropdown data on binding, generation and signal changes", async () => {
    let pending = suggestions();
    await flush();
    panel.kernel = first.getPluginWrapper();
    events.emit("kernel");
    assert.equal(await pending, null);
    assert.equal(second.transport.requests[0].receive, null);
    panel.kernel = second.getPluginWrapper();
    pending = suggestions();
    await flush();
    second.transport.emitDidResetComms("Kernel restarted");
    assert.equal(await pending, null);
    const controller = new AbortController();
    pending = suggestions(controller.signal);
    await flush();
    second.transport.reply(second.transport.requests.at(-1), {
      matches: ["value"],
      cursor_start: 0,
      cursor_end: 2,
    });
    const [suggestion] = await pending;
    controller.abort();
    assert.equal(main.provideAutocomplete().getSuggestionDetailsOnSelect(suggestion), null);

    const details = main.provideAutocomplete().getSuggestionDetailsOnSelect(suggestion, {
      signal: new AbortController().signal,
    });
    await flush();
    const inspection = second.transport.requests.at(-1);
    assert.equal(inspection.type, "inspect_request");
    second.transport.reply(inspection, {
      found: true,
      data: { "text/plain": "Panel value" },
    });
    assert.equal((await details).description, "Panel value");
  });

  it("resolves hyperclick source through the same public panel ownership lookup", async (t) => {
    const query = t.mock.method(
      require("../../lib/runtime-source"),
      "queryRuntimeSource",
      (
        (value) => () =>
          Promise.resolve(value)
      )({
        filename: path.join(__dirname, "panel.py"),
        line: 1,
        source: "",
      }),
    );
    t.mock.method(
      require("node:fs/promises"),
      "stat",
      (
        (value) => () =>
          Promise.resolve(value)
      )({ isFile: () => true }),
    );
    const suggestion = await main
      .provideHyperclick()
      .getSuggestionForWord(expression, "va", new Range([0, 0], [0, 2]));
    assert.ok(suggestion);
    assert.equal(query.mock.calls[0].arguments[0], second.getPluginWrapper());
  });

  it("withdraws only the panel's queued kernel probe when Hyperclick cancels a lookup", async (t) => {
    const hyperclick = await lumine.packages.activatePackage("hyperclick");
    const cancelQueued = t.mock.fn(() => true);
    t.mock.method(first.transport, "executeWatch", () => {});
    t.mock.method(
      second.transport,
      "executeWatch",
      (
        (value) => () =>
          value
      )({ cancelQueued }),
    );
    const controller = new AbortController();
    try {
      const completion = suggestions();
      const lookup = hyperclick.mainModule.registry.getSuggestion(
        expression,
        "va",
        new Range([0, 0], [0, 2]),
        controller.signal,
      );
      await globalThis.conditionPromise(
        () => second.transport.executeWatch.mock.callCount() > 0,
        "panel kernel query",
      );
      controller.abort();
      assert.equal(await lookup, null);
      assert.equal(cancelQueued.mock.callCount(), 1);
      assert.equal(first.transport.executeWatch.mock.callCount(), 0);
      second.transport.reply(second.transport.requests[0], {
        matches: ["value"],
        cursor_start: 0,
        cursor_end: 2,
      });
      assert.equal((await completion)[0].text, "value");
    } finally {
      controller.abort();
      await lumine.packages.unloadPackage("hyperclick");
    }
  });

  it("retires the facade's pending syntax work without cancelling its caller", async (t) => {
    const provider = main.provideHyperclick();
    const word = new Range([0, 0], [0, 2]);
    const controller = new AbortController();
    const analysis = Promise.withResolvers();
    t.mock.method(
      expression,
      "analyzeSyntax",
      (
        (value) => () =>
          value
      )(analysis.promise),
    );
    assert.equal(
      provider.getSuggestionForWord(expression, "va", word, { signal: AbortSignal.abort() }),
      undefined,
    );
    assert.equal(expression.analyzeSyntax.mock.callCount(), 0);
    const pending = provider.getSuggestionForWord(expression, "va", word, {
      signal: controller.signal,
    });
    const { signal } = expression.analyzeSyntax.mock.calls.at(0).arguments[3];
    provider.dispose();
    assert.equal(signal.aborted, true);
    assert.equal(controller.signal.aborted, false);
    assert.equal(await pending, undefined);
    analysis.resolve("va");
  });

  it("revokes pending and cached completions when their originating source changes", async () => {
    let pending = suggestions();
    await flush();
    expression.setText("vb");
    assert.equal(await pending, null);
    assert.equal(second.transport.requests[0].receive, null);
    expression.setText("va");
    expression.moveToEndOfLine();
    pending = suggestions();
    await flush();
    second.transport.reply(second.transport.requests.at(-1), {
      matches: ["value"],
      cursor_start: 0,
      cursor_end: 2,
    });
    const [suggestion] = await pending;
    expression.setText("vb");
    assert.equal(main.provideAutocomplete().getSuggestionDetailsOnSelect(suggestion), null);
  });
});
