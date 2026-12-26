const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Node fetch renderer compatibility", () => {
  it("loads standard Node Request, Headers, Response and streaming bodies without mutating Performance", async () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, "performance");
    const { Request, Headers, Response } = require("node-fetch");
    const { Readable } = require("node:stream");
    const request = new Request("https://controlled-gateway.invalid/", {
      method: "POST",
      headers: new Headers({ Cookie: "scratch=1" }),
      body: "body",
    });
    assert.equal(request.headers.get("Cookie"), "scratch=1");
    assert.equal(await request.text(), "body");
    const response = new Response(Readable.from([Buffer.from([0, 255])]));
    assert.deepEqual(Array.from(new Uint8Array(await response.arrayBuffer())), [0, 255]);
    assert.deepEqual(Object.getOwnPropertyDescriptor(globalThis, "performance"), original);
  });
});
