const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Gateway authentication current SDK boundary", () => {
  let picker, ServerConnection;
  beforeEach(async (t) => {
    await lumine.packages.activatePackage("jupyter-repl");
    const WSKernelPicker = require("../../lib/ws-kernel-picker");
    ({ ServerConnection } = require("@jupyterlab/services"));
    picker = new WSKernelPicker(() => {});
    t.mock.method(picker, "loadSessions", async () => {});
  });
  afterEach(async () => {
    picker.destroy();
    await lumine.packages.deactivatePackage("jupyter-repl");
  });
  for (const kind of ["cookie", "token"]) {
    it(`passes entered ${kind} authentication to the actual SDK request boundary without a transfer`, async (t) => {
      const flow = picker._beginFlow(null, { filePath: "controlled.py" });
      flow.gatewayOptions = { baseUrl: "https://controlled-gateway.invalid/" };
      flow.credentialKind = kind;
      await picker.onCredential(kind === "cookie" ? "scratch=1" : "scratch-token");
      const settings = ServerConnection.makeSettings(flow.gatewayOptions);
      // Stub the outermost fetch on this private settings object, regardless
      // of whether the SDK captured Node's or Chromium's default implementation.
      const fetched = (settings.fetch = t.mock.fn(
        (
          (value) => () =>
            Promise.resolve(value)
        )({ ok: true }),
      ));
      await ServerConnection.makeRequest(
        "https://controlled-gateway.invalid/api/kernelspecs",
        { method: "GET" },
        settings,
      );
      const request = fetched.mock.calls.at(-1).arguments[0];
      assert.equal(
        request.headers.get(kind === "cookie" ? "Cookie" : "Authorization"),
        kind === "cookie" ? "scratch=1" : "token scratch-token",
      );
      assert.equal(picker.loadSessions.mock.callCount(), 1);
    });
  }
});
