const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
// Kernel discovery and launching moved out of the abandoned `kernelspecs` and
// `spawnteract` packages and into this package's own lib/. Nothing else in the
// suite loads the two modules that consume them, so these specs exist to catch
// a broken import path — the one way that migration could fail silently until
// a user tries to start a kernel.
describe("kernel module wiring", () => {
  it("loads the kernel manager against the local kernelspecs module", () => {
    const { KernelManager } = require("../../lib/kernels/kernel-manager");
    assert.equal(typeof KernelManager, "function");
    assert.equal(typeof new KernelManager().update, "function");
  });

  it("loads the ZMQ kernel transport against the local launcher", () => {
    const ZMQKernel = require("../../lib/zmq-kernel");
    assert.equal(typeof ZMQKernel, "function");
  });

  it("exposes the launcher functions the transport imports by name", () => {
    const launcher = require("../../lib/kernels/kernel-launcher");
    assert.equal(typeof launcher.launchSpec, "function");
    assert.equal(typeof launcher.launchSpecFromConnectionInfo, "function");
  });
});
