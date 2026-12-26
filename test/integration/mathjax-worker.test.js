const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { createRequire } = require("node:module");
const requireCurrent = createRequire(path.join(__dirname, "../..", "package.json"));

class FakeWorker extends EventTarget {
  constructor() {
    super();
    this.requests = [];
    this.terminations = 0;
  }

  postMessage(request) {
    this.requests.push(request);
  }

  terminate() {
    this.terminations++;
  }

  reply(request, result = {}) {
    this.onmessage?.({ data: { id: request.id, ...result } });
  }
}

function fakeTime(t) {
  let now = 0;
  let nextId = 0;
  const timers = new Map();
  t.mock.method(globalThis, "setTimeout", (callback, delay) => {
    const id = ++nextId;
    timers.set(id, { callback, at: now + delay });
    return id;
  });
  t.mock.method(globalThis, "clearTimeout", (id) => timers.delete(id));
  return (delta) => {
    now += delta;
    for (const [id, timer] of [...timers]) {
      if (timer.at > now) continue;
      timers.delete(id);
      timer.callback();
    }
  };
}

// Rendering/font regressions use the real worker in latex.test.js. These tests
// make worker failure and disposal deterministic without loading MathJax.
describe("the persistent MathJax worker client", () => {
  let MathJaxClient, client, createWorker, workers;

  beforeEach((t) => {
    ({ MathJaxClient } = requireCurrent("./lib/mathjax-client"));
    workers = [];
    createWorker = t.mock.fn(() => {
      const worker = new FakeWorker();
      workers.push(worker);
      return worker;
    });
    client = new MathJaxClient({ createWorker });
  });

  afterEach(() => client.dispose());

  it("starts lazily and warms the same worker only once", async () => {
    assert.equal(createWorker.mock.callCount(), 0);
    let warmed = false;
    const first = client.warm().then(() => {
      warmed = true;
    });
    const second = client.warm();
    const worker = workers[0];
    assert.equal(createWorker.mock.callCount(), 1);
    assert.equal(worker.requests.length, 1);
    assert.equal(worker.requests[0].type, "warm");
    await Promise.resolve();
    assert.equal(warmed, false);

    worker.reply(worker.requests[0]);
    await Promise.all([first, second]);
    assert.equal(warmed, true);
    await client.warm();
    assert.equal(worker.requests.length, 1);
    assert.equal(createWorker.mock.callCount(), 1);
  });

  it("sends complete bundles in caller order through one worker", async () => {
    const first = client.render("$a$ and $b$");
    const second = client.render("$c$");
    const worker = workers[0];
    assert.equal(createWorker.mock.callCount(), 1);
    assert.deepEqual(
      worker.requests.map(({ type, source }) => ({ type, source })),
      [
        { type: "render", source: "$a$ and $b$" },
        { type: "render", source: "$c$" },
      ],
    );
    const firstRuns = [{ kind: "text", text: "first bundle" }];
    const secondRuns = [{ kind: "text", text: "second bundle" }];
    worker.reply(worker.requests[0], { runs: firstRuns });
    worker.reply(worker.requests[1], { runs: secondRuns });
    assert.deepEqual(await first, firstRuns);
    assert.deepEqual(await second, secondRuns);

    const later = client.render("$d$");
    worker.reply(worker.requests[2], { runs: [] });
    assert.deepEqual(await later, []);
    assert.equal(createWorker.mock.callCount(), 1);
  });

  it("matches replies to their requests even if they arrive out of order", async () => {
    const first = client.render("$a$");
    const second = client.render("$b$");
    const worker = workers[0];
    assert.notEqual(worker.requests[0].id, worker.requests[1].id);
    const firstRuns = [{ kind: "text", text: "a" }];
    const secondRuns = [{ kind: "text", text: "b" }];
    worker.reply(worker.requests[1], { runs: secondRuns });
    worker.reply(worker.requests[0], { runs: firstRuns });
    assert.deepEqual(await first, firstRuns);
    assert.deepEqual(await second, secondRuns);
  });

  it("rejects an individual conversion failure and keeps the worker usable", async () => {
    const failed = client.render("$a$").catch((error) => error);
    const valid = client.render("$b$");
    const worker = workers[0];
    worker.reply(worker.requests[0], { error: { message: "conversion failed" } });
    const runs = [{ kind: "text", text: "b" }];
    worker.reply(worker.requests[1], { runs });
    assert.equal((await failed).message, "conversion failed");
    assert.deepEqual(await valid, runs);
    assert.ok(worker.terminations === 0);
    assert.equal(createWorker.mock.callCount(), 1);
  });

  it("retries a failed initialization without replacing a healthy worker", async () => {
    const failed = client.warm().catch((error) => error);
    const worker = workers[0];
    worker.reply(worker.requests[0], { error: { message: "initialization failed" } });
    assert.equal((await failed).message, "initialization failed");
    const retry = client.warm();
    assert.equal(worker.requests[1].type, "warm");
    worker.reply(worker.requests[1]);
    await retry;
    assert.equal(createWorker.mock.callCount(), 1);
    assert.ok(worker.terminations === 0);
  });

  it("rejects malformed results and retires the worker instead of leaving queued work pending", async () => {
    const first = client.render("$a$").catch((error) => error);
    const second = client.render("$b$").catch((error) => error);
    const worker = workers[0];
    worker.reply(worker.requests[0], { runs: { unexpected: "object" } });
    for (const outcome of await Promise.all([first, second])) {
      assert.ok(outcome.message.includes("invalid result"));
    }
    assert.equal(worker.terminations, 1);
    const retry = client.render("$c$");
    workers[1].reply(workers[1].requests[0], { runs: [] });
    assert.deepEqual(await retry, []);
  });

  it("rejects every pending request on a worker error and allows a fresh warm-up", async () => {
    const warm = client.warm().catch((error) => error);
    const first = client.render("$a$").catch((error) => error);
    const second = client.render("$b$").catch((error) => error);
    const failedWorker = workers[0];
    failedWorker.onerror({ message: "worker crashed", preventDefault() {} });
    for (const outcome of await Promise.all([warm, first, second])) {
      assert.ok(outcome.message.includes("worker crashed"));
    }
    assert.equal(failedWorker.terminations, 1);

    const retry = client.warm();
    const replacement = workers[1];
    assert.equal(replacement.requests[0].type, "warm");
    replacement.reply(replacement.requests[0]);
    await retry;
    const rendered = client.render("$c$");
    replacement.reply(replacement.requests[1], { runs: [] });
    assert.deepEqual(await rendered, []);
    assert.equal(createWorker.mock.callCount(), 2);
  });

  it("releases the real Chromium worker on messageerror and renders with a fresh worker", async (t) => {
    client.dispose();
    client = new MathJaxClient();
    const createUrl = t.mock.method(URL, "createObjectURL");
    const revokeUrl = t.mock.method(URL, "revokeObjectURL");
    const warmed = client.warm();
    const failedUrl = createUrl.mock.calls.at(-1).result;
    await warmed;
    const failedWorker = client.record.worker;
    const terminate = t.mock.method(failedWorker, "terminate");
    const pending = Promise.allSettled([client.render("$a$"), client.render("$b$")]);
    assert.equal(client.pending.size, 2);

    failedWorker.dispatchEvent(new MessageEvent("messageerror"));

    assert.equal(client.record, null);
    assert.ok(client.pending.size === 0);
    // Let afterEach retire the worker if the Chromium event was not handled.
    // Awaiting the requests in that case would wait for MathJax or its timeout.
    if (client.record) return;
    for (const outcome of await pending) {
      assert.equal(outcome.status, "rejected");
      assert.equal(outcome.reason?.message, "MathJax worker result could not be read");
    }

    const replacementWarm = client.warm();
    assert.notEqual(replacementWarm, warmed);
    const retry = client.render("$c$");
    assert.notEqual(client.record.worker, failedWorker);
    failedWorker.dispatchEvent(new MessageEvent("messageerror"));
    await replacementWarm;
    const runs = await retry;
    assert.equal(runs.length, 1);
    assert.equal(runs[0]?.kind, "math");
    assert.ok(runs[0]?.svg.includes("<svg"));
    assert.equal(terminate.mock.callCount(), 1);
    assert.deepEqual(
      revokeUrl.mock.calls.map((call) => call.arguments).filter(([url]) => url === failedUrl),
      [[failedUrl]],
    );
  });

  it("ignores replies from a retired worker while its replacement is rendering", async () => {
    const failed = client.render("$old$").catch((error) => error);
    const oldWorker = workers[0];
    const oldReceive = oldWorker.onmessage;
    oldWorker.onerror({ message: "worker crashed", preventDefault() {} });
    assert.ok((await failed) instanceof Error);

    let settled = false;
    const next = client.render("$new$").then((runs) => {
      settled = true;
      return runs;
    });
    const replacement = workers[1];
    oldReceive({ data: { id: replacement.requests[0].id, runs: [{ kind: "text", text: "old" }] } });
    await Promise.resolve();
    assert.equal(settled, false);
    const newRuns = [{ kind: "text", text: "new" }];
    replacement.reply(replacement.requests[0], { runs: newRuns });
    assert.deepEqual(await next, newRuns);
  });

  it("settles pending work and permanently retires the client on disposal", async () => {
    const warm = client.warm().catch((error) => error);
    const rendering = client.render("$a$").catch((error) => error);
    const worker = workers[0];
    client.dispose();
    client.dispose();
    for (const outcome of await Promise.all([warm, rendering])) {
      assert.ok(outcome instanceof Error);
    }
    assert.equal(worker.terminations, 1);
    await assert.rejects(client.warm());
    await assert.rejects(client.render("$b$"));
    assert.equal(createWorker.mock.callCount(), 1);
  });

  it("releases the worker's bootstrap resource on failure and disposal", async (t) => {
    client.dispose();
    const releases = [];
    createWorker.mock.mockImplementation(() => {
      const worker = new FakeWorker();
      const dispose = t.mock.fn();
      workers.push(worker);
      releases.push(dispose);
      return { worker, dispose };
    });
    client = new MathJaxClient({ createWorker });
    const failed = client.render("$a$").catch((error) => error);
    workers[0].onerror({ message: "worker crashed", preventDefault() {} });
    await failed;
    assert.equal(releases[0].mock.callCount(), 1);

    const next = client.render("$b$").catch((error) => error);
    client.dispose();
    await next;
    assert.equal(releases[1].mock.callCount(), 1);
    assert.deepEqual(
      workers.map((worker) => worker.terminations),
      [1, 1],
    );
  });

  it("allows another attempt after worker construction fails", async () => {
    createWorker.mock.mockImplementation(() => {
      throw new Error("worker construction failed");
    });
    await assert.rejects(
      client.warm(),
      (error) => error instanceof Error && error.message === "worker construction failed",
    );
    createWorker.mock.mockImplementation(() => {
      const worker = new FakeWorker();
      workers.push(worker);
      return worker;
    });
    const retry = client.render("$a$");
    const worker = workers[0];
    worker.reply(worker.requests[0], { runs: [] });
    assert.deepEqual(await retry, []);
  });

  it("settles all requests when posting to the worker fails", async (t) => {
    const warm = client.warm().catch((error) => error);
    const worker = workers[0];
    t.mock.method(worker, "postMessage", () => {
      throw new Error("post failed");
    });
    const rendering = client.render("$a$").catch((error) => error);
    for (const outcome of await Promise.all([warm, rendering])) {
      assert.ok(outcome.message.includes("post failed"));
    }
    assert.equal(worker.terminations, 1);
  });

  it("times out a silent worker even while more requests are queued", async (t) => {
    const advance = fakeTime(t);
    client.dispose();
    client = new MathJaxClient({ createWorker, timeoutMs: 100 });
    const first = client.render("$a$").catch((error) => error);
    advance(60);
    const second = client.render("$b$").catch((error) => error);
    advance(40);
    for (const outcome of await Promise.all([first, second])) {
      assert.ok(outcome.message.includes("stopped responding"));
    }
    assert.equal(workers[0].terminations, 1);
    const retry = client.render("$c$");
    workers[1].reply(workers[1].requests[0], { runs: [] });
    assert.deepEqual(await retry, []);
  });

  it("allows queued work to finish while valid replies keep making progress", async (t) => {
    const advance = fakeTime(t);
    client.dispose();
    client = new MathJaxClient({ createWorker, timeoutMs: 100 });
    const first = client.render("$a$");
    let settled = false;
    const second = client.render("$b$").then((runs) => {
      settled = true;
      return runs;
    });
    const worker = workers[0];
    advance(60);
    worker.reply(worker.requests[0], { runs: [] });
    assert.deepEqual(await first, []);
    advance(60);
    await Promise.resolve();
    assert.equal(settled, false);
    assert.ok(worker.terminations === 0);
    worker.reply(worker.requests[1], { runs: [] });
    assert.deepEqual(await second, []);
    advance(1000);
    assert.ok(worker.terminations === 0);
  });

  it("does not count unknown replies as progress for a stalled request", async (t) => {
    const advance = fakeTime(t);
    client.dispose();
    client = new MathJaxClient({ createWorker, timeoutMs: 100 });
    const rendering = client.render("$a$").catch((error) => error);
    const worker = workers[0];
    advance(60);
    worker.reply({ id: "unknown request" }, { runs: [] });
    advance(40);
    assert.ok((await rendering).message.includes("stopped responding"));
    assert.equal(worker.terminations, 1);
  });
});
