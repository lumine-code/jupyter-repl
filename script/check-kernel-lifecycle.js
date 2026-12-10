/**
 * Bounded real-kernel regression for CI. Native ZMQ runs in Node, separately
 * from the spec renderer. Only editor services are replaced; the transport,
 * request queue, Kernel facade and protocol are the shipped implementations.
 */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { execFileSync } = require("node:child_process");

const resourcePath = process.env.LUMINE_RESOURCE_PATH;
const python = process.env.LUMINE_TEST_PYTHON || "python";
execFileSync(python, ["-c", "import ipykernel"], { stdio: "inherit", timeout: 10000 });
const { Emitter, Disposable, CompositeDisposable } = require(
  resourcePath
    ? path.join(resourcePath, "node_modules/@lumine-code/event-kit")
    : "@lumine-code/event-kit",
);
const runtime = { Emitter, Disposable, CompositeDisposable };
if (process.platform === "win32") {
  const corePath = process.env.LUMINE_TEST_CORE_PATH || resourcePath;
  assert(corePath, "Set LUMINE_TEST_CORE_PATH to the Lumine core checkout for Windows.");
  runtime.terminateWindowsProcessTree = require(
    path.join(path.resolve(corePath), "src/process-tree.js"),
  ).terminateWindowsProcessTree;
}
const esbuild = require("esbuild");
const libRoot = path.resolve(__dirname, "../lib");
const temporaryParent = fs.realpathSync.native(
  process.env.LUMINE_TEST_TEMP_DIR || process.env.RUNNER_TEMP || os.tmpdir(),
);
const temporaryRoot = fs.mkdtempSync(path.join(temporaryParent, "lumine-kernel-ci-"));
const runtimeDir = path.join(temporaryRoot, "runtime");
const ipythonDir = path.join(temporaryRoot, "ipython");
const jupyterConfigDir = path.join(temporaryRoot, "jupyter");
fs.mkdirSync(runtimeDir);
fs.mkdirSync(ipythonDir);
fs.mkdirSync(jupyterConfigDir);
// Keep Python settings, runtime files and child-process temp data in the owned directory.
// The native loader owns a separate persistent Windows IPC cache.
process.env.TEMP = temporaryRoot;
process.env.TMP = temporaryRoot;
process.env.JUPYTER_RUNTIME_DIR = runtimeDir;
process.env.IPYTHONDIR = ipythonDir;
process.env.JUPYTER_CONFIG_DIR = jupyterConfigDir;
process.env.PYTHONSTARTUP = "";

const notifications = [];
const kernelName = "Owned CI Python";
const config = new Map([["jupyter-repl.pythonAutoreload", "off"]]);
const editorStore = {
  editor: null,
  startingKernels: new Map(),
  runningKernels: [],
  deleteKernel(kernel) {
    this.runningKernels = this.runningKernels.filter((candidate) => candidate !== kernel);
  },
};
global.lumine = {
  config: {
    get: (key) => config.get(key) ?? false,
    observe: (_key, callback) => {
      callback(false);
      return new Disposable();
    },
  },
  notifications: Object.fromEntries(
    ["addError", "addWarning", "addInfo"].map((method) => [
      method,
      (title, options) => {
        notifications.push({
          method,
          title,
          description: options?.description,
          detail: options?.detail,
        });
        return { dismiss() {} };
      },
    ]),
  ),
};
const originalLoad = Module._load;
Module._load = function (name, parent, isMain) {
  if (name === "lumine") return runtime;
  if (name === "./store" && parent?.filename.startsWith(libRoot + path.sep)) return editorStore;
  return originalLoad.call(this, name, parent, isMain);
};
require.extensions[".jsx"] = (module, filename) => {
  const { code } = esbuild.transformSync(fs.readFileSync(filename, "utf8"), {
    loader: "jsx",
    format: "cjs",
    jsxFactory: "etch.dom",
  });
  module._compile(code, filename);
};

