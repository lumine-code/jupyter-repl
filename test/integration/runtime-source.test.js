const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const RequestHandle = require("../../lib/execution/request-handle");
const { retireRequest } = RequestHandle;
const { Emitter, CompositeDisposable, Disposable } = require("lumine");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  parseSymbol,
  queryRuntimeSource,
  buildSourceQuery,
  MAX_STDOUT_BYTES,
} = require("../../lib/execution/runtime-source");

function kernel() {
  const events = new Emitter();
  const lifecycle = new Emitter();
  return {
    language: "python",
    executionState: "idle",
    connectionState: "ready",
    generation: 1,
    isDestroyed: () => false,
    requests: [],
    events,
    lifecycle,
    onDidDestroy: (callback) => events.on("destroy", callback),
    onDidChangeGeneration: (callback) => events.on("generation", callback),
    onDidChangeConnectionState: (callback) => lifecycle.on("change", callback),
    request(descriptor) {
      let receive = null;
      let disposed = false;
      const queued = [];
      const subscriptions = new CompositeDisposable();
      const record = {
        code: descriptor.code,
        receive: (message) => {
          if (disposed) return;
          if (receive) receive(message);
          else queued.push(message);
        },
      };
      this.requests.push(record);
      const handle = new RequestHandle({
        ...descriptor,
        generation: this.generation,
        start: (callback) => {
          receive = callback;
          for (const message of queued.splice(0)) receive(message);
          return new Disposable(() => {
            disposed = true;
            receive = null;
            queued.length = 0;
          });
        },
        onFinish: () => subscriptions.dispose(),
      });
      subscriptions.add(
        events.on("destroy", () => retireRequest(handle, "Session destroyed")),
        events.on("generation", () => retireRequest(handle, "Session restarted")),
      );
      return handle;
    },
  };
}

function marker(request) {
  return JSON.parse(/"_marker":\s*("(?:\\.|[^"\\])*")/.exec(request.code)[1]);
}

const target = () => ({
  filename: "/workspace/source.py",
  line: 4,
  source: "def target():\n    return 42\n",
  executionCount: 3,
  rawSource: "def target():\n    return 42\n",
});

function answer(request, value = target(), idleFirst = false) {
  const frame = marker(request) + JSON.stringify(value) + "\n";
  request.receive({
    output_type: "stream",
    name: "stdout",
    text: "unrelated stdout\n" + frame.slice(0, 25),
  });
  request.receive({
    output_type: "stream",
    name: "stdout",
    text: [frame.slice(25, 70), frame.slice(70)],
  });
  const idle = { output_type: "status", execution_state: "idle" };
  const reply = { stream: "status", data: "ok" };
  request.receive(idleFirst ? idle : reply);
  request.receive(idleFirst ? reply : idle);
}

describe("runtime source symbol parsing", () => {
  it("accepts Unicode identifiers and static dotted attributes", () => {
    assert.deepEqual(parseSymbol("对象.μέθοδος"), ["对象", "μέθοδος"]);
    assert.deepEqual(parseSymbol("  data._method  "), ["data", "_method"]);
    assert.deepEqual(parseSymbol("match.type"), ["match", "type"]);
  });

  it("declines expressions, calls, subscripts, literals and keywords", () => {
    for (const text of [
      "fn()",
      "items[0]",
      "a + b",
      "x; y",
      "obj..field",
      ".field",
      "obj.",
      "'x'",
      "None",
      "class",
      "a\nb",
      "1x",
      "a".repeat(513),
    ]) {
      assert.equal(parseSymbol(text), null, text);
    }
  });
});

