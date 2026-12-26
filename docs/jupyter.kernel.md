# jupyter.kernel

Owns the running Jupyter sessions and exposes requests with explicit observation lifetimes.

|             |                                                         |
| ----------- | ------------------------------------------------------- |
| Version     | `1.0.0` provided, `^1.0.0` consumed                     |
| Provided by | `provideJupyterKernel()` returning the session provider |
| Consumed by | `consumeJupyterKernel(provider)`                        |
| Owner       | `jupyter-repl`                                          |

## Registration

```json
{
  "consumedServices": {
    "jupyter.kernel": {
      "versions": { "^1.0.0": "consumeJupyterKernel" }
    }
  }
}
```

Consumption is passive. The provider is published synchronously during the package bootstrap; consumers can check availability with `lumine.packages.requestService("jupyter.kernel", "^1.0.0")`. They retain the handle passed to their consumer method and release it when that service edge is revoked.

## Contract

```ts
type KernelState = {
  id: string;
  language: string | null;
  executionState: string | null;
  connectionState: string | null;
  capabilities: {
    restart: boolean;
    rename: boolean;
    disconnect: boolean;
    localSource: boolean;
    console: boolean;
  };
};

type SessionProvider = {
  peekKernelState(context?: {
    item?: object;
    editor?: TextEditor;
    window?: EditorWindow;
  }): KernelState | null;
  onDidChangeKernelState(callback: () => void): Disposable;
  getActiveKernel(): Session | null;
  getKernelForEditor(editor: TextEditor): Session | null;
  getKernelForItem(item: object): Session | null;
  signalKernelForItem(
    item: object,
    operation: {
      session: Session;
      generation: number;
      signal: "interrupt" | "restart" | "shutdown";
    },
  ): Promise<boolean>;
  getRunningKernels(): Session[];
  getFilesForKernel(session: Session): string[];
  observeActiveKernel(callback: (session: Session | null) => void): Disposable;
  onDidChangeKernel(callback: (session: Session | null) => void): Disposable;
  onDidAddKernel(callback: (session: Session) => void): Disposable;
  onDidRemoveKernel(callback: (session: Session) => void): Disposable;
  onDidChangeKernels(callback: () => void): Disposable;
  shutdownAllKernels(): Disposable;
};

type RequestDescriptor = {
  type: "execute" | "inspect" | "complete";
  purpose: "user" | "query";
  priority?: "background";
  code: string;
  cursorPos?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  collectOutputs?: boolean;
};

type RequestOutcome = {
  status: "ok" | "error" | "timeout" | "cancelled" | "unavailable" | "unknown";
  outputs: NotebookOutput[];
  executionCount: number | null;
  durationMs: number | null;
  error?: { ename: string; evalue: string; traceback: string[] };
  data?: object;
};

type RequestHandle = {
  readonly id: string;
  readonly generation: number;
  readonly status: "queued" | "running" | RequestOutcome["status"];
  readonly executionCount: number | null;
  readonly durationMs: number | null;
  readonly done: Promise<RequestOutcome>;
  onDidOutput(callback: (output: NotebookOutput | OutputControl) => void): Disposable;
  onDidChange(
    callback: (state: {
      status: RequestHandle["status"];
      executionCount: number | null;
      durationMs: number | null;
    }) => void,
  ): Disposable;
  dispose(): void;
};

type Session = {
  readonly id: string;
  readonly generation: number;
  readonly destroyed: boolean;
  readonly connectionState:
    "loading" | "ready" | "recovering" | "unresponsive" | "restarting" | "shutting-down" | "dead";
  readonly executionState: string;
  readonly executionCount: number;
  readonly lastExecutionTime: string;
  readonly executionStartTime: number | null;
  readonly displayName: string;
  readonly language: string;
  readonly languageInfo: object | null;
  readonly grammar: Grammar;
  readonly kernelSpec: object;
  readonly gatewayName: string | null;
  readonly name: string;
  readonly capabilities: { rename: boolean; disconnect: boolean; localSource: boolean };
  isDestroyed(): boolean;
  request(descriptor: RequestDescriptor): RequestHandle;
  onDidChangeGeneration(callback: (generation: number) => void): Disposable;
  onDidChangeConnectionState(callback: (state: Session["connectionState"]) => void): Disposable;
  onDidChangeExecutionState(callback: (state: string) => void): Disposable;
  onDidChangeStatus(callback: () => void): Disposable;
  onDidBecomeIdle(callback: () => void): Disposable;
  onDidDestroy(callback: () => void): Disposable;
  onDidRequestInput(
    callback: (request: {
      prompt: string;
      password: boolean;
      reply(value: string): void;
      onDidClose(callback: () => void): Disposable;
    }) => void,
  ): Disposable;
  interrupt(): void;
  restart(): Promise<boolean>;
  shutdown(): Promise<void>;
  disconnect(): void;
  rename(name: string): Promise<boolean>;
  getConnectionFile(): string | null;
};
```