const ZMQKernel = require("../lib/zmq-kernel");
// Pipe data boundaries are arbitrary. Exercise the real process diagnostics
// with deliberately small fragments on every platform, rather than relying on
// the OS to happen to split ipykernel's startup logging in a revealing place.
const monitorNotifications = ZMQKernel.prototype.monitorNotifications;
ZMQKernel.prototype.monitorNotifications = function (child) {
  const emit = child.stderr.emit;
  child.stderr.emit = function (event, data, ...args) {
    if (event !== "data" || !Buffer.isBuffer(data)) return emit.call(this, event, data, ...args);
    let emitted = false;
    for (let offset = 0; offset < data.length; offset += 13)
      emitted = emit.call(this, event, data.subarray(offset, offset + 13), ...args) || emitted;
    return emitted;
  };
  return monitorNotifications.call(this, child);
};
const Kernel = require("../lib/kernel");
const { queryRuntimeSource } = require("../lib/runtime-source");
const live = new Set();
const retired = [];
const counts = {
  starts: 0,
  restarts: 0,
  executes: 0,
  watches: 0,
  inspections: 0,
  completions: 0,
  sourceLookups: 0,
  recoveries: 0,
  inputRestarts: 0,
  startupFailures: 0,
  shutdownReentries: 0,
};
const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const outputText = (result) =>
  result.outputs.map((output) => output.text || output.data?.["text/plain"] || "").join("");

async function start() {
  let transport;
  const readiness = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      transport.destroy();
      reject(new Error("Owned CI kernel did not become ready in 30 seconds"));
    }, 30000);
    try {
      transport = new ZMQKernel(
        {
          name: "python3",
          display_name: kernelName,
          language: "python",
          argv: [python, "-m", "ipykernel_launcher", "-f", "{connection_file}"],
        },
        { name: "Python", scopeName: "source.python" },
        { cwd: temporaryRoot, stdio: ["ignore", "pipe", "pipe"] },
        () => {
          clearTimeout(timer);
          resolve();
        },
      );
    } catch (error) {
      clearTimeout(timer);
      reject(error);
      return;
    }
    live.add(transport);
    const failure = transport.onDidChangeLifecycle((state) => {
      if (state === "dead" || state === "unresponsive") {
        clearTimeout(timer);
        failure.dispose();
        reject(new Error(`Owned CI kernel startup failed: ${state}`));
      } else if (state === "ready") failure.dispose();
    });
  });
  await readiness;
  const kernel = new Kernel(transport);
  editorStore.runningKernels.push(kernel);
  counts.starts++;
  return kernel;
}

async function retire(kernel) {
  const transport = kernel.transport;
  const child = transport.kernelProcess;
  const connectionFile = transport.connectionFile;
  await kernel.shutdownAndDestroy();
  await transport._killProcessTree(child);
  assert.equal(kernel._inFlight.size, 0);
  assert.equal(kernel._watchExecutionDepth, 0);
  assert.equal(kernel.watchCallbacks.length, 0);
  assert.equal(Object.keys(transport.executionCallbacks).length, 0);
  assert.equal(transport._shellQueue.length, 0);
  assert.equal(transport._activeShellRequest, null);
  assert.equal(transport._readyProbe, null);
  assert.equal(transport._ackWatchdog, null);
  assert.equal(transport.shellSocket, null);
  assert.equal(transport.ioSocket, null);
  assert.equal(transport.stdinSocket, null);
  if (connectionFile) assert(!fs.existsSync(connectionFile));
  if (child) {
    assert(child.exitCode !== null || child.signalCode !== null);
    retired.push(child.pid);
  }
  live.delete(transport);
}

async function restart(kernel, expected = true) {
  const { kernelProcess, connectionFile } = kernel.transport;
  assert.equal(await kernel.getPluginWrapper().restart(), expected);
  if (kernelProcess) {
    assert(kernelProcess.exitCode !== null || kernelProcess.signalCode !== null);
    retired.push(kernelProcess.pid);
  }
  if (connectionFile) assert(!fs.existsSync(connectionFile));
  counts.restarts += Number(expected);
}

function execute(session, code, options = {}) {
  return session.request({ type: "execute", purpose: "user", code, ...options }).done;
}

async function watch(kernel, code) {
  const outcome = await kernel
    .getPluginWrapper()
    .request({ type: "execute", purpose: "query", code, timeoutMs: 15000 }).done;
  assert.equal(outcome.status, "ok");
}

