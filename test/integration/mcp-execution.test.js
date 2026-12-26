const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");

async function flush() {
  for (let index = 0; index < 8; index++) await Promise.resolve();
}
async function rejected(promise, code) {
  try {
    await promise;
    throw new Error("Expected rejection");
  } catch (error) {
    assert.equal(error.code, code);
  }
}

describe("Jupyter MCP execution receipts", () => {
  let runtime;
  let Runtime;
  let ledger;
  let context;
  let kernel;
  let sends;
  let notebook;
  let adapter;
  let resets;
  beforeEach((t) => {
    const module = require("../../lib/mcp-execution");
    Runtime = module.McpExecutionRuntime;
    ledger = module.createLedger();
    sends = [];
    resets = new Set();
    kernel = {
      id: "kernel-1",
      language: "python",
      executionState: "idle",
      interrupt: t.mock.fn(),
      restart: t.mock.fn(async () => {
        for (const reset of resets) reset();
        return true;
      }),
      transport: {
        onDidResetComms(callback) {
          resets.add(callback);
          return { dispose: () => resets.delete(callback) };
        },
      },
    };
    notebook = {
      notebookId: "document-id",
      revision: "revision-1",
      cells: [
        { cellId: "cell-a", type: "code", source: "a()", sourceRevision: 0 },
        { cellId: "cell-b", type: "code", source: "b()", sourceRevision: 0 },
      ],
    };
    adapter = {
      binding: kernel,
      getRunTarget(id) {
        const cell = notebook.cells.find((entry) => entry.cellId === id);
        return cell && { id, source: cell.source, type: cell.type };
      },
      getTarget(id) {
        return notebook.cells.find((entry) => entry.cellId === id);
      },
    };
    const run = (source, observe) =>
      new Promise((resolve) => sends.push({ source, observe, resolve }));
    context = {
      getStore: () => ({ runningKernels: [kernel], getFilesForKernel: () => [] }),
      getNotebookService: () => ({
        getExecutionSnapshot: async () => JSON.parse(JSON.stringify(notebook)),
        getNotebookRevision: () => notebook.revision,
        getExecutionAdapter: () => adapter,
      }),
      getIntegration: () => ({ getKernelForAdapter: (value) => value.binding }),
      getAdapterServices: () => [],
      runCode: (_kernel, code, observe) => run(code, observe),
      runTarget: (_services, _adapter, _kernel, target, observe) => run(target.id, observe),
    };
    context.getIntegration = () => ({
      getKernelForAdapter: (value) => value.binding,
      async bindExistingAdapterKernel(_services, value, candidate, onBinding) {
        if (value.binding === candidate) return true;
        if (value.binding?.executionState === "busy") {
          const error = new Error("The existing binding is busy.");
          error.code = "kernel_binding_busy";
          throw error;
        }
        onBinding?.();
        value.binding = candidate;
        notebook.revision = "revision-bound";
        return true;
      },
    });
    runtime = new Runtime(context, ledger);
  });
  afterEach(() => {
    runtime.dispose();
    for (const send of sends) send.resolve({ status: "ok", success: true });
  });
  const codeArgs = (operationId = "op") => ({
    kernelId: "kernel-1",
    operationId,
    code: "print('hello')",
  });
  const notebookArgs = (operationId = "book") => ({
    kernelId: "kernel-1",
    operationId,
    notebookId: "document-id",
    expectedRevision: "revision-1",
  });

  it("requires an explicit existing kernel and does not fall back to the active one", async () => {
    assert.equal(runtime.listKernels({}).kernels[0].kernelId, "kernel-1");
    const receipt = await runtime.executeCode({ ...codeArgs(), kernelId: "missing" });
    assert.equal(receipt.accepted, false);
    assert.equal(receipt.error.code, "kernel_not_found");
    assert.equal(sends.length, 0);
    await rejected(
      runtime.executeCode({ operationId: "no-kernel", code: "x" }),
      "invalid_arguments",
    );
  });

  it("accepts once and returns the same receipt for concurrent retries", async () => {
    const [first, again] = await Promise.all([
      runtime.executeCode(codeArgs()),
      runtime.executeCode(codeArgs()),
    ]);
    await flush();
    assert.equal(first.executionId, again.executionId);
    assert.equal(again.alreadyAccepted, true);
    assert.equal(sends.length, 1);
    await rejected(
      runtime.executeCode({ ...codeArgs(), code: "different()" }),
      "operation_conflict",
    );
  });

  it("reserves notebook operationId before waiting for source synchronization", async () => {
    let resolve;
    const ready = new Promise((done) => {
      resolve = done;
    });
    context.getNotebookService = () => ({
      getExecutionSnapshot: () => ready,
      getNotebookRevision: () => notebook.revision,
      getExecutionAdapter: () => adapter,
    });
    const first = runtime.runCell({ ...notebookArgs(), cellId: "cell-a" });
    const again = runtime.runCell({ ...notebookArgs(), cellId: "cell-a" });
    assert.equal(ledger.operations.size, 1);
    assert.equal(sends.length, 0);
    resolve(JSON.parse(JSON.stringify(notebook)));
    const replies = await Promise.all([first, again]);
    await flush();
    assert.equal(replies[0].executionId, replies[1].executionId);
    assert.equal(sends.length, 1);
  });

  it("reports request-specific progress and cloned, bounded summaries without rich payload bytes", async () => {
    const receipt = await runtime.executeCode(codeArgs());
    await flush();
    const output = {
      output_type: "display_data",
      data: { "text/plain": "hello", "image/png": "X".repeat(1000000) },
      metadata: { "image/png": { width: 100 } },
    };
    sends[0].observe({ stream: "execution_count", data: 19 });
    sends[0].observe(output);
    for (let index = 0; index < 100; index++)
      sends[0].observe({ output_type: "stream", name: "stdout", text: "z".repeat(4000) });
    const snapshot = await runtime.getExecution({ executionId: receipt.executionId });
    assert.equal(snapshot.state, "running");
    assert.equal(snapshot.executionCount, 19);
    assert.deepEqual(snapshot.outputs[0].mimeTypes, ["text/plain", "image/png"]);
    assert.ok(snapshot.outputs.length <= 64);
    assert.ok(JSON.stringify(snapshot).length < 30000);
    assert.ok(!JSON.stringify(snapshot).includes("X".repeat(100)));
    assert.equal(snapshot.outputsTruncated, true);
    output.data["text/plain"] = "mutated";
    snapshot.outputs[0].text = "caller mutation";
    assert.equal(
      (await runtime.getExecution({ executionId: receipt.executionId })).outputs[0].text,
      "hello",
    );
  });

  it("cancels only an observation and keeps the accepted execution running", async () => {
    const receipt = await runtime.executeCode(codeArgs());
    await flush();
    const controller = new AbortController();
    const observation = runtime.getExecution(
      { executionId: receipt.executionId, waitMs: 10000 },
      { signal: controller.signal },
    );
    controller.abort();
    await rejected(observation, "observation_cancelled");
    assert.equal(runtime.waiters.size, 0);
    assert.equal(kernel.interrupt.mock.callCount(), 0);
    assert.equal(
      (await runtime.getExecution({ executionId: receipt.executionId })).state,
      "queued",
    );
    sends[0].resolve({ status: "ok", success: true });
    await flush();
    assert.equal((await runtime.getExecution({ executionId: receipt.executionId })).state, "done");
  });

  it("caps concurrent waits and frees observation quota after cancellation without interrupting code", async () => {
    const receipt = await runtime.executeCode(codeArgs());
    await flush();
    const controllers = Array.from({ length: 8 }, () => new AbortController());
    const waits = controllers.map((controller) =>
      runtime.getExecution(
        { executionId: receipt.executionId, waitMs: 10000 },
        { signal: controller.signal },
      ),
    );
    const settled = Promise.allSettled(waits);
    assert.equal(runtime.pendingWaits, 8);
    await rejected(
      runtime.getExecution({ executionId: receipt.executionId, waitMs: 10000 }),
      "too_many_waits",
    );
    assert.equal(runtime.pendingWaits, 8);
    controllers[0].abort();
    await flush();
    assert.equal(runtime.pendingWaits, 7);
    await runtime.getExecution({ executionId: receipt.executionId, waitMs: 1 });
    assert.equal(runtime.pendingWaits, 7);
    assert.equal(kernel.interrupt.mock.callCount(), 0);
    assert.equal(sends.length, 1);
    for (const controller of controllers) controller.abort();
    await settled;
    assert.equal(runtime.pendingWaits, 0);
    assert.equal(runtime.waiters.size, 0);
  });

  it("releases all observation quota on provider teardown", async () => {
    const receipt = await runtime.executeCode(codeArgs());
    await flush();
    const waits = Array.from({ length: 8 }, () =>
      runtime.getExecution({ executionId: receipt.executionId, waitMs: 10000 }),
    );
    assert.equal(runtime.pendingWaits, 8);
    runtime.dispose();
    const results = await Promise.all(waits);
    assert.equal(
      results.every((record) => record.state === "error"),
      true,
    );
    assert.equal(runtime.pendingWaits, 0);
    assert.equal(runtime.waiters.size, 0);
    assert.equal(kernel.interrupt.mock.callCount(), 0);
  });

  it("bounds observation time without claiming cancellation or replaying work", async () => {
    const receipt = await runtime.executeCode(codeArgs());
    await flush();
    const snapshot = await runtime.getExecution({ executionId: receipt.executionId, waitMs: 5 });
    assert.equal(snapshot.state, "queued");
    await runtime.executeCode(codeArgs());
    assert.equal(sends.length, 1);
    assert.equal(kernel.interrupt.mock.callCount(), 0);
  });

  it("refuses cancelled acceptance but ignores request abort after acceptance", async () => {
    const before = new AbortController();
    before.abort();
    await rejected(
      runtime.executeCode(codeArgs(), { signal: before.signal }),
      "observation_cancelled",
    );
    assert.equal(ledger.operations.size, 0);
    const after = new AbortController();
    await runtime.executeCode(codeArgs(), { signal: after.signal });
    after.abort();
    await flush();
    assert.equal(sends.length, 1);
    assert.equal(kernel.interrupt.mock.callCount(), 0);
  });

  it("rejects stale notebook revision and a kernel bound to another notebook", async () => {
    const stale = await runtime.runCell({
      ...notebookArgs(),
      expectedRevision: "old",
      cellId: "cell-a",
    });
    assert.equal(stale.accepted, false);
    assert.equal(stale.error.code, "source_revision_conflict");
    adapter.binding = { id: "other" };
    const foreign = await runtime.runCell({ ...notebookArgs("foreign"), cellId: "cell-a" });
    assert.equal(foreign.error.code, "kernel_not_bound");
    assert.equal(sends.length, 0);
  });

  it("binds an existing kernel, exposes the updated revision and runs the new notebook cell", async () => {
    adapter.binding = null;
    const receipt = await runtime.bindNotebookKernel(notebookArgs("bind"));
    await flush();
    const completed = await runtime.getExecution({ executionId: receipt.executionId });
    assert.equal(completed.state, "done");
    assert.deepEqual(completed.binding, {
      notebookId: "document-id",
      kernelId: kernel.id,
      revision: "revision-bound",
    });
    const retry = await runtime.bindNotebookKernel(notebookArgs("bind"));
    assert.equal(retry.executionId, receipt.executionId);
    const run = await runtime.runCell({
      ...notebookArgs("run-bound"),
      expectedRevision: completed.binding.revision,
      cellId: "cell-a",
    });
    await flush();
    assert.equal(run.accepted, true);
    assert.equal(sends[0].source, "cell-a");
  });

  it("keeps same-kernel binding idempotent without changing the notebook revision", async () => {
    const receipt = await runtime.bindNotebookKernel(notebookArgs("same-binding"));
    await flush();
    const completed = await runtime.getExecution({ executionId: receipt.executionId });
    assert.equal(completed.state, "done");
    assert.equal(completed.notebookRevision, "revision-1");
    assert.equal(completed.dispatched, false);
    assert.equal(sends.length, 0);
  });

  it("refuses replacing a busy binding and rejects stale revision before binding", async () => {
    const old = { id: "old", executionState: "busy" };
    adapter.binding = old;
    const busy = await runtime.bindNotebookKernel(notebookArgs("busy-binding"));
    await flush();
    assert.equal(
      (await runtime.getExecution({ executionId: busy.executionId })).error.code,
      "kernel_binding_busy",
    );
    assert.equal(adapter.binding, old);
    const stale = await runtime.bindNotebookKernel({
      ...notebookArgs("stale-binding"),
      expectedRevision: "old-revision",
    });
    assert.equal(stale.accepted, false);
    assert.equal(stale.error.code, "source_revision_conflict");
    assert.equal(adapter.binding, old);
  });

  it("keeps stable cell IDs across reorder and stops before changed queued source", async () => {
    const receipt = await runtime.runNotebook(notebookArgs());
    await flush();
    assert.equal(sends[0].source, "cell-a");
    notebook.cells.reverse();
    notebook.cells[0].source = "changed()";
    notebook.cells[0].sourceRevision++;
    sends[0].resolve({ status: "ok", success: true });
    await flush();
    assert.equal(sends.length, 1);
    const record = await runtime.getExecution({ executionId: receipt.executionId });
    assert.equal(record.state, "error");
    assert.equal(record.error.code, "cell_source_changed");
    assert.equal(record.cells[0].state, "done");
    assert.equal(record.cells[1].state, "skipped");
  });

  it("allows an unchanged notebook reorder without substituting current indices", async () => {
    const receipt = await runtime.runNotebook(notebookArgs());
    await flush();
    notebook.cells.reverse();
    sends[0].resolve({ status: "ok", success: true });
    await flush();
    assert.equal(sends[1].source, "cell-b");
    sends[1].resolve({ status: "ok", success: true });
    await flush();
    assert.equal((await runtime.getExecution({ executionId: receipt.executionId })).state, "done");
  });

  it("keeps clear_output scoped to its notebook cell, including deferred clears", async () => {
    const receipt = await runtime.runNotebook(notebookArgs());
    await flush();
    sends[0].observe({ output_type: "stream", text: "first", name: "stdout" });
    sends[0].resolve({ status: "ok", success: true });
    await flush();
    sends[1].observe({ output_type: "stream", text: "replace", name: "stdout" });
    sends[1].observe({ output_type: "clear_output", wait: true });
    sends[1].observe({ output_type: "stream", text: "second", name: "stdout" });
    const record = await runtime.getExecution({ executionId: receipt.executionId });
    assert.deepEqual(
      record.outputs.map((output) => output.text),
      ["first", "second"],
    );
    assert.deepEqual(
      record.outputs.map((output) => output.cellId),
      ["cell-a", "cell-b"],
    );
  });

  it("interrupts on its own control lane while execution is waiting, once per operationId", async () => {
    await runtime.executeCode(codeArgs());
    await flush();
    const args = { kernelId: kernel.id, operationId: "interrupt" };
    const first = await runtime.interruptKernel(args);
    await flush();
    const again = await runtime.interruptKernel(args);
    assert.equal(kernel.interrupt.mock.callCount(), 1);
    assert.equal(first.executionId, again.executionId);
    assert.equal(sends.length, 1);
  });

  it("never dispatches accepted queued code into a replacement kernel session", async () => {
    await runtime.executeCode(codeArgs("first"));
    await flush();
    const second = await runtime.executeCode(codeArgs("second"));
    for (const reset of resets) reset();
    sends[0].resolve({ status: "ok", success: true });
    await flush();
    assert.equal(sends.length, 1);
    assert.equal(
      (await runtime.getExecution({ executionId: second.executionId })).error.code,
      "kernel_session_changed",
    );
  });

  it("preserves non-replaying receipts and unknown outcomes across provider generations", async () => {
    const receipt = await runtime.executeCode(codeArgs());
    await flush();
    runtime.dispose();
    assert.equal(resets.size, 0);
    runtime = new Runtime(context, ledger);
    const again = await runtime.executeCode(codeArgs());
    assert.equal(again.executionId, receipt.executionId);
    assert.equal(again.error.outcomeUnknown, true);
    assert.equal(sends.length, 1);
    sends[0].observe({ output_type: "stream", text: "late" });
    assert.equal(
      (await runtime.getExecution({ executionId: receipt.executionId })).outputs.length,
      0,
    );
  });

  it("releases reset subscriptions and kernel references when the store removes a kernel", async () => {
    runtime.dispose();
    let removed;
    const store = {
      runningKernels: [kernel],
      onDidRemoveKernel(callback) {
        removed = callback;
        return { dispose() {} };
      },
    };
    context.getStore = () => store;
    runtime = new Runtime(context, ledger);
    await runtime.executeCode(codeArgs());
    await flush();
    assert.equal(runtime.kernelSessions.size, 1);
    store.runningKernels = [];
    removed(kernel);
    assert.equal(runtime.kernelSessions.size, 0);
    assert.equal(resets.size, 0);
  });

  it("retains operation protection when a completed result leaves the bounded cache", async () => {
    context.runCode = async () => ({ status: "ok", success: true });
    const first = await runtime.executeCode(codeArgs("first"));
    await flush();
    for (let index = 0; index < 200; index++) {
      await runtime.executeCode(codeArgs(`other-${index}`));
      await flush();
    }
    const again = await runtime.executeCode(codeArgs("first"));
    assert.equal(again.executionId, first.executionId);
    assert.equal(again.error.code, "execution_expired");
    assert.equal(ledger.operations.size, 201);
  });

  it("enforces argument limits itself even when a bridge bypasses JSON Schema", async () => {
    await rejected(runtime.executeCode({ ...codeArgs(), unexpected: true }), "invalid_arguments");
    await rejected(
      runtime.executeCode({ ...codeArgs(), code: "x".repeat(262145) }),
      "invalid_arguments",
    );
    await rejected(
      runtime.getExecution({ executionId: "unknown", waitMs: Infinity }),
      "invalid_arguments",
    );
    assert.equal(sends.length, 0);
  });
});

