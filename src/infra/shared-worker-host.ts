import { EventEmitter } from "node:events";
import {
  MessageChannel,
  receiveMessageOnPort,
  type MessagePort,
  type Transferable,
  type Worker,
  type WorkerOptions,
} from "node:worker_threads";
import {
  createRetainedOperation,
  type RetainedNativeWorker,
  type RetainedOperation,
} from "@openclaw/worker-runtime/lifecycle";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { getSqliteRuntimeCapabilities } from "./bun-sqlite-library.js";
import { getDatabaseProcessRole } from "./database-engine/admission-scope.js";
import { getDatabaseEngineSelection } from "./database-engine/context.js";
import { getGatewayResourceProfile } from "./gateway-resource-profile.js";
import { resolveNodeCompileCacheEnv } from "./node-compile-cache-env.js";
import { postgresPoolState } from "./postgres-sync/pool-state.js";
import { runtimeProcessEntrypoints } from "./runtime-process-entrypoints.js";
import { resolveRuntimeProcessEntrypointUrl } from "./runtime-process-url.js";
import {
  resolveRuntimeWorkerThreadExecArgv,
  resolveRuntimeWorkerUrl,
} from "./runtime-worker-url.js";
import type {
  SharedWorkerHostKind,
  SharedWorkerHostReply,
  SharedWorkerHostRequest,
} from "./shared-worker-host.types.js";
import { trackSqliteDatabaseAdmissionWorker } from "./sqlite-database-admission.js";
import type { WorkerRetirementReason } from "./worker-cpu.js";
import { receiveWorkerMemoryPort, setTrackedWorkerHostedEndpoints } from "./worker-cpu.js";
import { registerHostedMemoryPredicates } from "./worker-memory-budget.js";
import {
  captureRetainedNativeWorkerSource,
  createRetainedNativeWorker,
} from "./worker-native-lifecycle.js";

const hostedEntrypoints = {
  "sqlite-store": runtimeProcessEntrypoints.sqliteStore,
  "session-transcript": runtimeProcessEntrypoints.sessionTranscript,
  "state-read": runtimeProcessEntrypoints.stateRead,
  "plugin-model-catalog-read": runtimeProcessEntrypoints.pluginModelCatalogRead,
} satisfies Record<SharedWorkerHostKind, unknown>;

// An idle endpoint that cannot acknowledge its stop has no other termination boundary.
const ENDPOINT_STOP_DEADLINE_MS = 10_000;
// Busy work without its own timeout must not postpone stop escalation indefinitely.
const ENDPOINT_STOP_MAX_WAIT_MS = 300_000;

/** Owners stop an idle endpoint for these reasons; every other reason replaces the host. */
const logicalStopReasons = new Set<WorkerRetirementReason>([
  "idle_timeout",
  "idle-expiry",
  "rotation",
  "memory_pressure",
  "closed",
  "dispose",
  "shutdown",
]);

const state = resolveGlobalSingleton(
  Symbol.for("openclaw.sharedWorkerHost"),
  (): { host?: SharedWorkerHost; nextEndpointId: number } => ({ nextEndpointId: 0 }),
);

function hostedKind(url: URL): SharedWorkerHostKind | undefined {
  for (const [kind, entrypoint] of Object.entries(hostedEntrypoints)) {
    // Retained update generations and sealed copies keep their own isolates.
    if (resolveRuntimeWorkerUrl(entrypoint).href === url.href) {
      // SAFETY: Keys come from the typed hostedEntrypoints table above.
      return kind as SharedWorkerHostKind;
    }
  }
  return undefined;
}

/**
 * The kind this process would run in the shared host. Only the lean Gateway profile and
 * one-shot CLI processes host, and only where explicit SQLite close releases native resources.
 * A one-shot command waits for each core worker before its first request, so one shared
 * isolate loads their common code once instead of once per worker.
 */
function hostableKind(url: URL): SharedWorkerHostKind | undefined {
  if (
    getGatewayResourceProfile()?.profile !== "lean" &&
    getDatabaseProcessRole() !== "cli-oneshot"
  ) {
    return undefined;
  }
  const kind = hostedKind(url);
  // Without qualified native close, owners rotate so worker exit releases handles and locks;
  // a logical endpoint stop has no such exit, so these runtimes keep dedicated workers.
  if (!kind || !getSqliteRuntimeCapabilities().explicitSqliteCloseReleasesNativeResources) {
    return undefined;
  }
  // The Postgres bridge binds one pool per isolate; hosted endpoints cannot share it.
  const engines = getDatabaseEngineSelection()?.effectiveEngines;
  if (postgresPoolState.endpoints || (engines && Object.values(engines).includes("postgres"))) {
    return undefined;
  }
  return kind;
}