async function recoverWithoutReplay(kernel, api) {
  const transport = kernel.transport;
  assert.equal((await execute(api, "recovery_counter = 0", { timeoutMs: 15000 })).status, "ok");
  const shell = transport.onShellMessage;
  const iopub = transport.onIOMessage;
  const buffered = [];
  let requestId;
  const receive = (channel, original) => (message) => {
    if (requestId && message.parent_header?.msg_id === requestId) {
      buffered.push({ channel, message });
    } else {
      original.call(transport, message);
    }
  };
  transport.onShellMessage = receive("shell", shell);
  transport.onIOMessage = receive("iopub", iopub);
  let execution;
  try {
    // Simulate delayed inbound traffic only. The code, sockets, watchdog and
    // independent recovery probes remain the real shipped implementations.
    execution = execute(api, "recovery_counter += 1\nprint('recovered once')", {
      timeoutMs: 15000,
    });
    await Promise.resolve();
    requestId = transport._activeShellRequest;
    assert(requestId, "Recovery target must have reached the native shell queue");
    const deadline = Date.now() + 10000;
    while (
      Date.now() < deadline &&
      !(
        transport.lifecycle === "recovering" &&
        transport._recovery?.probes.length &&
        buffered.some(
          ({ channel, message }) =>
            channel === "shell" && message.header.msg_type === "execute_reply",
        ) &&
        buffered.some(
          ({ channel, message }) =>
            channel === "iopub" && message.content.execution_state === "idle",
        )
      )
    ) {
      await wait(10);
    }
    assert.equal(transport.lifecycle, "recovering");
    assert(transport._recovery.probes.length > 0, "A real recovery probe must be sent");
    assert(buffered.some(({ message }) => message.header.msg_type === "execute_reply"));
  } finally {
    transport.onShellMessage = shell;
    transport.onIOMessage = iopub;
    for (const { channel, message } of buffered) {
      (channel === "shell" ? shell : iopub).call(transport, message);
    }
  }
  const result = await execution;
  assert.equal(result.status, "ok");
  assert.equal(outputText(result), "recovered once\n");
  const deadline = Date.now() + 5000;
  while (transport.lifecycle === "recovering" && Date.now() < deadline) await wait(10);
  assert.equal(transport.lifecycle, "ready");
  assert.equal(transport._recovery, null);
  const counter = await execute(api, "print(recovery_counter)", { timeoutMs: 15000 });
  assert.equal(counter.status, "ok");
  assert.equal(outputText(counter), "1\n");
  counts.executes += 3;
  counts.recoveries++;
}

async function executeToInput(api, prompt) {
  let timer;
  let subscription;
  const input = new Promise((resolve, reject) => {
    subscription = api.onDidRequestInput(resolve);
    timer = setTimeout(
      () => reject(new Error(`Input request was not delivered: ${prompt}`)),
      10000,
    );
  });
  const done = execute(api, `print(input(${JSON.stringify(prompt)}))`, { timeoutMs: 15000 });
  try {
    const request = await input;
    assert.equal(request.prompt, prompt);
    return { request, done };
  } finally {
    clearTimeout(timer);
    subscription.dispose();
  }
}

async function checkRestartFromInput(kernel, api) {
  const old = await executeToInput(api, "before restart");
  let closed = false;
  const closeSubscription = old.request.onDidClose(() => {
    closed = true;
  });
  try {
    await restart(kernel);
    assert(closed, "The old input prompt must close during restart");
    const outcome = await old.done;
    assert.equal(outcome.status, "unknown");
    assert.equal(outcome.error.ename, "ExecutionOutcomeUnknown");
    const fresh = await executeToInput(api, "after restart");
    old.request.reply("stale");
    fresh.request.reply("fresh");
    const result = await fresh.done;
    assert.equal(result.status, "ok");
    assert.equal(outputText(result), "fresh\n");
  } finally {
    closeSubscription.dispose();
  }
  counts.executes += 2;
  counts.inputRestarts++;
}

async function checkStartupFailure(kernel, api, startupCode, diagnostic) {
  config.set("jupyter-repl.startupCodePerLanguage", JSON.stringify({ python: startupCode }));
  const states = [];
  const subscription = api.onDidChangeConnectionState((state) => states.push(state));
  const noticeIndex = notifications.length;
  try {
    await restart(kernel, false);
  } finally {
    subscription.dispose();
  }
  assert.deepEqual(states, ["restarting", "dead"]);
  assert.equal(api.connectionState, "dead");
  assert.equal(kernel.transport.kernelProcess, null);
  assert.deepEqual(fs.readdirSync(runtimeDir), []);
  const notices = notifications.splice(noticeIndex);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].method, "addError");
  assert.match(notices[0].detail, diagnostic);
  counts.startupFailures++;
}

