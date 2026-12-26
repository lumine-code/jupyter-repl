const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { Emitter, Disposable } = require("lumine");
let createInputController;

function fakeProvider(kernels = []) {
  const emitter = new Emitter();
  return {
    emitter,
    getRunningKernels: () => kernels,
    getActiveKernel: () => kernels[0] || null,
    getFilesForKernel: () => [],
    observeActiveKernel(callback) {
      callback(kernels[0] || null);
      return new Disposable();
    },
    onDidChangeKernels: (callback) => emitter.on("did-change-kernels", callback),
  };
}

describe("UI ownership of kernel input", () => {
  let tools, provider, emitter, views;
  beforeEach(async (t) => {
    ({ createInputController } = require("../../lib/ui/input-controller"));
    const InputView = require("../../lib/input-view");
    views = [];
    emitter = new Emitter();
    const session = {
      id: "session-input",
      isDestroyed: () => false,
      onDidRequestInput: (callback) => emitter.on("input", callback),
      onDidChangeGeneration: (callback) => emitter.on("generation", callback),
      onDidDestroy: (callback) => emitter.on("destroy", callback),
    };
    provider = fakeProvider([session]);
    tools = createInputController({
      getProvider: () => provider,
    });
    t.mock.method(InputView.prototype, "attach", function () {
      views.push(this);
    });
    tools.activate();
    await Promise.resolve();
  });
  afterEach(() => {
    tools.dispose();
    emitter.dispose();
    provider.emitter.dispose();
  });

  function request(t) {
    const closed = new Emitter();
    const input = {
      prompt: "Name: ",
      password: true,
      reply: t.mock.fn(),
      onDidClose: (callback) => closed.on("closed", callback),
    };
    emitter.emit("input", input);
    return { input, closed };
  }

  it("creates an input view only when requested and sends confirmation once", (t) => {
    assert.deepEqual(views, []);
    const { input, closed } = request(t);
    views[0].miniEditor.setText("answer");
    views[0].confirm();
    views[0].confirm();
    assert.deepEqual(
      input.reply.mock.calls.map((call) => call.arguments),
      [["answer"]],
    );
    assert.equal(views[0].closed, true);
    closed.dispose();
  });

  it("closes the view when its owning execution retires", (t) => {
    const { input, closed } = request(t);
    closed.emit("closed");
    views[0].confirm();
    assert.equal(views[0].closed, true);
    assert.equal(input.reply.mock.callCount(), 0);
    closed.dispose();
  });

  it("closes a pending prompt on generation replacement and controller disposal", (t) => {
    const first = request(t);
    emitter.emit("generation", 1);
    assert.equal(views[0].closed, true);
    const second = request(t);
    tools.dispose();
    assert.equal(views[1].closed, true);
    views[1].confirm();
    assert.equal(first.input.reply.mock.callCount(), 0);
    assert.equal(second.input.reply.mock.callCount(), 0);
    first.closed.dispose();
    second.closed.dispose();
  });
});