/**
 * Pure and synchronous: whether a new slot for this worker would run inside the shared host.
 * Never while a failed host is still exiting, so at most one host isolate exists at a time.
 * Every pool lane of a hosted kind is an endpoint, since each extra lane would otherwise boot
 * its own isolate. In the lean Gateway a keyed SQLite carrier admits one live endpoint per key.
 */
export function claimsSharedHostSlot(url: URL, key?: string): boolean {
  if (!hostableKind(url)) {
    return false;
  }
  const host = state.host;
  return (
    !host ||
    (!host.failure &&
      (!key || getDatabaseProcessRole() === "cli-oneshot" || !host.hasEndpoint(key)))
  );
}

/** Includes construction and retirement until the native owner joins the physical host. */
function hasSharedWorkerHost(): boolean {
  return state.host !== undefined;
}

/**
 * Budget ownership. A pool's lanes are endpoints while its next lane would be hosted. A carrier
 * key stays owned while its endpoint is occupied, not only while it could launch.
 */
function claimsSharedHostMemorySlot(url: string, key?: string): boolean {
  const workerUrl = new URL(url);
  return (
    (key !== undefined && state.host?.hasEndpoint(key) === true) ||
    claimsSharedHostSlot(workerUrl, key)
  );
}

/** Callers check claimsSharedHostSlot first; this never falls back to a dedicated Worker. */
export function createHostedWorker(
  url: URL,
  options: Pick<WorkerOptions, "workerData" | "transferList">,
  { key, ready }: { key?: string; ready: boolean },
): HostedWorkerEndpoint {
  const kind = hostedKind(url);
  if (!kind) {
    throw new Error(`Worker ${url.href} cannot run in the shared worker host`);
  }
  state.host ??= new SharedWorkerHost();
  return new HostedWorkerEndpoint(state.host, kind, key ?? kind, options, ready);
}

export function isHostedWorkerEndpoint(worker: unknown): worker is HostedWorkerEndpoint {
  return worker instanceof HostedWorkerEndpoint;
}

async function stopSharedWorkerHostEndpoints(): Promise<void> {
  await Promise.all(
    [...(state.host?.endpoints.values() ?? [])].map((endpoint) => {
      endpoint.retiring("shutdown");
      return endpoint.terminate();
    }),
  );
}

class SharedWorkerHost {
  /** Supervised, so synchronous callers can observe its exit through service(). */
  readonly worker: RetainedNativeWorker;
  readonly control: MessagePort;
  readonly endpoints = new Map<number, HostedWorkerEndpoint>();
  /** Shared [activeWorkCount, workSequence] counters updated atomically by the worker isolate. */
  private readonly activeWork = new Int32Array(new SharedArrayBuffer(8));
  failure?: Error;
  /** The endpoint whose stop or failure replaced this host, when one did. */
  failedBy?: HostedWorkerEndpoint;
  private physicalStop?: RetainedOperation<void>;
  private servicing = false;

  constructor() {
    const { port1, port2 } = new MessageChannel();
    this.control = port1;
    const url = resolveRuntimeProcessEntrypointUrl("sharedWorkerHost");
    // Plain task pools own no native close of their own; terminal close of the host's native
    // source stops their endpoints, so the host joins before the source checks for live workers.
    captureRetainedNativeWorkerSource({ runtimeGeneration: undefined }).retainSharedHost(
      stopSharedWorkerHostEndpoints,
    );
    this.worker = createRetainedNativeWorker(url, {
      env: resolveNodeCompileCacheEnv(),
      execArgv: resolveRuntimeWorkerThreadExecArgv(url),
      workerData: {
        sharedWorkerHost: true,
        control: port2,
        activeWork: this.activeWork,
        databaseEngineSelection: getDatabaseEngineSelection(),
      },
      transferList: [port2],
      // The largest standalone member (SQLite store) uses the same bounded nursery.
      resourceLimits: { maxOldGenerationSizeMb: 512, maxYoungGenerationSizeMb: 16 },
    });
    this.worker.on("started", () => {
      // Hosted modules publish database admission facts under this one physical thread.
      trackSqliteDatabaseAdmissionWorker(this.worker);
      setTrackedWorkerHostedEndpoints(this.worker, () => this.endpoints.size);
    });
    this.worker.on("message", (message: unknown) => {
      receiveWorkerMemoryPort(this.worker, message);
    });
    this.control.on("message", (reply: SharedWorkerHostReply) => this.receive(reply));
    this.control.unref();
    this.worker.unref();
    this.worker.on("error", (error) => {
      this.fail(error);
      // A refused constructor has no native Worker and no exit event to join.
      this.observePhysicalStop();
    });
    // Execution exit is observable synchronously; live endpoints fail before the join.
    this.worker.on("execution-exit", (code) => {
      this.failure ??= new Error(`Shared worker host exited with code ${code ?? "unknown"}`);
      this.control.close();
      // Map iteration tolerates each endpoint removing itself.
      for (const endpoint of this.endpoints.values()) {
        if (!endpoint.awaitingHostJoin) {
          endpoint.finish(code ?? 1, this.failure);
        }
      }
    });
    this.worker.once("exit", (code) => this.joined(code));
  }