async function checkGracefulShutdown(kernel, api) {
  const marker = path.join(temporaryRoot, "kernel-atexit.txt");
  const setup = await execute(
    api,
    "import atexit\nfrom pathlib import Path\n@atexit.register\ndef on_exit():\n    Path('kernel-atexit.txt').write_text('graceful')",
    { timeoutMs: 15000 },
  );
  assert.equal(setup.status, "ok");
  counts.executes++;

  const states = [];
  let restartDuringShutdown;
  let shutdownDuringShutdown;
  const subscription = api.onDidChangeConnectionState((state) => {
    states.push(state);
    if (state !== "shutting-down" || restartDuringShutdown) return;
    restartDuringShutdown = api.restart();
    shutdownDuringShutdown = api.shutdown();
  });
  try {
    await retire(kernel);
    assert.equal(await restartDuringShutdown, false);
    assert.equal(shutdownDuringShutdown, kernel.shutdownAndDestroy());
    assert.deepEqual(states, ["shutting-down", "dead"]);
    assert(fs.existsSync(marker), "Python must run atexit during shutdown");
    assert.equal(fs.readFileSync(marker, "utf8"), "graceful");
    counts.shutdownReentries++;
  } finally {
    subscription.dispose();
  }
}

async function checkStartupAndRestart() {
  const readyFile = path.join(temporaryRoot, "startup-ready.txt");
  const languageSetting = "jupyter-repl.startupCodePerLanguage";
  const kernelSetting = "jupyter-repl.startupCodePerKernel";
  config.set(
    languageSetting,
    JSON.stringify({ python: "startup = ['language']\nprint('startup output')" }),
  );
  config.set(
    kernelSetting,
    JSON.stringify({
      [kernelName]:
        "from pathlib import Path\nstartup.append('kernel')\nPath('startup-ready.txt').write_text(','.join(startup))",
    }),
  );
  const kernel = await start();
  const api = kernel.getPluginWrapper();
  try {
    assert(fs.existsSync(readyFile), "Initial startup code must finish before registration");
    assert.equal(fs.readFileSync(readyFile, "utf8"), "language,kernel");
    fs.unlinkSync(readyFile);

    const states = [];
    const generations = [];
    const before = api.generation;
    let duplicate;
    let execution;
    let startupCompletedAtReady;
    const subscriptions = new CompositeDisposable(
      api.onDidChangeGeneration((generation) => generations.push(generation)),
      api.onDidChangeConnectionState((state) => {
        states.push(state);
        if (state !== "ready" || duplicate) return;
        startupCompletedAtReady = fs.existsSync(readyFile);
        duplicate = api.restart();
        execution = execute(api, "print(','.join(startup))", { timeoutMs: 15000 });
      }),
    );
    try {
      await restart(kernel);
      assert.equal(await duplicate, true, "A restart during readiness publication must join");
      assert.deepEqual(states, ["restarting", "ready"]);
      assert.deepEqual(generations, [before + 1]);
      assert(startupCompletedAtReady, "Startup code must finish before ready is published");
      const result = await execution;
      assert.equal(result.status, "ok");
      assert.equal(outputText(result), "language,kernel\n");
      counts.executes++;
    } finally {
      subscriptions.dispose();
    }

    config.delete(languageSetting);
    config.delete(kernelSetting);
    await checkRestartFromInput(kernel, api);
    await checkStartupFailure(kernel, api, "input('startup prompt')", /stdin|input/i);

    const startupTimeout = ZMQKernel.STARTUP_TIMEOUT_MS;
    ZMQKernel.STARTUP_TIMEOUT_MS = 1500;
    try {
      await checkStartupFailure(kernel, api, "from time import sleep\nsleep(60)", /timed out/i);
    } finally {
      ZMQKernel.STARTUP_TIMEOUT_MS = startupTimeout;
    }

    config.delete(languageSetting);
    await restart(kernel);
    const recovered = await execute(api, "print('recovered after startup failure')", {
      timeoutMs: 15000,
    });
    assert.equal(recovered.status, "ok");
    assert.equal(outputText(recovered), "recovered after startup failure\n");
    counts.executes++;
    await checkGracefulShutdown(kernel, api);
  } finally {
    config.delete(languageSetting);
    config.delete(kernelSetting);
    if (live.has(kernel.transport)) await retire(kernel);
  }
}

