const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { createRequire } = require("node:module");

describe("Jupyter registration helper ownership", () => {
  afterEach(async () => {
    if (lumine.packages.isPackageLoaded("jupyter-repl"))
      await lumine.packages.unloadPackage("jupyter-repl");
  });

  it("shares cold spyable helper objects with activation and replaces them on reload", async (t) => {
    const packagePath = lumine.packages.resolvePackagePath("jupyter-repl");
    if (lumine.packages.isPackageLoaded("jupyter-repl"))
      await lumine.packages.unloadPackage("jupyter-repl");
    const firstRequire = createRequire(path.join(packagePath, "package.json"));
    const input = firstRequire("./lib/ui/input-controller");
    const mcp = firstRequire("./lib/services/provided/mcp-tools");
    const bootstrap = firstRequire("./lib/workspace-commands");
    const firstInputFactory = input.createInputController;
    const firstMcpFactory = mcp.createMcpTools;
    assert.equal(input, bootstrap.inputController);
    assert.equal(mcp, bootstrap.mcpTools);
    assert.deepEqual(Object.keys(input), ["createInputController"]);
    assert.deepEqual(Object.keys(mcp), ["createMcpTools"]);
    const createInput = t.mock.method(input, "createInputController");
    const createTools = t.mock.method(mcp, "createMcpTools");
    const pack = await lumine.packages.activatePackage("jupyter-repl");
    pack.mainModule.provideMcpTools();
    assert.equal(createInput.mock.callCount(), 1);
    assert.equal(createTools.mock.callCount(), 1);
    await lumine.packages.unloadPackage("jupyter-repl");
    const current = await lumine.packages.activatePackage("jupyter-repl");
    const currentRequire = createRequire(path.join(current.path, "package.json"));
    const currentBootstrap = currentRequire("./lib/workspace-commands");
    assert.equal(currentRequire("./lib/ui/input-controller"), currentBootstrap.inputController);
    assert.equal(currentRequire("./lib/services/provided/mcp-tools"), currentBootstrap.mcpTools);
    assert.notEqual(currentBootstrap.inputController.createInputController, firstInputFactory);
    assert.notEqual(currentBootstrap.mcpTools.createMcpTools, firstMcpFactory);
  });
});