describe("Jupyter MCP provider lifecycle", () => {
  afterEach(async () => {
    await lumine.packages.activatePackage("jupyter-repl");
  });
  it("registers descriptors synchronously and revokes stale tools after unload/reload", async () => {
    await lumine.packages.activatePackage("jupyter-repl");
    let current = lumine.packages.getActivePackage("jupyter-repl").mainModule;
    const tools = current.provideMcpTools();
    assert.equal(Array.isArray(tools), true);
    assert.equal(tools.length, 8);
    const operationId = randomUUID();
    const args = { kernelId: "missing-kernel-for-lifecycle", code: "never_run()", operationId };
    const first = await tools.find((tool) => tool.name === "ExecuteJupyterCode").execute(args);
    const retired = tools.find((tool) => tool.name === "ListJupyterKernels");
    await lumine.packages.deactivatePackage("jupyter-repl");
    await lumine.packages.unloadPackage("jupyter-repl");
    assert.throws(() => retired.execute({}));
    await lumine.packages.activatePackage("jupyter-repl");
    current = lumine.packages.getActivePackage("jupyter-repl").mainModule;
    const fresh = current.provideMcpTools();
    const again = await fresh.find((tool) => tool.name === "ExecuteJupyterCode").execute(args);
    assert.equal(again.executionId, first.executionId);
    assert.equal(again.alreadyAccepted, true);
    assert.equal(
      fresh.find((tool) => tool.name === "GetJupyterExecution").annotations.readOnlyHint,
      true,
    );
    assert.equal(
      fresh.find((tool) => tool.name === "ExecuteJupyterCode").annotations.readOnlyHint,
      false,
    );
  });

  it("never routes a retired kernel ID to a new facade after package cache teardown", async (t) => {
    function makeKernel() {
      const Kernel = require("../../lib/kernel");
      const KernelTransport = require("../../lib/kernel-transport");
      const transport = new KernelTransport({ language: "python", display_name: "Python" }, null);
      transport.execute = t.mock.fn();
      return new Kernel(transport);
    }
    await lumine.packages.activatePackage("jupyter-repl");
    const retired = makeKernel();
    const retiredId = retired.id;
    assert.equal(retired.getPluginWrapper().id, retiredId);
    retired.destroy();
    await lumine.packages.deactivatePackage("jupyter-repl");
    await lumine.packages.unloadPackage("jupyter-repl");
    await lumine.packages.activatePackage("jupyter-repl");
    const replacement = makeKernel();
    const { McpExecutionRuntime, createLedger } = require("../../lib/mcp-execution");
    const runtime = new McpExecutionRuntime(
      { getStore: () => ({ runningKernels: [replacement] }) },
      createLedger(),
    );
    try {
      assert.notEqual(replacement.id, retiredId);
      assert.match(replacement.id, /^kernel-[0-9a-f-]{36}$/);
      const receipt = await runtime.executeCode({
        kernelId: retiredId,
        operationId: randomUUID(),
        code: "never_run()",
      });
      assert.equal(receipt.accepted, false);
      assert.equal(receipt.error.code, "kernel_not_found");
      assert.equal(replacement.transport.execute.mock.callCount(), 0);
    } finally {
      runtime.dispose();
      replacement.destroy();
    }
  });
});

describe("MCP uses the normal kernel output pipeline", () => {
  it("logs the same outputs and waits for both shell reply and idle", async (t) => {
    const { createKernelResultAsync } = require("../../lib/result");
    const OutputStore = require("../../lib/store/output");
    t.mock.method(
      lumine.workspace,
      "open",
      (
        (value) => () =>
          value
      )(Promise.resolve(null)),
    );
    const kernel = {
      outputStore: new OutputStore(),
      setLastOutputStore() {},
      execute(_code, receive) {
        this.receive = receive;
      },
    };
    require("../helpers/session").wrapSession(kernel);
    let settled = false;
    const pending = createKernelResultAsync(kernel, "print(1)").then((result) => {
      settled = true;
      return result;
    });
    await Promise.resolve();
    kernel.receive({ stream: "status", data: "ok" });
    kernel.receive({ output_type: "stream", name: "stdout", text: "1\n" });
    await flush();
    assert.equal(settled, false);
    assert.equal(kernel.outputStore.outputs[0].text, "1\n");
    kernel.receive({ output_type: "status", execution_state: "idle" });
    assert.equal((await pending).success, true);
  });
});