  /** Physical join: the last logically stopped endpoint settles only now. */
  private joined(code: number | undefined): void {
    this.failure ??= new Error("Shared worker host exited");
    this.control.close();
    for (const endpoint of this.endpoints.values()) {
      if (endpoint.awaitingHostJoin) {
        endpoint.finish(0);
      } else {
        endpoint.finish(code ?? 1, this.failure);
      }
    }
    if (state.host === this) {
      state.host = undefined;
    }
  }

  private stopPhysically(): void {
    if (this.physicalStop) {
      return;
    }
    const stopping = this.worker.stop();
    this.physicalStop = stopping;
    void stopping.result.then(
      () => this.observePhysicalStop(),
      () => this.observePhysicalStop(),
    );
  }

  /** Native stop outcomes are retained, so synchronous callers see them through service(). */
  private observePhysicalStop(): void {
    const outcome = this.physicalStop?.read();
    if (!outcome || outcome.status === "pending") {
      return;
    }
    if (outcome.status === "fulfilled") {
      this.joined(this.worker.executionExitCode);
      return;
    }
    // The supervisor could not confirm exit: stops fail without claiming a join; a retry restarts.
    this.physicalStop = undefined;
    for (const endpoint of this.endpoints.values()) {
      endpoint.rejectStop(outcome.error);
    }
  }

  hasEndpoint(key: string): boolean {
    for (const endpoint of this.endpoints.values()) {
      if (endpoint.key === key) {
        return true;
      }
    }
    return false;
  }

  send(request: SharedWorkerHostRequest, transferList: Transferable[] = []): void {
    this.control.postMessage(request, transferList);
  }

  currentWork(): { sequence: number; active: boolean } {
    const active = Atomics.load(this.activeWork, 0) > 0;
    return { sequence: this.workSequence(), active };
  }

  workSequence(): number {
    return Atomics.load(this.activeWork, 1);
  }

  /**
   * Defer a graceful logical stop deadline only while the work that was already running when the
   * stop was requested is still running, then allow one final full deadline for acknowledgement.
   */
  canDeferStopDeadline(endpoint: HostedWorkerEndpoint): boolean {
    if (this.failure || !endpoint.canDeferLogicalStop()) {
      return false;
    }
    let hasLiveSibling = false;
    for (const other of this.endpoints.values()) {
      if (other !== endpoint && !other.executionStopped && !other.isStopping()) {
        hasLiveSibling = true;
        break;
      }
    }
    if (!hasLiveSibling) {
      return false;
    }
    const requested = endpoint.stopRequestWork;
    if (!requested) {
      return false;
    }
    const current = this.currentWork();
    if (!requested.active) {
      if (!current.active) {
        return false;
      }
      // Queued sibling work can enter before the separate control port delivers stop.
      endpoint.stopRequestWork = current;
      return true;
    }
    // The captured work still holds the thread; later work cannot renew this snapshot.
    if (current.active && current.sequence === requested.sequence) {
      return true;
    }
    // It ended: allow one last full deadline for the acknowledgement, never more for progress alone.
    if (!endpoint.finalStopDeadline) {
      endpoint.finalStopDeadline = true;
      return true;
    }
    return false;
  }

  /** Every hosted endpoint fails explicitly; the next claim starts a replacement host. */
  fail(cause: Error, endpoint?: HostedWorkerEndpoint): void {
    if (!this.failure) {
      this.failure = new Error(`Shared worker host failed: ${cause.message}`, { cause });
      this.failedBy = endpoint;
    }
    this.stopPhysically();
  }