`peekKernelState` reads already-known bindings and cached kernel metadata. It returns a frozen `KernelState` snapshot, or `null` when no live kernel is known for that item/editor/window. Use the captured command's `documentItem`, `embeddedEditor` and `window`; the query does not discover adapters, start the runtime, create session wrappers, parse source or add observers. `onDidChangeKernelState` is a passive, non-replaying subscription for changes to kernels, bindings and cached execution/connection state. Consumers can derive action availability from the snapshot's connection state and capabilities, and refresh it from this signal without retaining an execution session.

All listed members are required. A session is a stable public handle; it exposes no transport, internal kernel, middleware chain or mutable request registry. Its opaque UUID identity remains readable after destruction. Generation identifies the connection/process lifetime that produced a request or source receipt and changes when that lifetime retires. Compare complete identities; display names and execution counts alone are not identities.

`request()` returns immediately and submits work for dispatch on the next microtask, allowing subscriptions to observe even a synchronous answer. Both subscription methods report future changes without replaying old events. `done` resolves once for runtime failures as well as success; invalid descriptor types, purposes, priorities or source values throw a `TypeError` before any request is sent.

An execute request settles after its shell reply and trailing IOPub idle, in either order. Its output events carry notebook-format `stream`, `execute_result`, `display_data` and `error` records, plus `clear_output` and `update_display_data` controls. Execution count and lifecycle status arrive through `onDidChange`; they are never output records. `done.outputs` is the current notebook-format bundle after stream aggregation, clears and display updates. Each observer owns its records; reducing a bundle does not mutate the incoming message or another consumer's store.

`collectOutputs` defaults to `true`. A caller that already owns a streaming output store can set it to `false`; events, error details, count and terminal status still arrive, while `done.outputs` remains empty. This avoids retaining a second unbounded copy of a long-running stream in the request itself.

A complete request puts its kernel reply in `outcome.data`, including `matches`, `cursor_start` and `cursor_end` when supplied. An inspect request uses `outcome.data = { data: MimeBundle, found: boolean, ...replyFields }`. Timeouts and unavailable sessions carry empty fallback payloads: `{ matches: [] }` for complete and `{ data: {}, found: false }` for inspect. `cursorPos` selects the inspected position and defaults to the end of the submitted code.

`purpose: "user"` records ordinary execution history. `purpose: "query"` runs watches and inspection helpers without recording history or accepting stdin. Ordinary executions from every client update the shared session state and execution count. Queries marked by Lumine leave both unchanged, even when another window sent the query. A request's own count and duration describe only that request.

An `execute` request with `purpose: "query"` can opt in to `priority: "background"`. Ordered work may overtake a background query while it is still queued in this client. Background queries retain their order with each other; ordered requests retain their order with each other. Use the default priority for operations that depend on their position relative to ordinary work, such as creating or closing a kernel-side session. A query already sent to the kernel is allowed to finish.

User execution has no default timeout. Complete, inspect and query execution default to 10 seconds; `timeoutMs: 0` waits indefinitely. A timeout stops this caller's observation and accumulation, clears its subscriptions and timers, and releases callback references. It never interrupts already sent code.

## Minimal example

```js
const { CompositeDisposable, Disposable } = require("lumine");

module.exports = {
  consumeJupyterKernel(provider) {
    this.provider = provider;
    this.requests = new Set();
    return new Disposable(() => {
      for (const request of this.requests) request.dispose();
      this.requests.clear();
      this.provider = null;
    });
  },

  async run(code) {
    const session = this.provider?.getActiveKernel();
    if (!session) return;
    const request = session.request({ type: "execute", purpose: "user", code });
    this.requests.add(request);
    const subscriptions = new CompositeDisposable(
      request.onDidOutput((output) => this.appendOutput(output)),
      request.onDidChange((state) => this.updateState(state)),
    );
    try {
      const outcome = await request.done;
      if (session.generation === request.generation && !session.isDestroyed()) {
        this.finish(outcome);
      }
    } finally {
      subscriptions.dispose();
      request.dispose();
      this.requests.delete(request);
    }
  },
};
```

