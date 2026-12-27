const { it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { execFileSync } = require("node:child_process");
const { waitWithSignal } = require("lumine");

// Explicit benchmark only. LUMINE_TEST_PYTHON names an interpreter with
// ipykernel installed. Every cycle owns its kernel and a second client.
const source = [
  "import os",
  "runs = globals().get('runs', 0) + 1",
  "print(os.getpid(), runs)",
].join("\n");
const median = (values) => {
  const sorted = values.toSorted((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return (sorted[mid] + sorted[sorted.length - 1 - mid]) / 2;
};

async function connect(Transport, spec, grammar, options) {
  const transport = new Transport(spec, grammar, options);
  try {
    await transport._connectionOwner().initialPromise;
    assert.equal(transport.lifecycle, "ready", "IPython connection failed");
    const Kernel = require("../lib/kernel");
    return new Kernel(transport);
  } catch (error) {
    transport.destroy();
    await transport._connectionOwner().teardownPromise;
    throw error;
  }
}

// A virtual environment can launch a second Python process on Windows.
// Check both the launcher handle and the PID reported by the running kernel.
function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    throw error;
  }
}

async function retire(kernel, operation, metrics, pid) {
  const { transport } = kernel;
  const owner = transport._connectionOwner();
  const sockets = Object.values(owner.sockets);
  const { kernelProcess, connectionFile } = transport;
  assert.equal(sockets.filter(Boolean).length, 3);
  assert.equal(Boolean(kernelProcess), operation !== "detach");
  if (kernelProcess) assert.ok(fs.existsSync(connectionFile));
  const session = kernel.getPluginWrapper();
  const generation = session.generation;

  // Retire one active and one queued operation before either can finish.
  const answers = [];
  kernel.inspect("runs", 4, (answer) => answers.push(answer.ename));
  kernel.complete("ru", (answer) => answers.push(answer.ename));
  assert.ok(transport._activeShellRequest);
  assert.equal(transport._shellQueue.length, 1);
  if (operation === "restart") {
    assert.equal(await session.restart(), true);
    assert.equal(session.generation, generation + 1);
    assert.equal(transport.lifecycle, "ready");
  } else {
    if (operation === "detach") session.disconnect();
    else await session.shutdown();
    assert.equal(session.isDestroyed(), true);
    await owner.teardownPromise;
  }
  assert.deepEqual(answers, ["KernelGone", "ExecutionCancelled"]);

  // Native close can precede release of the socket's monitor.
  await waitWithSignal(
    Promise.all(sockets.map((s) => s.closedResources)),
    AbortSignal.timeout(10000),
  );
  metrics.retainedSocketCount += sockets.filter(
    (s) => !s._nativeClosed || s._events || s._observerReleaseTimer,
  ).length;
  metrics.retainedSocketCount += owner.retiringSockets.size;
  metrics.pendingRequestCount +=
    Object.keys(transport.executionCallbacks).length +
    transport._shellQueue.length +
    Number(!!transport._activeShellRequest) +
    kernel._inFlight.size +
    kernel._watchExecutionDepth +
    kernel._inputRequests.size;
  metrics.retainedObserverCount += Number(!!owner._unloadSubscription);
  if (operation !== "restart") {
    metrics.retainedObserverCount +=
      kernel.watchCallbacks.length +
      owner.processListeners.size +
      Number(!!transport._readyProbe) +
      Number(!!transport._ackWatchdog) +
      Number(!!kernel._watchCallbackTimer);
    metrics.retainedSocketCount += Object.values(owner.sockets).filter(Boolean).length;
  }
  if (kernelProcess) {
    metrics.retainedFileCount += Number(fs.existsSync(connectionFile));
    metrics.retainedObserverCount += Number(owner.processListeners.has(kernelProcess));
    metrics.retainedProcessCount +=
      owner.retiringProcesses.size +
      Number(kernelProcess.exitCode === null && kernelProcess.signalCode === null) +
      Number(pid !== kernelProcess.pid && isAlive(pid));
  }
}

async function exercise({ editor, execution, watches }, clients, timings, metrics) {
  const signal = AbortSignal.timeout(30000);
  const observers = [];
  const allowed = new Set([source]);
  const restores = [];
  const listenerCounts = clients.map((client) => client.watchCallbacks.length);
  try {
    for (const [index, client] of clients.entries()) {
      const session = client.getPluginWrapper();
      const expression = "runs + " + (index + 1);
      allowed.add(expression);
      const { transport } = client;
      const send = transport.execute;
      // Guard the real send, including requests from a late sibling idle.
      // Even a regression cannot enqueue a second copy of the user's code.
      transport.execute = function (code, callback, options) {
        if (!allowed.delete(code.trim())) {
          if (options?.suppressStatus) metrics.extraRefreshCount++;
          else metrics.extraExecutionCount++;
          throw new Error("Unexpected repeated execution");
        }
        return send.call(this, code, callback, options);
      };
      restores.push(() => delete transport.execute);
      const watch = watches.storeFor(session).createWatch();
      const settled = Promise.withResolvers();
      watch.onDidUpdate(() => {
        if (watch.lastSettledAt) settled.resolve();
      });
      observers.push({ watch, done: settled.promise });
      watch.toggleWatching();
      watch.setCode(expression);
    }
    let text = "";
    const start = performance.now();
    const receipt = await execution.execute({
      editor,
      grammar: editor.getGrammar(),
      signal,
      blocks: [
        {
          code: source,
          cellType: "code",
          row: editor.getLastBufferRow(),
          inline: false,
          onResult(output) {
            if (output.output_type === "stream") text += output.text;
          },
        },
      ],
    });
    assert.equal(receipt.accepted, true);
    const outcome = await waitWithSignal(receipt.done, signal);
    const executed = performance.now();
    assert.equal(outcome.status, "ok");
    await waitWithSignal(Promise.all(observers.map(({ done }) => done)), signal);
    timings.executeMs.push(executed - start);
    timings.refreshMs.push(performance.now() - executed);
    assert.equal(outcome.executionCount, 1);
    assert.match(text.trim(), /^[1-9]\d* 1$/);
    const pid = Number(text.split(" ")[0]);
    assert.ok(isAlive(pid));

    // Every client must receive IOPub traffic after both watches before we
    // check for a second scheduled refresh. Inspection doesn't trigger idle.
    await Promise.all(
      clients.map(async (client, index) => {
        const check = client.getPluginWrapper().request({
          type: "inspect",
          purpose: "query",
          code: "runs",
          signal,
        });
        assert.equal((await check.done).status, "ok");
        await globalThis.conditionPromise(
          () => !client.transport._activeShellRequest,
          "inspection idle",
        );
        const { watch } = observers[index];
        assert.equal(watch.outputStore.runs, 1);
        assert.equal(watch.outputStore.outputs.at(-1)?.data?.["text/plain"], String(index + 2));
        assert.equal(client.executionCount, 1);
        metrics.extraRefreshCount += Number(!!client._watchCallbackTimer);
      }),
    );
    assert.equal(allowed.size, 0);
    return pid;
  } finally {
    for (const [index, client] of clients.entries()) {
      const session = client.getPluginWrapper();
      watches.forget(session);
      metrics.retainedObserverCount += Number(watches.stores.has(session));
      metrics.retainedObserverCount += Math.max(
        0,
        client.watchCallbacks.length - listenerCounts[index],
      );
    }
    for (const restore of restores) restore();
    metrics.retainedObserverCount += observers.filter(({ watch }) => !watch.destroyed).length;
  }
}

it(
  "runs two clients through IPython restart, disconnect and shutdown",
  { timeout: 900000 },
  async () => {
    const python = process.env.LUMINE_TEST_PYTHON;
    assert.ok(
      python && path.isAbsolute(python),
      "Set LUMINE_TEST_PYTHON to a Python executable with ipykernel",
    );
    const cycles = Number(process.env.LUMINE_PERF_KERNEL_CYCLES ?? 3);
    assert.ok(Number.isInteger(cycles) && cycles >= 1 && cycles <= 20);
    const timings = {
      connectMs: [],
      attachMs: [],
      executeMs: [],
      refreshMs: [],
      restartMs: [],
      detachMs: [],
      shutdownMs: [],
    };
    const metrics = {
      extraExecutionCount: 0,
      extraRefreshCount: 0,
      pendingRequestCount: 0,
      retainedObserverCount: 0,
      retainedProcessCount: 0,
      retainedSocketCount: 0,
      retainedFileCount: 0,
    };
    const measure = async (name, perform) => {
      const start = performance.now();
      const result = await perform();
      timings[name].push(performance.now() - start);
      return result;
    };
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lumine-lifecycle-"));
    const file = path.join(directory, "owned.ipy");
    const previous = process.env.JUPYTER_RUNTIME_DIR;
    const runtime = path.join(directory, "runtime");
    process.env.JUPYTER_RUNTIME_DIR = runtime;
    const env = {
      HOME: directory,
      USERPROFILE: directory,
      JUPYTER_PATH: "",
      JUPYTER_CONFIG_PATH: "",
      JUPYTER_RUNTIME_DIR: runtime,
      JUPYTER_CONFIG_DIR: path.join(directory, "config"),
      JUPYTER_DATA_DIR: path.join(directory, "data"),
      IPYTHONDIR: path.join(directory, "ipython"),
      MPLCONFIGDIR: path.join(directory, "matplotlib"),
      PYTHONSTARTUP: "",
    };
    const spec = {
      name: "python3",
      display_name: "Lifecycle IPython",
      language: "python",
      argv: [
        python,
        "-I",
        "-B",
        "-m",
        "ipykernel_launcher",
        "-f",
        "{connection_file}",
        "--HistoryManager.hist_file=:memory:",
      ],
    };
    let editor;
    try {
      execFileSync(python, ["-I", "-B", "-c", "import ipykernel"], {
        cwd: directory,
        env: { ...process.env, ...env },
        windowsHide: true,
        timeout: 15000,
      });
      const root = path.resolve(__dirname, "..");
      const pack = await lumine.packages.activatePackage(root);
      assert.equal(fs.realpathSync.native(pack.path), fs.realpathSync.native(root));
      const execution = pack.mainModule.provideJupyterExecution();
      const watches = (
        await lumine.packages.activatePackage("jupyter-watches")
      ).mainModule.getSession();
      await (
        await lumine.packages.activatePackage("language-ipython")
      ).resourceLoadPromise;
      fs.writeFileSync(file, source);
      editor = await lumine.workspace.open(file);
      const grammar = editor.getGrammar();
      assert.equal(grammar.scopeName, "source.python.ipy");
      const store = require("../lib/store");
      const ZMQKernel = require("../lib/zmq-kernel");
      store.updateEditor(editor);
      store.updateActivePaneItem(editor);
      for (let i = 0; i < cycles; i++) {
        const owner = await measure("connectMs", () =>
          connect(ZMQKernel, spec, grammar, {
            cwd: directory,
            env,
            stdio: ["ignore", "pipe", "pipe"],
          }),
        );
        try {
          store.newKernel(owner, file, editor, grammar);
          for (let generation = 0; generation < 2; generation++) {
            class Peer extends ZMQKernel {
              async _launchInitialGeneration() {
                return { config: owner.transport.connection };
              }
              monitorNotifications() {}
              _executeStartupCode() {}
            }
            const peer = await measure("attachMs", () => connect(Peer, spec, grammar, {}));
            peer.transport.ownsKernelProcess = false;
            let pid;
            try {
              assert.notEqual(peer.transport.sessionId, owner.transport.sessionId);
              pid = await exercise({ editor, execution, watches }, [owner, peer], timings, metrics);
              await measure("detachMs", () => retire(peer, "detach", metrics));
            } finally {
              peer.destroy();
              await peer.transport._connectionOwner().teardownPromise;
            }
            assert.ok(isAlive(pid));
            const action = generation === 0 ? "restart" : "shutdown";
            await measure(action + "Ms", () => retire(owner, action, metrics, pid));
            for (const [name, count] of Object.entries(metrics)) assert.equal(count, 0, name);
          }
        } finally {
          if (!owner._destroyed) await owner.shutdownAndDestroy();
          await owner.transport._connectionOwner().teardownPromise;
        }
        assert.equal(store.runningKernels.includes(owner), false);
        assert.equal(store.kernelMapping.has(file), false);
        assert.equal(store.fileDisposers.has(file), false);
        assert.deepEqual(fs.readdirSync(runtime), []);
      }
    } finally {
      editor?.destroy();
      if (previous === undefined) delete process.env.JUPYTER_RUNTIME_DIR;
      else process.env.JUPYTER_RUNTIME_DIR = previous;
      await lumine.fileWatchClient.settlePendingTeardown();
      fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
    for (const [name, values] of Object.entries(timings)) metrics[name] = median(values);
    console.log(
      "LUMINE_PERF=" +
        JSON.stringify({
          scenario: "kernel-lifecycle",
          parameters: { cycles, generationsPerCycle: 2, clients: 2 },
          metrics,
        }),
    );
  },
);