  receive(reply: SharedWorkerHostReply): void {
    const endpoint = this.endpoints.get(reply.id);
    if (!endpoint) {
      return;
    }
    if (reply.type === "started") {
      endpoint.markStarted();
    } else if (reply.type === "stopping") {
      endpoint.markStopDelivered();
    } else if (reply.type === "stopped") {
      if (this.endpoints.size > 1 || this.failure) {
        endpoint.finish(0);
        return;
      }
      // The last endpoint's retirement joins the physical host, releasing isolate-wide state.
      // Until then claims refuse, so only one host isolate exists.
      endpoint.awaitingHostJoin = true;
      this.failure = new Error("Shared worker host retired after its last endpoint stopped");
      this.stopPhysically();
    } else if (reply.type === "failed") {
      this.fail(new Error(`${endpoint.kind} endpoint failed: ${reply.reason}`), endpoint);
    }
  }

  /** Synchronous callers observe replies, overdue stops and physical exit without the event loop. */
  service(): void {
    if (this.servicing) {
      return;
    }
    this.servicing = true;
    try {
      this.worker.service();
      this.observePhysicalStop();
      let received;
      while (!this.failure && (received = receiveMessageOnPort(this.control))) {
        // SAFETY: Only the host worker writes this private control channel.
        this.receive(received.message as SharedWorkerHostReply);
      }
      const now = performance.now();
      for (const endpoint of this.endpoints.values()) {
        if (endpoint.stopDeadlineAt !== undefined && now >= endpoint.stopDeadlineAt) {
          endpoint.checkStopDeadline(now, false);
        }
      }
    } finally {
      this.servicing = false;
    }
  }
}

/**
 * A logical endpoint with its own port, admission and queue. It never claims to be a native
 * Worker: a graceful stop detaches it from the host, and any other stop replaces the host.
 */
export class HostedWorkerEndpoint extends EventEmitter implements RetainedNativeWorker {
  readonly id: number;
  started = false;
  executionStopped = false;
  executionExitCode?: number;
  terminalFailure?: Error;
  private readonly port: MessagePort;
  private stopped = createRetainedOperation<void>(() => this.service());
  private stopRequested = false;
  awaitingHostJoin = false;
  private logicalStop = false;
  private physicalStop = false;
  private shutdownStop = false;
  private stopDelivered = false;
  private stopDeadline?: NodeJS.Timeout;
  private stopRecoveryDeadlineAt?: number;
  stopDeadlineAt?: number;
  stopRequestWork?: { sequence: number; active: boolean };
  finalStopDeadline = false;

  constructor(
    private readonly host: SharedWorkerHost,
    readonly kind: SharedWorkerHostKind,
    readonly key: string,
    options: Pick<WorkerOptions, "workerData" | "transferList">,
    ready: boolean,
  ) {
    super();
    this.id = ++state.nextEndpointId;
    const { port1, port2 } = new MessageChannel();
    this.port = port1;
    this.port.on("message", (message: unknown) => this.emit("message", message));
    this.port.on("messageerror", (error) => this.emit("messageerror", error));
    host.endpoints.set(this.id, this);
    host.send(
      { type: "attach", id: this.id, kind, port: port2, workerData: options.workerData, ready },
      [port2, ...(options.transferList ?? [])],
    );
  }

  get threadId(): number {
    return this.host.worker.threadId;
  }

  /** The supervised host exposes no event-loop utilization to the main thread. */
  readonly performance = undefined;

  cpuUsage(...args: Parameters<Worker["cpuUsage"]>): ReturnType<Worker["cpuUsage"]> {
    return this.host.worker.cpuUsage(...args);
  }

  getHeapStatistics(): ReturnType<Worker["getHeapStatistics"]> {
    return this.host.worker.getHeapStatistics();
  }

  postMessage(value: unknown, transferList?: readonly Transferable[]): void {
    this.port.postMessage(value, transferList ? [...transferList] : []);
  }

  ref(): this {
    this.port.ref();
    return this;
  }

  unref(): this {
    this.port.unref();
    return this;
  }

  /**
   * Record why the owner is stopping this endpoint. Only an idle owner reason permits a logical
   * stop; cancellation, failure or an unknown reason keeps the physical termination boundary.
   */
  retiring(reason: WorkerRetirementReason): void {
    if (reason === "shutdown") {
      this.shutdownStop = true;
    }
    if (logicalStopReasons.has(reason)) {
      this.logicalStop = true;
    } else {
      this.physicalStop = true;
    }
  }