describe("runtime source request lifetime", () => {
  let source;
  beforeEach(() => (source = kernel()));
  afterEach(() => {
    source.events.emit("destroy");
    source.events.dispose();
    source.lifecycle.dispose();
  });

  it("assembles the marked payload and waits for both channels in either order", async () => {
    for (const idleFirst of [false, true]) {
      const result = queryRuntimeSource(source, "data.method");
      answer(source.requests.at(-1), target(), idleFirst);
      assert.deepEqual(await result, target());
    }
  });

  it("declines unavailable, busy, non-Python and invalid-symbol requests without sending", async () => {
    assert.equal(await queryRuntimeSource(null, "target"), null);
    source.executionState = "busy";
    assert.equal(await queryRuntimeSource(source, "target"), null);
    source.executionState = "idle";
    source.language = "julia";
    assert.equal(await queryRuntimeSource(source, "target"), null);
    source.language = "python";
    assert.equal(await queryRuntimeSource(source, "target()"), null);
    assert.equal(source.requests.length, 0);
  });

  it("keeps only one owned request and does not share another caller's lifetime", async () => {
    const first = queryRuntimeSource(source, "target");
    assert.equal(await queryRuntimeSource(source, "target", { isCurrent: () => true }), null);
    assert.equal(await queryRuntimeSource(source, "other"), null);
    answer(source.requests[0]);
    assert.deepEqual(await first, target());
    const second = queryRuntimeSource(source, "other");
    answer(source.requests[1]);
    assert.deepEqual(await second, target());
  });

  it("releases a timed-out observation and leaves physical serialization to the runtime", async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });

    const first = queryRuntimeSource(source, "target", { timeoutMs: 100 });
    await Promise.resolve();
    t.mock.timers.tick(100);
    assert.equal(await first, null);
    const next = queryRuntimeSource(source, "target");
    answer(source.requests[0], { ...target(), source: "late prior query" });
    answer(source.requests[1]);
    assert.deepEqual(await next, target());
  });

  it("settles deactivation aborts immediately and ignores their later answers", async () => {
    const controller = new AbortController();
    const result = queryRuntimeSource(source, "target", { signal: controller.signal });
    controller.abort();
    assert.equal(await result, null);
    answer(source.requests[0]);
    assert.equal(source.events.getTotalListenerCount(), 0);
    assert.equal(source.lifecycle.getTotalListenerCount(), 0);
  });

  it("rejects changed editor lifetimes and reused post-restart counts", async () => {
    let current = true;
    const result = queryRuntimeSource(source, "target", { isCurrent: () => current });
    current = false;
    answer(source.requests[0]);
    assert.equal(await result, null);
    const restarting = queryRuntimeSource(source, "target");
    source.events.emit("generation", ++source.generation);
    assert.equal(await restarting, null);
    const next = queryRuntimeSource(source, "target");
    answer(source.requests[1], { ...target(), source: "old process" });
    answer(source.requests[2]);
    assert.deepEqual(await next, target());
  });

  it("cancels transport lifecycle changes and generation replacement", async () => {
    const recovering = queryRuntimeSource(source, "target");
    source.lifecycle.emit("change", "recovering");
    assert.equal(await recovering, null);
    const replaced = queryRuntimeSource(source, "target");
    source.generation++;
    answer(source.requests[1]);
    assert.equal(await replaced, null);
  });

  it("bounds stdout and rejects unmarked or malformed data", async () => {
    const oversized = queryRuntimeSource(source, "target");
    source.requests[0].receive({
      output_type: "stream",
      name: "stdout",
      text: "x".repeat(MAX_STDOUT_BYTES + 1),
    });
    assert.equal(await oversized, null);
    answer(source.requests[0]);
    const unmarked = queryRuntimeSource(source, "target");
    source.requests[1].receive({
      output_type: "stream",
      name: "stdout",
      text: JSON.stringify(target()),
    });
    source.requests[1].receive({ stream: "status", data: "ok" });
    source.requests[1].receive({ output_type: "status", execution_state: "idle" });
    assert.equal(await unmarked, null);
    const invalid = queryRuntimeSource(source, "target");
    answer(source.requests[2], { filename: "/source.py", line: 0, source: "bad" });
    assert.equal(await invalid, null);
  });

  it("contains send errors and releases its request slot", async (t) => {
    t.mock.method(source, "request", () => {
      throw new Error("gone");
    });
    assert.equal(await queryRuntimeSource(source, "target"), null);
    source.request.mock.restore();
    const next = queryRuntimeSource(source, "target");
    answer(source.requests[0]);
    assert.deepEqual(await next, target());
  });
});

function findPython() {
  // Loading ordinary specs must not start an interpreter from the user's PATH.
  if (process.env.LUMINE_TEST_LIVE_PYTHON !== "true") return null;
  for (const candidate of ["python", "python3"]) {
    try {
      if (
        /Python 3/.test(
          execFileSync(candidate, ["--version"], {
            encoding: "utf8",
            timeout: 10000,
            windowsHide: true,
          }),
        )
      )
        return candidate;
    } catch {}
  }
  throw new Error("Live Python integration was enabled, but Python 3 is unavailable.");
}
const python = findPython();

