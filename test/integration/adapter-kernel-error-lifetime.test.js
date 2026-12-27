const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Notebook kernel discovery error lifetime", () => {
  let integration, editor, service, manager, rejectDiscovery, notifications;
  const settle = async () => {
    for (let index = 0; index < 20; index++) await Promise.resolve();
  };
  beforeEach(async (t) => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    await lumine.packages.activatePackage("jupyter-repl");
    integration = require("../../lib/adapters/adapter-integration");
    integration.activateAdapterIntegration();
    editor = await lumine.workspace.open();
    const adapter = {
      getPaneItem: () => editor,
      getKernelOwner: () => editor,
      getPath: () => editor.getPath(),
      getMetadata: () => ({}),
      getKernelLanguage: () => "python",
      getKernelGrammar: () => editor.getGrammar(),
      getRunTargets: () => [],
      getRunTarget: () => null,
    };
    service = {
      getActiveAdapter: () => adapter,
      getAdapterForItem: (item) => (item === editor ? adapter : null),
    };
    manager = {
      getAllKernelSpecs: t.mock.fn(
        () =>
          new Promise((_resolve, reject) => {
            rejectDiscovery = reject;
          }),
      ),
    };
    notifications = t.mock.method(lumine.notifications, "addError", () => {});
  });
  afterEach(async () => {
    integration.disposeAdapterIntegration();
    await lumine.packages.deactivatePackage("jupyter-repl");
    editor.destroy();
  });
  for (const route of ["start", "run"]) {
    const begin = () =>
      route === "start"
        ? integration.startAdapterKernel([service], manager)
        : integration.runAdapterTargets([service], manager);
    it(`ignores a retired ${route} discovery rejection after a replacement integration becomes active`, async () => {
      begin();
      await settle();
      assert.equal(manager.getAllKernelSpecs.mock.callCount(), 1);
      integration.disposeAdapterIntegration();
      integration.activateAdapterIntegration();
      rejectDiscovery(new Error("Obsolete kernel discovery"));
      await settle();
      assert.equal(notifications.mock.callCount(), 0);
    });
    it(`still reports the current ${route} discovery error`, async () => {
      begin();
      await settle();
      rejectDiscovery(new Error("Current kernel discovery"));
      await settle();
      assert.equal(notifications.mock.callCount(), 1);
      assert.equal(notifications.mock.calls.at(-1).arguments[1].detail, "Current kernel discovery");
    });
  }
});
