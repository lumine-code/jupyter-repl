const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const registry = require("../../lib/widgets/widget-registry");

// A widget-view output names a model id and nothing else, and there is no path
// from an output back to the kernel that produced it: an OutputStore holds no
// kernel, renderDisplay takes only the output, and one kernel serves every
// editor mapped to it. This index is what closes that gap, which is why it is
// dependency-free and safe to consult from the render path — the renderer must
// be able to ask whether a model is renderable before it commits to a media
// type, and it must do so without loading the widget bundle.

describe("the widget registry", () => {
  const managerA = { name: "a" };
  const managerB = { name: "b" };

  afterEach(() => {
    registry.releaseHost("kernel-1");
    registry.releaseHost("kernel-2");
    registry.releaseModelsOf(managerA);
    registry.releaseModelsOf(managerB);
  });

  it("answers with nothing for a model it has never seen", () => {
    assert.equal(registry.managerForModelId("unknown"), null);
  });

  it("resolves a claimed model to its manager", () => {
    registry.claimModel("m1", managerA);

    assert.equal(registry.managerForModelId("m1"), managerA);
  });

  it("keeps two managers' models apart", () => {
    registry.claimModel("m1", managerA);
    registry.claimModel("m2", managerB);

    assert.equal(registry.managerForModelId("m1"), managerA);
    assert.equal(registry.managerForModelId("m2"), managerB);
  });

  it("forgets a released model", () => {
    registry.claimModel("m1", managerA);
    registry.releaseModel("m1");

    assert.equal(registry.managerForModelId("m1"), null);
  });

  it("releases every model of one manager and leaves the others", () => {
    // What a kernel restart does: that kernel's models are gone, and every
    // other kernel in the window is untouched.
    registry.claimModel("m1", managerA);
    registry.claimModel("m2", managerA);
    registry.claimModel("m3", managerB);

    registry.releaseModelsOf(managerA);

    assert.equal(registry.managerForModelId("m1"), null);
    assert.equal(registry.managerForModelId("m2"), null);
    assert.equal(registry.managerForModelId("m3"), managerB);
  });

  describe("hosts", () => {
    it("resolves a registered host", () => {
      registry.registerHost("kernel-1", managerA);

      assert.equal(registry.managerForHost("kernel-1"), managerA);
    });

    it("cannot tell a live kernel from a restored document", () => {
      // The whole point of keying on an opaque host id: nothing downstream —
      // not the renderer, not managerForModelId — needs to know which it has.
      registry.registerHost("kernel-1", managerA);
      registry.registerHost("nb:/tmp/a.ipynb", managerB);

      assert.equal(registry.managerForHost("kernel-1"), managerA);
      assert.equal(registry.managerForHost("nb:/tmp/a.ipynb"), managerB);

      registry.releaseHost("nb:/tmp/a.ipynb");
    });

    it("takes that host's models with it when it is released", () => {
      registry.registerHost("kernel-1", managerA);
      registry.claimModel("m1", managerA);

      registry.releaseHost("kernel-1");

      assert.equal(registry.managerForHost("kernel-1"), null);
      assert.equal(registry.managerForModelId("m1"), null);
    });

    // This map holds its managers strongly, and a manager holds every model,
    // every view and their DOM. Releasing the host is the only thing that lets
    // any of it go.
    it("disconnects the manager it releases", () => {
      let disconnected = 0;
      const manager = { disconnect: () => disconnected++ };
      registry.registerHost("kernel-2", manager);

      registry.releaseHost("kernel-2");

      assert.equal(disconnected, 1);
      assert.equal(registry.managerForHost("kernel-2"), null);
    });

    it("still releases a manager whose teardown throws", (t) => {
      const manager = {
        disconnect() {
          throw new Error("boom");
        },
      };
      registry.registerHost("kernel-2", manager);
      registry.claimModel("m2", manager);
      t.mock.method(console, "error", () => {});

      registry.releaseHost("kernel-2");

      assert.equal(registry.managerForHost("kernel-2"), null);
      assert.equal(registry.managerForModelId("m2"), null);
    });

    it("releases a host that has no manager without complaining", () => {
      assert.doesNotThrow(() => registry.releaseHost("kernel-never-seen"));
    });
  });
});