## Behavior

`getActiveKernel()` follows the active center document, including notebook adapters and pane items that declare `getJupyterKernel()`. Those items may also declare `onDidChangeJupyterKernel(callback)`. Explicit editor/item lookup returns that document's session independently of whichever document is active later. A fileless text editor appears as `Unsaved Editor <id>` in the provider's file list. Source parsing, cell selection and focused editor lookup belong to `jupyter.context` and `jupyter.cells`.

`signalKernelForItem(item, { session, generation, signal })` operates on the specified notebook adapter and its current binding. Capture the notebook's session with `getKernelForItem(item)` and pass that session and its generation. A missing or retired adapter, a closed notebook, a changed session or generation, and an unavailable action resolve to `false`. Interrupt and shutdown cancel the notebook owner's adapter executions for that session before signaling the shared process. Restart resolves to the session's restart result. Interrupt resolves to `true` after invoking the interrupt operation, and shutdown resolves to `true` after the session is released. Operation errors reject the promise.

`observeActiveKernel()` immediately reports the current session, then changes. The `onDid...` methods never replay. `onDidChangeKernels()` reports membership and binding changes. `onDidBecomeIdle()` follows ordinary work completed by any kernel client and coalesces bursts. Queries marked by Lumine cannot trigger another window's automatic refresh.

Connection lifecycle is separate from the execution state of the shared process. A recovering or unresponsive connection refuses new requests with `unavailable`; late messages cannot release its quarantine. Recovery never resends user code. A sent execution with an unconfirmed outcome returns `unknown` and an `ExecutionOutcomeUnknown` error; retrying it could repeat side effects. A queued execution known not to have been sent returns `cancelled` with `ExecutionCancelled`.

`restart()` keeps the session identity and retires the old generation once. Calls made while a restart is in progress share its outcome. The session refuses requests until the replacement responds on the shell and IOPub channels. Local sessions also prepare the input channel and finish configured non-interactive startup code. Gateway sessions open a fresh client connection to the same server session and can replace that connection once if its WebSocket opens but the kernel never answers. `restart()` resolves `true` when the replacement can accept requests, or `false` when the restart fails or the session closes.

`shutdown()` both asks the process to stop and releases the session, and its promise settles after graceful shutdown or the bounded force-close fallback. `disconnect()` releases an attached remote client connection when its capability is present. `gatewayName` labels a remote connection; `rename(name)` changes its remote session name when supported and otherwise resolves `false`. Kernel resources belong to the runtime; closing a consumer panel is not a reason to shut down or disconnect a session.

`onDidRequestInput()` exposes a kernel input request without constructing a dialog. The UI owns the view and listens to the token's `onDidClose()` signal; `reply()` answers once and refuses a late answer after the execution, generation or session has retired. Input requests close on trailing idle, restart and destruction. The REPL's UI controller creates its dialog on demand and disposes the dialog independently of the transport.

Lumine marks query executions in their message IDs. Local and remote connections recognize the marker in the echoed parent header and skip user-facing status, timing and counter updates. Ordinary executions from other clients remain visible. The marker grants no access to results. Request and client IDs still determine who receives output. Disposing an observation retains only transport ownership metadata until the reply and trailing idle arrive or the request settles in the transport. A remote connection tracks at most 64 outstanding query identities and refuses further queries while full. Reset and disconnect release them.

## Teardown

The consumer owns every request it creates and every subscription it adds. Return a disposable that drops the provider edge, disposes those requests and removes the subscriptions. `request.dispose()` and its AbortSignal settle observation with `cancelled`. A request still waiting in the local queue is removed before sending; an already sent request continues running and its protocol ledger remains until its terminal messages retire it. Only explicit `session.interrupt()` interrupts the kernel.

Restart, transport retirement and destruction invalidate pending observations and increment the session generation. Capture the session, request generation, target identity and source snapshot before asynchronous work; use those captured values to reject stale UI updates. Session retirement returns no-op subscriptions and refuses later work with `unavailable`.

## Versioning

`1.0.0` provided, `^1.0.0` consumed. This unreleased service is replaced together with all consumers when its contract changes; there are no legacy execution callbacks, compatibility aliases or parallel API versions.