async function run() {
  await checkStartupAndRestart();
  for (let cycle = 0; cycle < 2; cycle++) {
    const kernel = await start();
    const api = kernel.getPluginWrapper();
    try {
      for (let generation = 0; generation < 3; generation++) {
        if (generation > 0) await restart(kernel);
        const results = await Promise.all(
          Array.from({ length: 6 }, (_, index) =>
            execute(
              api,
              `seen = globals().get('seen', [])\nseen.append(${index})\nprint('request_${index}')`,
              { timeoutMs: 15000 },
            ),
          ),
        );
        for (let index = 0; index < results.length; index++) {
          assert.equal(results[index].status, "ok");
          assert(outputText(results[index]).includes(`request_${index}`));
        }
        assert.equal(new Set(results.map((result) => result.executionCount)).size, 6);
        assert.equal(
          (await execute(api, "assert sorted(seen) == list(range(6))", { timeoutMs: 15000 }))
            .status,
          "ok",
        );
        counts.executes += 7;
        await watch(kernel, "print('background watch')");
        counts.watches++;
        assert(
          (
            await api.request({ type: "complete", purpose: "query", code: "see" }).done
          ).data.matches.includes("seen"),
        );
        counts.completions++;
        assert.equal(
          (
            await api.request({ type: "inspect", purpose: "query", code: "print", cursorPos: 5 })
              .done
          ).data.found,
          true,
        );
        counts.inspections++;
      }
      await recoverWithoutReplay(kernel, api);
      const definition = await execute(
        api,
        "def live_target(value):\n    return value + 1\nlive_alias = live_target",
        { timeoutMs: 15000 },
      );
      assert.equal(definition.status, "ok");
      counts.executes++;
      const countBeforeLookup = api.executionCount;
      const source = await queryRuntimeSource(kernel.getPluginWrapper(), "live_alias");
      assert.equal(source?.executionCount, definition.executionCount);
      assert.equal(source.line, 1);
      assert(source.source.startsWith("def live_target(value):"));
      assert.equal(
        await queryRuntimeSource(kernel.getPluginWrapper(), "unknown_live_symbol"),
        null,
      );
      assert.equal(api.executionCount, countBeforeLookup);
      counts.sourceLookups += 2;
      const stream = await execute(api, "print('ż😀 ' * 62500)", { timeoutMs: 15000 });
      assert.equal(stream.status, "ok");
      assert.equal(outputText(stream), "ż😀 ".repeat(62500) + "\n");
      counts.executes++;
      const pending = execute(api, "import time\ntime.sleep(2)\nprint('old generation')", {
        timeoutMs: 15000,
      });
      const deadline = Date.now() + 5000;
      while (api.executionState !== "busy" && Date.now() < deadline) await wait(10);
      assert.equal(api.executionState, "busy");
      await restart(kernel);
      const cancelled = await pending;
      // Busy can precede execute_input on IOPub, so whether the restart
      // captured an acknowledgement depends on which message arrived first.
      assert(["cancelled", "unknown"].includes(cancelled.status));
      if (cancelled.status === "unknown")
        assert.equal(cancelled.error.ename, "ExecutionOutcomeUnknown");
      assert(!outputText(cancelled).includes("old generation"));
      const fresh = await execute(api, "print('fresh generation')", { timeoutMs: 15000 });
      assert.equal(outputText(fresh), "fresh generation\n");
      counts.executes++;
    } finally {
      await retire(kernel);
    }
  }
  // Give the socket observers their documented self-close turn.
  await wait(600);
  assert.equal(editorStore.runningKernels.length, 0);
  assert.deepEqual(fs.readdirSync(runtimeDir), []);
  assert.deepEqual(notifications, []);
  console.log(
    JSON.stringify({ ...counts, retiredProcesses: retired.length, remaining: live.size }),
  );
}

run()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    for (const transport of live) {
      const child = transport.kernelProcess;
      transport.destroy();
      await transport._killProcessTree(child);
    }
    if (path.dirname(path.resolve(temporaryRoot)) !== path.resolve(temporaryParent)) {
      throw new Error("Unexpected owned test directory; refusing cleanup");
    }
    fs.rmSync(temporaryRoot, { recursive: true, force: true });
  });