if (python)
  describe("static Python runtime source lookup", () => {
    let directory;
    let filename;
    let setup;
    beforeEach(() => {
      directory = fs.mkdtempSync(path.join(os.tmpdir(), "jupyter-runtime-source-"));
      filename = path.join(directory, "fixture.py");
      fs.writeFileSync(
        filename,
        `import functools\nclass Example:\n    def method(self):\n        return 42\n    @property\n    def dangerous(self):\n        raise RuntimeError("property was executed")\n    @staticmethod\n    def static():\n        return 1\n    @classmethod\n    def class_method(cls):\n        return 2\n@functools.lru_cache()\ndef decorated():\n    return 3\ndef μέθοδος():\n    return 4\n`,
      );
      setup = `import importlib.util, json\nspec = importlib.util.spec_from_file_location('fixture', ${JSON.stringify(filename)})\nfixture = importlib.util.module_from_spec(spec)\n__import__('sys').modules['fixture'] = fixture\nspec.loader.exec_module(fixture)\nobj = fixture.Example()\ntarget = fixture.decorated\n`;
    });
    afterEach(() => {
      fs.rmSync(filename, { force: true });
      fs.rmdirSync(directory);
    });

    function lookup(symbol, extra = "", checks = "") {
      const { code, marker: prefix } = buildSourceQuery(parseSymbol(symbol), "python-spec");
      const harness = `${setup}\n${extra}\n${code}\n${checks}\n`;
      const output = execFileSync(python, ["-B", "-c", harness], {
        windowsHide: true,
        encoding: "utf8",
        timeout: 15000,
      });
      return JSON.parse(output.slice(output.lastIndexOf(prefix) + prefix.length).split("\n", 1)[0]);
    }

    it("locates functions, instance/static/class methods, classes and modules", () => {
      for (const [symbol, line] of [
        ["obj.method", 3],
        ["obj.static", 8],
        ["obj.class_method", 11],
        ["fixture.Example", 2],
        ["fixture", 1],
        ["fixture.μέθοδος", 17],
      ]) {
        const found = lookup(symbol);
        assert.equal(found.filename, filename, symbol);
        assert.equal(found.line, line, symbol);
      }
    });

    it("unwraps decorators and reads property getter metadata without invoking it", () => {
      assert.equal(lookup("target").line, 14);
      const property = lookup("obj.dangerous");
      assert.equal(property.line, 5);
      assert.ok(property.source.includes("def dangerous"));
      assert.equal(lookup("obj.dangerous.value"), null);
    });

    it("never invokes __getattr__, __getattribute__ or fake __class__ properties", () => {
      const extra = `_touched = []\nclass Bomb:\n    def __getattribute__(self, name):\n        _touched.append(name)\n        raise RuntimeError('attribute hook executed')\n    def __getattr__(self, name):\n        _touched.append(name)\n        raise RuntimeError('missing attribute hook executed')\n    @property\n    def __class__(self):\n        _touched.append('__class__')\n        raise RuntimeError('class property executed')\nbomb = Bomb()\n`;
      assert.equal(lookup("bomb.missing", extra, "assert _touched == []"), null);
      assert.equal(lookup("bomb", extra, "assert _touched == []"), null);
    });

    it("declines builtins and unknown names while preserving the user namespace", () => {
      assert.equal(lookup("len"), null);
      assert.equal(lookup("missing"), null);
      const { code, marker: prefix } = buildSourceQuery(["target"], "python-spec");
      const harness = `${setup}\nexec = globals = inspect = print = 123\nbefore = set((lambda: None).__globals__)\n${code}\nassert set((lambda: None).__globals__) - {'before'} == before\n`;
      const output = execFileSync(python, ["-B", "-c", harness], {
        windowsHide: true,
        encoding: "utf8",
        timeout: 15000,
      });
      assert.equal(
        JSON.parse(output.slice(output.lastIndexOf(prefix) + prefix.length).split("\n", 1)[0])
          .filename,
        filename,
      );
    });
  });
