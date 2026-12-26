const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const ChildProcess = require("child_process");
const { EventEmitter } = require("events");
const fs = require("fs");
const os = require("os");
const path = require("path");
const timers = require("node:timers");

const {
  PROCESS_TREE_EXIT_GRACE_MS,
  PROCESS_TREE_KILL_TIMEOUT_MS,
  killProcessTree,
  launchSpec,
  launchSpecFromConnectionInfo,
  writeConnectionFile,
} = require("../../lib/kernel-launcher");

// Kernel launching used to come from nteract's `spawnteract`, abandoned in
// 2020. These specs pin the parts of its contract this package relies on: the
// shape of the connection file, the `{connection_file}` argv substitution, and
// the cleanup-on-exit behaviour a caller can deliberately disable.
describe("kernel launcher", () => {
  let root;
  let savedRuntimeDir;
  let savedRunAsNode;
  const savedPathEnv = {};
  const PATH_ENV_KEYS = ["JUPYTER_DATA_DIR", "XDG_DATA_HOME", "XDG_RUNTIME_DIR"];

  // A kernel that exits immediately, so specs never leave a process behind.
  // `process.execPath` is Electron under the spec runner, so the stand-in
  // kernels only behave like `node -e` with ELECTRON_RUN_AS_NODE set, which
  // beforeEach puts in this process's environment for the children to inherit.
  function nodeSpec(script, ...args) {
    return { display_name: "spec kernel", argv: [process.execPath, "-e", script, ...args] };
  }

  function waitForExit(child) {
    return new Promise((resolve, reject) => {
      child.on("exit", (code) => resolve(code));
      child.on("error", reject);
    });
  }

  function fakeProcess(t, pid = 1234) {
    const child = new EventEmitter();
    child.pid = pid;
    child.exitCode = null;
    child.signalCode = null;
    child.kill = t.mock.fn();
    child.exit = (code = 0, signal = null) => {
      child.exitCode = code;
      child.signalCode = signal;
      child.emit("exit", code, signal);
    };
    return child;
  }

  function onPlatform(platform, callback) {
    const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { ...descriptor, value: platform });
    try {
      // killProcessTree captures the platform before returning its promise, so
      // restoring it here cannot change the asynchronous half of the operation.
      return callback();
    } finally {
      Object.defineProperty(process, "platform", descriptor);
    }
  }

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "jupyter-repl-launch-")));
    for (const key of PATH_ENV_KEYS) {
      savedPathEnv[key] = process.env[key];
      delete process.env[key];
    }
    savedRuntimeDir = process.env.JUPYTER_RUNTIME_DIR;
    // Point the runtime directory at a path that does not exist yet, so the
    // specs also cover creating it.
    process.env.JUPYTER_RUNTIME_DIR = path.join(root, "runtime");
    savedRunAsNode = process.env.ELECTRON_RUN_AS_NODE;
    process.env.ELECTRON_RUN_AS_NODE = "1";
  });

  afterEach(() => {
    for (const key of PATH_ENV_KEYS) {
      if (savedPathEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedPathEnv[key];
    }
    if (savedRuntimeDir === undefined) {
      delete process.env.JUPYTER_RUNTIME_DIR;
    } else {
      process.env.JUPYTER_RUNTIME_DIR = savedRuntimeDir;
    }
    if (savedRunAsNode === undefined) {
      delete process.env.ELECTRON_RUN_AS_NODE;
    } else {
      process.env.ELECTRON_RUN_AS_NODE = savedRunAsNode;
    }
    // Retries because Windows keeps a directory non-empty until the last handle on a child
    // closes, and `force` swallows only ENOENT.
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  describe("writeConnectionFile", () => {
    it("creates the runtime directory and writes the connection info to it", async () => {
      const { config, connectionFile } = await writeConnectionFile();

      assert.equal(fs.existsSync(connectionFile), true);
      assert.equal(path.dirname(connectionFile), process.env.JUPYTER_RUNTIME_DIR);
      assert.deepEqual(JSON.parse(fs.readFileSync(connectionFile, "utf8")), config);
    });

    const dataOverrides = ["JUPYTER_DATA_DIR"];
    if (process.platform !== "win32" && process.platform !== "darwin") {
      dataOverrides.push("XDG_DATA_HOME");
    }
    for (const variable of dataOverrides) {
      it(`creates a connection file beneath ${variable} when runtime overrides are unset`, async () => {
        const dataHome = path.join(root, "data");
        process.env[variable] = dataHome;
        delete process.env.JUPYTER_RUNTIME_DIR;
        const dataDir = variable === "XDG_DATA_HOME" ? path.join(dataHome, "jupyter") : dataHome;

        const { config, connectionFile } = await writeConnectionFile();

        assert.equal(path.dirname(connectionFile), path.join(dataDir, "runtime"));
        assert.deepEqual(JSON.parse(fs.readFileSync(connectionFile, "utf8")), config);
      });
    }

    it("describes all five channels on distinct ports", async () => {
      const { config } = await writeConnectionFile();

      const ports = [
        config.hb_port,
        config.control_port,
        config.shell_port,
        config.stdin_port,
        config.iopub_port,
      ];
      for (const port of ports) {
        assert.equal(typeof port, "number");
        assert.ok(port > 0);
      }
      // Distinctness is the whole reason the probes are held open together.
      assert.equal(new Set(ports).size, 5);
    });

    it("carries the signing key and transport the kernel protocol requires", async () => {
      const { config } = await writeConnectionFile();

      assert.equal(config.version, 5);
      assert.equal(typeof config.key, "string");
      assert.ok(config.key.length > 0);
      assert.equal(config.signature_scheme, "hmac-sha256");
      assert.equal(config.transport, "tcp");
      assert.equal(config.ip, "127.0.0.1");
    });

    it("gives each kernel its own connection file", async () => {
      const first = await writeConnectionFile();
      const second = await writeConnectionFile();

      assert.notEqual(first.connectionFile, second.connectionFile);
      assert.notEqual(first.config.key, second.config.key);
    });
  });

  describe("launchSpecFromConnectionInfo", () => {
    it("substitutes the connection file into argv, even through regexp-special paths", async () => {
      const report = path.join(root, "argv.txt");
      // `$&` is meaningful to String.replace's replacement string; a path
      // containing one must still arrive at the kernel verbatim.
      const connectionFile = path.join(root, "conn$&ection.json");
      fs.writeFileSync(connectionFile, "{}");

      const spec = nodeSpec(
        "require('fs').writeFileSync(process.argv[1], process.argv[2])",
        report,
        "{connection_file}",
      );
      const { spawn } = launchSpecFromConnectionInfo(spec, {}, connectionFile, {
        cleanupConnectionFile: false,
      });
      await waitForExit(spawn);

      assert.equal(fs.readFileSync(report, "utf8"), connectionFile);
    });

    it("returns the process synchronously once connection info exists", () => {
      const connectionFile = path.join(root, "sync.json");
      fs.writeFileSync(connectionFile, "{}");
      const config = { key: "abc" };

      const result = launchSpecFromConnectionInfo(nodeSpec(""), config, connectionFile, {
        cleanupConnectionFile: false,
      });

      assert.equal(typeof result.spawn.kill, "function");
      assert.equal(result.connectionFile, connectionFile);
      assert.equal(result.config, config);
      return waitForExit(result.spawn);
    });

    it("removes the connection file once the kernel exits", async () => {
      const connectionFile = path.join(root, "cleaned.json");
      fs.writeFileSync(connectionFile, "{}");

      const { spawn } = launchSpecFromConnectionInfo(nodeSpec(""), {}, connectionFile);
      await waitForExit(spawn);

      assert.equal(fs.existsSync(connectionFile), false);
    });

    it("keeps the connection file when cleanup is owned by the caller", async () => {
      const connectionFile = path.join(root, "kept.json");
      fs.writeFileSync(connectionFile, "{}");

      const { spawn } = launchSpecFromConnectionInfo(nodeSpec(""), {}, connectionFile, {
        cleanupConnectionFile: false,
      });
      await waitForExit(spawn);

      assert.equal(fs.existsSync(connectionFile), true);
    });

    it("does not leak the cleanup flag into the child process options", async () => {
      const report = path.join(root, "env.txt");
      const connectionFile = path.join(root, "env.json");
      fs.writeFileSync(connectionFile, "{}");

      const spec = nodeSpec(
        "require('fs').writeFileSync(process.argv[1], process.env.JUPYTER_SPEC_VAR || '')",
        report,
      );
      const { spawn } = launchSpecFromConnectionInfo(spec, {}, connectionFile, {
        cleanupConnectionFile: false,
        env: { ...process.env, JUPYTER_SPEC_VAR: "from-caller" },
      });
      await waitForExit(spawn);

      assert.equal(fs.readFileSync(report, "utf8"), "from-caller");
    });

    it("passes the kernelspec's own env to the kernel", async () => {
      const report = path.join(root, "spec-env.txt");
      const connectionFile = path.join(root, "spec-env.json");
      fs.writeFileSync(connectionFile, "{}");

      const spec = nodeSpec(
        "require('fs').writeFileSync(process.argv[1], process.env.JUPYTER_SPEC_FROM_KERNEL || '')",
        report,
      );
      spec.env = { JUPYTER_SPEC_FROM_KERNEL: "from-kernelspec" };
      const { spawn } = launchSpecFromConnectionInfo(spec, {}, connectionFile, {
        cleanupConnectionFile: false,
      });
      await waitForExit(spawn);

      assert.equal(fs.readFileSync(report, "utf8"), "from-kernelspec");
    });
  });

  // The kernelspec's `env` beating the caller's is what Jupyter's own client
  // does, and is the opposite of what spawnteract did.
  describe("environment precedence", () => {
    // Reports one variable as the kernel sees it.
    function report(name) {
      const file = path.join(root, `${name}.txt`);
      const spec = nodeSpec(
        "require('fs').writeFileSync(process.argv[1], process.env[process.argv[2]] || '')",
        file,
        name,
      );
      return { spec, read: () => fs.readFileSync(file, "utf8") };
    }

    async function launch(spec, callerEnv) {
      const connectionFile = path.join(root, "env-precedence.json");
      fs.writeFileSync(connectionFile, "{}");
      const { spawn } = launchSpecFromConnectionInfo(spec, {}, connectionFile, {
        cleanupConnectionFile: false,
        env: { ...process.env, ...callerEnv },
      });
      await waitForExit(spawn);
    }

    it("lets the kernelspec override a variable the caller set", async () => {
      const { spec, read } = report("JUPYTER_SPEC_CONTESTED");
      spec.env = { JUPYTER_SPEC_CONTESTED: "from-kernelspec" };

      await launch(spec, { JUPYTER_SPEC_CONTESTED: "from-caller" });

      assert.equal(read(), "from-kernelspec");
    });

    it("expands ${VAR} in kernelspec values, so a spec can extend rather than clobber", async () => {
      const { spec, read } = report("JUPYTER_SPEC_EXTENDED");
      spec.env = { JUPYTER_SPEC_EXTENDED: "prefix:${JUPYTER_SPEC_EXTENDED}:suffix" };

      await launch(spec, { JUPYTER_SPEC_EXTENDED: "from-caller" });

      assert.equal(read(), "prefix:from-caller:suffix");
    });

    it("expands the bare $VAR form too", async () => {
      const { spec, read } = report("JUPYTER_SPEC_BARE");
      spec.env = { JUPYTER_SPEC_BARE: "$JUPYTER_SPEC_SOURCE/lib" };

      await launch(spec, { JUPYTER_SPEC_SOURCE: "/opt/env" });

      assert.equal(read(), "/opt/env/lib");
    });

    it("leaves unknown names and escaped dollars as written", async () => {
      const { spec, read } = report("JUPYTER_SPEC_LITERAL");
      spec.env = { JUPYTER_SPEC_LITERAL: "$$5 ${JUPYTER_SPEC_NOT_SET} 100$" };

      await launch(spec, {});

      assert.equal(read(), "$5 ${JUPYTER_SPEC_NOT_SET} 100$");
    });

    if (process.platform === "win32") {
      it("treats differently-cased names as the same variable", async () => {
        const { spec, read } = report("JUPYTER_SPEC_CASED");
        // Windows resolves env names case-insensitively, so this must replace
        // the caller's entry rather than sit beside it.
        spec.env = { jupyter_spec_cased: "from-kernelspec" };

        await launch(spec, { JUPYTER_SPEC_CASED: "from-caller" });

        assert.equal(read(), "from-kernelspec");
      });
    }
  });

  describe("launchSpec", () => {
    it("allocates a connection file and starts the kernel against it", async () => {
      const report = path.join(root, "launched.txt");
      const spec = nodeSpec(
        "require('fs').writeFileSync(process.argv[1], process.argv[2])",
        report,
        "{connection_file}",
      );

      const { spawn, connectionFile, config } = await launchSpec(spec, {
        cleanupConnectionFile: false,
      });
      await waitForExit(spawn);

      assert.equal(fs.readFileSync(report, "utf8"), connectionFile);
      assert.equal(JSON.parse(fs.readFileSync(connectionFile, "utf8")).key, config.key);
    });
  });

  describe("killProcessTree", () => {
    beforeEach((t) => {
      // The process helper runs in both Node and renderer contexts.
      t.mock.method(timers, "setTimeout", window.setTimeout.bind(window));
      t.mock.method(timers, "clearTimeout", window.clearTimeout.bind(window));
    });

    it("kills a POSIX process with SIGKILL and waits for its exit", async (t) => {
      const child = fakeProcess(t);
      let settled = false;
      const termination = onPlatform("linux", () => killProcessTree(child));
      termination.then(() => {
        settled = true;
      });

      assert.deepEqual(
        child.kill.mock.calls.map((call) => call.arguments),
        [["SIGKILL"]],
      );
      assert.equal(settled, false);

      child.exit(null, "SIGKILL");
      await termination;
      assert.equal(settled, true);
    });

    it("waits for the parent to exit after a successful Windows sweep", async (t) => {
      const child = fakeProcess(t, 4321);
      const sweep = fakeProcess(t, 9876);
      const spawnProcess = t.mock.method(ChildProcess, "spawn", () => sweep);
      let settled = false;
      const termination = onPlatform("win32", () => killProcessTree(child));
      termination.then(() => {
        settled = true;
      });

      assert.deepEqual(
        spawnProcess.mock.calls.map((call) => call.arguments),
        [
          [
            "taskkill",
            ["/PID", "4321", "/T", "/F"],
            {
              windowsHide: true,
              stdio: "ignore",
            },
          ],
        ],
      );
      assert.equal(child.kill.mock.callCount(), 0);

      sweep.exitCode = 0;
      sweep.emit("close", 0, null);
      await window.flushMicrotasks();
      assert.equal(settled, false);
      assert.equal(child.kill.mock.callCount(), 0);
      child.exit(0);
      await termination;
      assert.equal(child.kill.mock.callCount(), 0);
    });

    it("falls back to the parent handle when it outlives a successful sweep", async (t) => {
      t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });

      const child = fakeProcess(t);
      const sweep = fakeProcess(t);
      t.mock.method(ChildProcess, "spawn", () => sweep);
      child.kill.mock.mockImplementation(() => {
        child.exit(null, "SIGKILL");
        return true;
      });

      const termination = onPlatform("win32", () => killProcessTree(child));
      sweep.exitCode = 0;
      sweep.emit("close", 0, null);
      await window.flushMicrotasks();
      assert.equal(child.kill.mock.callCount(), 0);
      t.mock.timers.tick(PROCESS_TREE_EXIT_GRACE_MS);
      await termination;
      assert.deepEqual(
        child.kill.mock.calls.map((call) => call.arguments),
        [["SIGKILL"]],
      );
    });

    it("joins concurrent termination calls", async (t) => {
      const child = fakeProcess(t);
      child.kill.mock.mockImplementation(() => {
        child.exit(null, "SIGKILL");
        return true;
      });

      const first = onPlatform("linux", () => killProcessTree(child));
      const second = onPlatform("linux", () => killProcessTree(child));

      assert.equal(second, first);
      await first;
      assert.equal(child.kill.mock.callCount(), 1);
    });

    it("does not signal a process that has already exited", async (t) => {
      const child = fakeProcess(t);
      child.exitCode = 0;
      const spawnProcess = t.mock.method(ChildProcess, "spawn", () => {});

      await onPlatform("win32", () => killProcessTree(child));

      assert.equal(spawnProcess.mock.callCount(), 0);
      assert.equal(child.kill.mock.callCount(), 0);
    });

    it("releases a failed kernel launch that never acquired a PID", async (t) => {
      const child = fakeProcess(t, null);
      const spawnProcess = t.mock.method(ChildProcess, "spawn", () => {});
      const termination = onPlatform("win32", () => killProcessTree(child));
      child.emit("error", new Error("spawn failed"));
      await termination;
      assert.equal(spawnProcess.mock.callCount(), 0);
      assert.equal(child.kill.mock.callCount(), 0);
    });

    it("does not kill the parent after it exits while taskkill is running", async (t) => {
      const child = fakeProcess(t);
      const sweep = fakeProcess(t);
      t.mock.method(ChildProcess, "spawn", () => sweep);

      let settled = false;
      const termination = onPlatform("win32", () => killProcessTree(child));
      termination.then(() => {
        settled = true;
      });
      child.exit(0);
      assert.equal(
        onPlatform("win32", () => killProcessTree(child)),
        termination,
      );
      await window.flushMicrotasks();
      assert.equal(settled, false);
      sweep.exitCode = 0;
      sweep.emit("close", 0, null);
      await termination;

      assert.equal(child.kill.mock.callCount(), 0);
    });

    it("refuses to report success when taskkill and the fallback leave the tree alive", async (t) => {
      t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });

      const child = fakeProcess(t);
      const sweep = fakeProcess(t);
      t.mock.method(ChildProcess, "spawn", () => sweep);
      let rejection = null;

      const termination = onPlatform("win32", () => killProcessTree(child));
      termination.catch((error) => {
        rejection = error;
      });
      t.mock.timers.tick(PROCESS_TREE_KILL_TIMEOUT_MS);
      sweep.emit("close", null, "SIGTERM");
      await window.flushMicrotasks();
      t.mock.timers.tick(PROCESS_TREE_EXIT_GRACE_MS);
      await termination.catch(() => {});

      assert.deepEqual(
        sweep.kill.mock.calls.map((call) => call.arguments),
        [["SIGKILL"]],
      );
      assert.deepEqual(
        child.kill.mock.calls.map((call) => call.arguments),
        [["SIGKILL"]],
      );
      assert.ok(rejection?.message.includes("did not terminate"));
    });

    it("allows another cleanup attempt after a failed restart barrier", async (t) => {
      t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });

      const child = fakeProcess(t);
      const failed = onPlatform("linux", () => killProcessTree(child));
      t.mock.timers.tick(PROCESS_TREE_EXIT_GRACE_MS);
      await assert.rejects(
        failed,
        (error) => error instanceof Error && /did not terminate/.test(error.message),
      );

      const retry = onPlatform("linux", () => killProcessTree(child));
      assert.notEqual(retry, failed);
      assert.equal(child.kill.mock.callCount(), 2);
      child.exit(null, "SIGKILL");
      await retry;
      assert.ok(child.listenerCount("exit") === 0);
    });

    it("recognizes a late kernel exit without signalling the old PID again", async (t) => {
      t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });

      const child = fakeProcess(t);
      const failed = onPlatform("linux", () => killProcessTree(child));
      t.mock.timers.tick(PROCESS_TREE_EXIT_GRACE_MS);
      await assert.rejects(
        failed,
        (error) => error instanceof Error && /did not terminate/.test(error.message),
      );

      child.exit(null, "SIGKILL");
      await onPlatform("linux", () => killProcessTree(child));
      assert.equal(child.kill.mock.callCount(), 1);
    });

    it("falls back when taskkill cannot be started", async (t) => {
      const child = fakeProcess(t);
      const sweep = fakeProcess(t);
      t.mock.method(ChildProcess, "spawn", () => sweep);
      child.kill.mock.mockImplementation(() => {
        child.exit(null, "SIGTERM");
        return true;
      });

      const termination = onPlatform("win32", () => killProcessTree(child));
      sweep.emit("error", new Error("taskkill unavailable"));
      await termination;

      assert.deepEqual(
        child.kill.mock.calls.map((call) => call.arguments),
        [["SIGKILL"]],
      );
    });

    it("falls back when spawning taskkill throws synchronously", async (t) => {
      const child = fakeProcess(t);
      t.mock.method(ChildProcess, "spawn", () => {
        throw new Error("taskkill unavailable");
      });
      child.kill.mock.mockImplementation(() => {
        child.exit(null, "SIGTERM");
        return true;
      });

      await onPlatform("win32", () => killProcessTree(child));
      assert.deepEqual(
        child.kill.mock.calls.map((call) => call.arguments),
        [["SIGKILL"]],
      );
    });
  });
});
