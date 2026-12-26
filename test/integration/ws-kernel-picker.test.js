const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const WSKernelPicker = require("../../lib/ws-kernel-picker");
const Config = require("../../lib/config");

// The picker chains modal steps on the workspace breadcrumb trail: gateway,
// credentials when needed, then a session or a kernel spec. The network edge
// is stubbed at the picker's own wrappers, so these specs drive the real
// lists, dialogs, and trail.
describe("ws-kernel-picker modal flow", () => {
  let picker;

  const GATEWAYS = [
    { name: "local", options: { baseUrl: "http://localhost:8888" } },
    { name: "tokened", options: { baseUrl: "http://localhost:9999", token: "preset" } },
  ];

  beforeEach((t) => {
    t.mock.method(Config, "getJson", () => GATEWAYS);
    picker = new WSKernelPicker(() => {});
    t.mock.method(picker, "fetchSpecs", () =>
      Promise.resolve({
        kernelspecs: { python3: { name: "python3", display_name: "Python 3" } },
      }),
    );
    t.mock.method(picker, "fetchSessions", () => Promise.resolve([]));
  });

  afterEach(() => {
    picker.destroy();
  });

  async function confirmItem(list, id) {
    await list.selectItemById(id);
    await list.confirmSelection();
  }

  it("offers a gateway form even when no server is configured and waits before connecting", async (t) => {
    Config.getJson.mock.mockImplementation(
      (
        (value) => () =>
          value
      )([]),
    );
    const save = t.mock.method(Config, "addGateway", () => GATEWAYS);
    await picker.toggle(() => true);
    await picker.gatewayList.confirmSelection();
    const form = picker.newGatewayHost.getModel();
    await form.setValues({ name: "local", baseUrl: "https://example.org/?token=private" });
    form.confirm();
    assert.equal(save.mock.callCount(), 0);
    form.getFieldEditor("baseUrl").setText("http://localhost:8888");
    form.confirm();
    assert.deepEqual(
      save.mock.calls.map((call) => call.arguments),
      [["local", "http://localhost:8888"]],
    );
    assert.equal(picker.gatewayListHost.isVisible(), true);
    assert.equal(picker.gatewayList.getSelectedItem().name, "local");
    assert.equal(picker.fetchSpecs.mock.callCount(), 0);
  });

  it("opens the gateway list", async () => {
    await picker.toggle(() => true);
    assert.ok(picker.gatewayListHost.isVisible());
    assert.deepEqual(
      picker.gatewayList.getItems().map((item) => item.name),
      ["local", "tokened", "Add gateway…"],
    );
  });

  for (const [field, method, item] of [
    ["sessionList", "connectToSession", { id: "running", name: "Running", model: {} }],
    ["specList", "startSession", { id: "python3", name: "Python 3" }],
  ]) {
    it(`completes the remote kernel choice through ${method} without offering a repeat mode`, async (t) => {
      const chosen = t.mock.method(picker, method, async () => true);
      const list = picker[field];
      const host = picker[`${field}Host`];
      await list.setItems([item]);
      await host.show();
      assert.equal(list.supportsKeepOpen(), false);
      assert.ok(
        !list
          .getAvailableActions()
          .map(({ command }) => command)
          .includes("select-list:toggle-keep-open"),
      );

      const result = await list.confirmSelection();

      assert.deepEqual(
        chosen.mock.calls.map((call) => call.arguments),
        [[item]],
      );
      assert.equal(result.action.disposition, "complete");
      assert.equal(host.isVisible(), false);
    });
  }

  it("asks for an authentication method when the gateway has no token", async () => {
    await picker.toggle(() => true);
    await confirmItem(picker.gatewayList, "local");

    assert.ok(picker.authListHost.isVisible());
    assert.equal(picker.authList.getInfoMessage(), "Authenticate with local");
    assert.deepEqual(lumine.workspace.getModalTrail(), ["Gateways", "Authentication"]);
  });

  it("prompts for a masked token and reaches the gateway's sessions", async () => {
    await picker.toggle(() => true);
    await confirmItem(picker.gatewayList, "local");
    await confirmItem(picker.authList, "token");

    assert.ok(picker.credentialDialogHost.isVisible());
    assert.equal(picker.credentialDialog.getInfoMessage(), "Token for local");
    assert.equal(picker.credentialDialog.getPlaceholderText(), "");
    assert.deepEqual(lumine.workspace.getModalTrail(), ["Gateways", "Authentication", "Token"]);
    picker.credentialDialog.getQueryEditor().setText("secret");
    assert.equal(picker.credentialDialog.getQueryEditor().element.style.webkitTextSecurity, "disc");

    await lumine.commands.dispatch(picker.credentialDialog.getElement(), "core:confirm");

    assert.equal(picker._flow.gatewayOptions.token, "secret");
    assert.ok(picker.sessionListHost.isVisible());
    assert.deepEqual(lumine.workspace.getModalTrail(), [
      "Gateways",
      "Authentication",
      "Token",
      "local",
    ]);
    assert.deepEqual(
      picker.sessionList.getItems().map((item) => item.name),
      ["[new session]"],
    );
  });

  it("skips the authentication steps for a preconfigured token", async () => {
    await picker.toggle(() => true);
    await confirmItem(picker.gatewayList, "tokened");

    assert.ok(picker.sessionListHost.isVisible());
    assert.deepEqual(lumine.workspace.getModalTrail(), ["Gateways", "tokened"]);
  });

  it("keeps an empty credential in the dialog with an error message", async () => {
    await picker.toggle(() => true);
    await confirmItem(picker.gatewayList, "local");
    await confirmItem(picker.authList, "token");

    await lumine.commands.dispatch(picker.credentialDialog.getElement(), "core:confirm");

    assert.ok(picker.credentialDialogHost.isVisible());
    assert.deepEqual(picker.credentialDialog.getStatus(), {
      type: "error",
      message: "Enter a token.",
    });
    assert.ok(picker.credentialDialog.getElement().textContent.includes("Enter a token."));
    assert.ok(!picker.sessionListHost.isVisible());
  });

  it("backs up one step to retry after an authentication failure", async () => {
    picker.fetchSpecs.mock.mockImplementation(() => Promise.reject({ response: { status: 401 } }));
    await picker.toggle(() => true);
    await confirmItem(picker.gatewayList, "local");
    await confirmItem(picker.authList, "token");
    picker.credentialDialog.getQueryEditor().setText("wrong");
    await lumine.commands.dispatch(picker.credentialDialog.getElement(), "core:confirm");

    assert.ok(!picker.sessionListHost.isVisible());
    assert.ok(picker.credentialDialogHost.isVisible());
    assert.deepEqual(lumine.workspace.getModalTrail(), ["Gateways", "Authentication", "Token"]);
  });

  it("lists kernel specs for a new session and navigates back to the sessions", async () => {
    await picker.toggle(() => true);
    await confirmItem(picker.gatewayList, "tokened");

    const newSession = picker.sessionList.getItems()[0];
    await confirmItem(picker.sessionList, "new-session");

    assert.ok(picker.specListHost.isVisible());
    assert.equal(picker.specList.getInfoMessage(), "Select a kernel spec");
    assert.deepEqual(
      picker.specList.getItems().map((item) => item.name),
      ["Python 3"],
    );
    assert.deepEqual(lumine.workspace.getModalTrail(), ["Gateways", "tokened", "New session"]);

    assert.equal(lumine.workspace.popModal(), true);
    assert.ok(picker.sessionListHost.isVisible());
    assert.equal(picker.sessionList.getItems()[0], newSession);
    assert.deepEqual(lumine.workspace.getModalTrail(), ["Gateways", "tokened"]);
  });

  it("abandons the flow when no kernel spec matches the grammar", async () => {
    await picker.toggle(() => false);
    await confirmItem(picker.gatewayList, "tokened");

    assert.ok(!picker.sessionListHost.isVisible());
    assert.deepEqual(lumine.workspace.getModalTrail(), []);
  });

  it("offers every remote language when a notebook adapter opened the picker", async () => {
    picker.fetchSpecs.mock.mockImplementation(
      (
        (value) => () =>
          value
      )(
        Promise.resolve({
          kernelspecs: {
            python3: { name: "python3", display_name: "Python 3", language: "python" },
            ir: { name: "ir", display_name: "R", language: "R" },
          },
        }),
      ),
    );
    const context = {
      adapter: {},
      filePath: "C:\\work\\notebook.ipynb",
      grammar: { name: "Python", scopeName: "source.python" },
    };

    await picker.toggle(null, context);
    await confirmItem(picker.gatewayList, "tokened");

    const newSession = picker.sessionList.getItems()[0];
    assert.deepEqual(
      newSession.kernelSpecs.map((spec) => spec.name),
      ["python3", "ir"],
    );
  });

  it("carries the opening context and kernel_info language through a remote choice", async (t) => {
    picker.destroy();
    const chosen = t.mock.fn();
    picker = new WSKernelPicker(chosen);
    const languageInfo = { name: "R", version: "4.5" };
    const kernelSpec = { name: "ir", display_name: "R", language: "R" };
    const signal = { connect: () => {} };
    const session = {
      dispose: () => {},
      kernel: {
        ready: Promise.resolve(),
        spec: Promise.resolve(kernelSpec),
        status: "idle",
        statusChanged: signal,
        connectionStatusChanged: signal,
        iopubMessage: signal,
        requestKernelInfo: t.mock.fn(
          (
            (value) => () =>
              Promise.resolve(value)
          )({ content: { language_info: languageInfo } }),
        ),
      },
    };
    const rGrammar = { name: "R", scopeName: "source.r" };
    const context = {
      adapter: { getKernelGrammar: () => rGrammar },
      grammar: { name: "Python", scopeName: "source.python" },
    };
    const flow = picker._beginFlow(null, context);
    flow.gatewayName = "test";
    flow.committing = true;

    await picker.onSessionChosen(session, {}, flow, false);

    assert.ok(session.kernel.requestKernelInfo.mock.callCount() > 0);
    assert.ok(chosen.mock.callCount() > 0);
    const [transport, chosenContext] = chosen.mock.calls.at(-1).arguments;
    assert.deepEqual(transport.languageInfo, languageInfo);
    assert.equal(transport.language, "r");
    assert.equal(transport.grammar, rGrammar);
    assert.equal(transport.ownsKernelProcess, false);
    assert.equal(chosenContext, context);
  });

  it("falls back to the kernelspec when a ready remote kernel never answers kernel_info", async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });

    picker.destroy();
    const chosen = t.mock.fn();
    picker = new WSKernelPicker(chosen);
    const signal = { connect: () => {} };
    const session = {
      dispose: () => {},
      kernel: {
        ready: Promise.resolve(),
        spec: Promise.resolve({
          name: "python3",
          display_name: "Python 3",
          language: "python",
        }),
        status: "idle",
        statusChanged: signal,
        connectionStatusChanged: signal,
        iopubMessage: signal,
        requestKernelInfo: t.mock.fn(
          (
            (value) => () =>
              value
          )(new Promise(() => {})),
        ),
      },
    };
    const context = { grammar: { name: "Python", scopeName: "source.python" } };
    const flow = picker._beginFlow(null, context);
    flow.gatewayName = "test";
    flow.committing = true;

    const pending = picker.onSessionChosen(session, {}, flow, false);
    await Promise.resolve();
    await Promise.resolve();
    t.mock.timers.tick(3000);
    await pending;

    const [transport] = chosen.mock.calls.at(-1).arguments;
    assert.equal(transport.languageInfo, null);
    assert.equal(transport.language, "python");
    transport.destroy();
  });

  it("disconnects instead of binding when the captured ordinary editor was destroyed", async (t) => {
    picker.destroy();
    const chosen = t.mock.fn();
    picker = new WSKernelPicker(chosen);
    const signal = { connect: () => {} };
    const session = {
      dispose: t.mock.fn(),
      shutdown: t.mock.fn(),
      kernel: {
        ready: Promise.resolve(),
        spec: Promise.resolve({ name: "python3", display_name: "Python 3", language: "python" }),
        status: "idle",
        statusChanged: signal,
        connectionStatusChanged: signal,
        iopubMessage: signal,
        requestKernelInfo: t.mock.fn(),
      },
    };
    const context = {
      editor: { isDestroyed: () => true },
      grammar: { name: "Python", scopeName: "source.python" },
    };
    const flow = picker._beginFlow(null, context);
    flow.gatewayName = "test";
    flow.committing = true;

    await picker.onSessionChosen(session, {}, flow, false);

    assert.equal(chosen.mock.callCount(), 0);
    assert.ok(session.dispose.mock.callCount() > 0);
    assert.equal(session.shutdown.mock.callCount(), 0);
  });

  it("lets adapter binding refresh after the captured split editor was destroyed", async (t) => {
    picker.destroy();
    const chosen = t.mock.fn();
    picker = new WSKernelPicker(chosen);
    const signal = { connect: () => {} };
    const session = {
      dispose: t.mock.fn(),
      kernel: {
        ready: Promise.resolve(),
        spec: Promise.resolve({ name: "python3", display_name: "Python 3", language: "python" }),
        status: "idle",
        statusChanged: signal,
        connectionStatusChanged: signal,
        iopubMessage: signal,
        requestKernelInfo: t.mock.fn(
          (
            (value) => () =>
              Promise.resolve(value)
          )({
            content: { language_info: { name: "python" } },
          }),
        ),
      },
    };
    const grammar = { name: "Python", scopeName: "source.python" };
    const context = {
      adapter: { getKernelGrammar: () => grammar },
      owner: { isDestroyed: () => false },
      editor: { isDestroyed: () => true },
      grammar,
    };
    const flow = picker._beginFlow(null, context);
    flow.gatewayName = "test";
    flow.committing = true;

    await picker.onSessionChosen(session, {}, flow, false);

    assert.ok(chosen.mock.callCount() > 0);
    assert.equal(chosen.mock.calls.at(-1).arguments[1], context);
    assert.equal(session.dispose.mock.callCount(), 0);
    chosen.mock.calls.at(-1).arguments[0].destroy();
  });

  for (const [label, ownsKernelProcess] of [
    ["disconnects a stale attached session", false],
    ["shuts down a stale session it created", true],
  ]) {
    it(label, async (t) => {
      picker.destroy();
      const chosen = t.mock.fn();
      picker = new WSKernelPicker(chosen);
      const signal = { connect: () => {} };
      const session = {
        dispose: t.mock.fn(),
        shutdown: t.mock.fn(async () => {}),
        kernel: {
          ready: Promise.resolve(),
          spec: Promise.resolve({ name: "python3", display_name: "Python 3", language: "python" }),
          status: "idle",
          statusChanged: signal,
          connectionStatusChanged: signal,
          iopubMessage: signal,
          requestKernelInfo: t.mock.fn(
            (
              (value) => () =>
                Promise.resolve(value)
            )({
              content: { language_info: { name: "python" } },
            }),
          ),
        },
      };
      const managers = {
        sessionManager: { dispose: t.mock.fn() },
        kernelManager: { dispose: t.mock.fn() },
      };
      const context = { grammar: { name: "Python", scopeName: "source.python" } };
      const staleFlow = picker._beginFlow(null, context);
      staleFlow.gatewayName = "test";
      const pending = picker.onSessionChosen(session, managers, staleFlow, ownsKernelProcess);
      picker._beginFlow(null, { grammar: context.grammar });

      await pending;

      assert.equal(chosen.mock.callCount(), 0);
      assert.ok(session.dispose.mock.callCount() > 0);
      assert.equal(session.shutdown.mock.callCount(), ownsKernelProcess ? 1 : 0);
      assert.ok(managers.sessionManager.dispose.mock.callCount() > 0);
      assert.ok(managers.kernelManager.dispose.mock.callCount() > 0);
    });
  }
});
