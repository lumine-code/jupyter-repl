const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Kernel idle transition ownership", () => {
  let Kernel, KernelTransport, kernels;
  beforeEach(async () => {
    await lumine.packages.activatePackage("jupyter-repl");
    Kernel = require("../../lib/kernel");
    KernelTransport = require("../../lib/kernel-transport");
    kernels = [];
  });
  afterEach(async () => {
    for (const kernel of kernels) kernel.destroy();
    await lumine.packages.deactivatePackage("jupyter-repl");
  });
  const create = () => {
    const transport = new KernelTransport({ language: "python", display_name: "Controlled" }, null);
    transport.setLifecycle("ready");
    const kernel = new Kernel(transport);
    kernels.push(kernel);
    return { kernel, transport };
  };
  for (const phase of ["execution", "status"]) {
    it(`does not emit a later idle event or throw when a ${phase} observer destroys the kernel`, (t) => {
      const { kernel, transport } = create();
      transport.setExecutionState("busy");
      const idle = t.mock.fn();
      transport.onDidBecomeIdle(idle);
      if (phase === "execution")
        kernel.onDidChangeExecutionState((state) => {
          if (state === "idle") kernel.destroy();
        });
      else
        kernel.onDidChangeStatus(() => {
          if (transport.executionState === "idle") kernel.destroy();
        });
      assert.doesNotThrow(() => transport.setExecutionState("idle"));
      assert.equal(idle.mock.callCount(), 0);
      assert.equal(transport.lifecycle, "dead");
    });
  }
  it("still publishes a normal current idle transition once", (t) => {
    const { transport } = create();
    const idle = t.mock.fn();
    transport.onDidBecomeIdle(idle);
    transport.setExecutionState("busy");
    transport.setExecutionState("idle");
    transport.setExecutionState("idle");
    assert.equal(idle.mock.callCount(), 1);
  });

  it("does not publish an obsolete idle after its state observer begins new work", (t) => {
    const { kernel, transport } = create();
    transport.setExecutionState("busy");
    const idle = t.mock.fn();
    transport.onDidBecomeIdle(idle);
    kernel.onDidChangeExecutionState((state) => {
      if (state === "idle") transport.setExecutionState("busy");
    });
    transport.setExecutionState("idle");
    assert.equal(transport.executionState, "busy");
    assert.equal(idle.mock.callCount(), 0);
  });
});