  isStopping(): boolean {
    return this.stopRequested;
  }

  /** Another endpoint replaced the host; this endpoint's own start did not fail. */
  get stoppedByCoTenant(): boolean {
    const responsible = this.host.failedBy;
    return responsible !== undefined && responsible !== this;
  }

  canDeferLogicalStop(): boolean {
    return (
      this.logicalStop &&
      !this.physicalStop &&
      !this.shutdownStop &&
      !this.awaitingHostJoin &&
      !this.stopDelivered
    );
  }

  markStarted(): void {
    this.started = true;
    this.emit("started");
  }

  markStopDelivered(): void {
    if (this.executionStopped || this.stopDelivered) {
      return;
    }
    const canRenewCleanupDeadline = this.canDeferLogicalStop();
    this.stopDelivered = true;
    if (canRenewCleanupDeadline && this.stopDeadlineAt !== undefined) {
      this.armStopDeadline();
    }
  }

  service(): void {
    this.host.service();
    let received;
    while (!this.executionStopped && (received = receiveMessageOnPort(this.port))) {
      this.emit("message", received.message);
    }
  }

  stop() {
    const status = this.stopped.operation.read().status;
    if (status === "rejected" || (this.executionStopped && status !== "fulfilled")) {
      this.stopped = createRetainedOperation<void>(() => this.service());
      if (this.executionStopped) {
        // A retry after the physical join has nothing left to stop.
        this.stopped.resolve();
      }
    }
    if (!this.stopRequested && !this.executionStopped) {
      this.stopRequested = true;
      this.stopDelivered = false;
      this.stopRequestWork = this.host.currentWork();
      this.finalStopDeadline = false;
      if (this.logicalStop && !this.physicalStop && !this.host.failure) {
        const now = performance.now();
        this.stopRecoveryDeadlineAt = now + ENDPOINT_STOP_MAX_WAIT_MS;
        this.host.send({ type: "stop", id: this.id });
        this.armStopDeadline(now);
      } else {
        this.host.fail(new Error(`${this.kind} endpoint required physical termination`), this);
      }
    }
    return this.stopped.operation;
  }

  private armStopDeadline(now = performance.now()): void {
    clearTimeout(this.stopDeadline);
    this.stopDeadlineAt = Math.min(
      now + ENDPOINT_STOP_DEADLINE_MS,
      this.stopRecoveryDeadlineAt ?? Infinity,
    );
    // The host closes the data port before acknowledging on the control port.
    // Keep the deadline referenced until the stop settles.
    this.stopDeadline = setTimeout(() => {
      this.checkStopDeadline(performance.now(), true);
    }, this.stopDeadlineAt - now);
  }

  checkStopDeadline(now: number, fromTimer: boolean): void {
    if (this.executionStopped || this.stopDeadlineAt === undefined) {
      return;
    }
    if (!fromTimer && now < this.stopDeadlineAt) {
      return;
    }
    if (
      this.stopRecoveryDeadlineAt !== undefined &&
      now < this.stopRecoveryDeadlineAt &&
      this.host.canDeferStopDeadline(this)
    ) {
      this.armStopDeadline(now);
      return;
    }
    this.clearStopDeadline();
    this.host.fail(new Error(`${this.kind} endpoint did not stop`), this);
  }

  private clearStopDeadline(): void {
    clearTimeout(this.stopDeadline);
    this.stopDeadline = undefined;
    this.stopDeadlineAt = undefined;
    this.stopRecoveryDeadlineAt = undefined;
    this.stopDelivered = false;
    this.stopRequestWork = undefined;
    this.finalStopDeadline = false;
  }

  /** The host could not confirm physical exit; a later stop retries it. */
  rejectStop(error: unknown): void {
    if (!this.executionStopped) {
      this.clearStopDeadline();
      this.stopRequested = false;
      this.stopped.reject(error);
    }
  }

  terminate(): Promise<void> {
    return this.stop().result;
  }

  finish(code: number, failure?: Error): void {
    if (this.executionStopped) {
      return;
    }
    this.clearStopDeadline();
    this.executionStopped = true;
    this.executionExitCode = code;
    this.terminalFailure = failure;
    this.host.endpoints.delete(this.id);
    this.port.close();
    if (failure && this.listenerCount("error") > 0) {
      this.emit("error", failure);
    }
    this.emit("execution-exit", code);
    this.stopped.resolve();
    this.emit("exit", code);
  }
}

registerHostedMemoryPredicates(claimsSharedHostMemorySlot, hasSharedWorkerHost);
