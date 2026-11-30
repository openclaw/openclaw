import type { ChildProcess } from "node:child_process";
import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
import {
  resolveRuntimeWorkerArgv,
  spawnOomScoreAdjusted as spawn,
} from "openclaw/plugin-sdk/process-runtime";
import type { LocalModelSummary } from "./models.js";
import {
  FoundryLocalError,
  type WorkerConfig,
  type WorkerReply,
  type WorkerRequest,
} from "./protocol.js";

type Operation = Exclude<WorkerRequest, { kind: "init" } | { kind: "cancel" }>;
type OperationReply = Exclude<WorkerReply, { kind: "error" } | { kind: "progress" }>;
type Task = {
  request: Operation;
  signal?: AbortSignal;
  /** Set once the caller has been rejected; the worker reply is still awaited before reuse. */
  settled: boolean;
  /** Queue-plus-execution deadline from enqueue, then the abandonment grace once the caller is gone. */
  timer?: ReturnType<typeof setTimeout>;
  abort: () => void;
  onProgress?: (percent: number) => void;
  resolve: (reply: OperationReply) => void;
  reject: (error: unknown) => void;
};
type Worker = {
  child: ChildProcess;
  retiring: boolean;
  closed: Promise<void>;
  resolveClosed: () => void;
  killTimer?: ReturnType<typeof setTimeout>;
};
type Lease = { timer: ReturnType<typeof setTimeout> };
/** "abandoned" means server-side generation may still be running against the model. */
export type LeaseOutcome = "complete" | "abandoned";

const MAX_PENDING = 4;
const STOP_GRACE_MS = 10_000;
/** How long an abandoned native call may keep the worker before it is recycled. */
const ABANDON_GRACE_MS = 10_000;
/** How long SIGKILL may take before the worker is treated as unstoppable. */
const KILL_CONFIRM_MS = 10_000;
/** End-to-end limits from enqueue, covering queue wait and the native call, with or without a caller signal. */
const OPERATION_LIMIT_MS: Record<Operation["kind"], number> = {
  list: 120_000,
  catalog: 120_000,
  ensure: 600_000,
  download: 2 * 60 * 60_000,
};
/** A generation still holding its model after this long is abandoned and its worker recycled. */
const LEASE_MAX_MS = 15 * 60_000;

function workerEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  // The native SDK resolves its default app data under the user profile.
  for (const key of [
    "SystemRoot",
    "SYSTEMROOT",
    "WINDIR",
    "TEMP",
    "TMP",
    "USERPROFILE",
    "LOCALAPPDATA",
    "APPDATA",
  ]) {
    if (process.env[key]) {
      env[key] = process.env[key];
    }
  }
  return env;
}

/**
 * Serializes all SDK work through one warm process that owns the only FoundryLocalManager.
 * Native calls cannot be interrupted, so an aborted or over-time active call rejects its caller
 * at once and the slot drains when the worker answers, or the worker is recycled after a grace.
 * A successful ensure leases the slot until its generation settles, so model switches never
 * unload a model that is still generating. The SDK cannot confirm that an abandoned HTTP
 * generation stopped, so an abandoned lease recycles the worker, and new work waits for its
 * confirmed exit. If the exit cannot be confirmed the client is poisoned until Gateway restart.
 */
export class FoundryWorkerClient {
  private readonly workerUrl: URL;
  private readonly config: WorkerConfig;
  private readonly preflight: () => Promise<void>;
  private readonly queue: Task[] = [];
  private active?: Task;
  /** Held from an ensure reply until its caller's generation settles. */
  private lease?: Lease;
  private worker?: Worker;
  private closed = false;
  private poisoned?: FoundryLocalError;
  private stopping?: Promise<void>;

  constructor(options: { workerUrl: URL; config: WorkerConfig; preflight: () => Promise<void> }) {
    this.workerUrl = options.workerUrl;
    this.config = options.config;
    this.preflight = options.preflight;
  }

  async listCached(signal?: AbortSignal): Promise<LocalModelSummary[]> {
    const reply = await this.run({ kind: "list" }, signal);
    return reply.kind === "models" ? reply.models : [];
  }

  async listCatalog(signal?: AbortSignal): Promise<LocalModelSummary[]> {
    const reply = await this.run({ kind: "catalog" }, signal);
    return reply.kind === "models" ? reply.models : [];
  }

  /**
   * Loads one cached local model and returns its loopback OpenAI-compatible origin. The worker
   * slot stays leased until `release`, so no other operation can unload the model while the
   * caller is still generating against it.
   */
  async ensure(
    model: string,
    signal?: AbortSignal,
  ): Promise<{ baseUrl: string; release: (outcome: LeaseOutcome) => void }> {
    const reply = await this.run({ kind: "ensure", model }, signal);
    if (reply.kind !== "ready") {
      throw new FoundryLocalError("runtime", "unexpected worker reply");
    }
    const lease = this.lease;
    return {
      baseUrl: reply.baseUrl,
      release: (outcome) => {
        if (!lease || this.lease !== lease) {
          return;
        }
        clearTimeout(lease.timer);
        if (outcome === "abandoned" && this.worker) {
          // The lease ends when the recycled worker's exit is confirmed.
          this.recycle(this.worker);
          return;
        }
        this.lease = undefined;
        this.dispatch();
      },
    };
  }

  /** Explicit model download; callers own the user's consent. */
  async download(
    model: string,
    options: { signal?: AbortSignal; onProgress?: (percent: number) => void } = {},
  ): Promise<void> {
    await this.run({ kind: "download", model }, options.signal, options.onProgress);
  }

  stop(): Promise<void> {
    if (this.stopping) {
      return this.stopping;
    }
    this.closed = true;
    if (this.lease) {
      clearTimeout(this.lease.timer);
      this.lease = undefined;
    }
    for (const task of this.queue.splice(0)) {
      this.settle(task, undefined, new FoundryLocalError("cancelled", "plugin stopped"));
    }
    if (this.active) {
      this.settle(this.active, undefined, new FoundryLocalError("cancelled", "plugin stopped"));
    }
    const worker = this.worker;
    if (!worker) {
      this.stopping = Promise.resolve();
      return this.stopping;
    }
    // Disconnect lets the worker dispose its manager; kill only if it does not exit.
    const timer = setTimeout(() => this.recycle(worker), STOP_GRACE_MS);
    timer.unref?.();
    if (!worker.retiring) {
      worker.retiring = true;
      try {
        worker.child.disconnect();
      } catch {
        this.recycle(worker);
      }
    }
    this.stopping = worker.closed
      .finally(() => clearTimeout(timer))
      .then(() => {
        if (this.poisoned) {
          throw this.poisoned;
        }
      });
    return this.stopping;
  }

  private async run(
    request: Operation,
    signal?: AbortSignal,
    onProgress?: (percent: number) => void,
  ): Promise<OperationReply> {
    signal?.throwIfAborted();
    this.assertOpen();
    await this.preflight();
    signal?.throwIfAborted();
    this.assertOpen();
    if (this.queue.length + (this.active || this.lease ? 1 : 0) >= MAX_PENDING) {
      throw new FoundryLocalError("busy");
    }
    return await new Promise<OperationReply>((resolve, reject) => {
      const task: Task = {
        request,
        signal,
        settled: false,
        onProgress,
        resolve,
        reject,
        abort: () => this.cancel(task),
      };
      const limitMs = OPERATION_LIMIT_MS[request.kind];
      task.timer = setTimeout(() => this.expire(task, limitMs), limitMs);
      task.timer.unref?.();
      this.queue.push(task);
      signal?.addEventListener("abort", task.abort, { once: true });
      this.dispatch();
    });
  }

  private assertOpen(): void {
    if (this.poisoned) {
      throw this.poisoned;
    }
    if (this.closed) {
      throw new FoundryLocalError("cancelled", "plugin stopped");
    }
  }

  private settle(task: Task, reply?: OperationReply, failure?: unknown): void {
    if (task.settled) {
      return;
    }
    task.settled = true;
    clearTimeout(task.timer);
    task.signal?.removeEventListener("abort", task.abort);
    if (reply) {
      task.resolve(reply);
    } else {
      task.reject(failure);
    }
  }

  private cancel(task: Task): void {
    const reason = task.signal?.reason ?? new FoundryLocalError("cancelled");
    const index = this.queue.indexOf(task);
    if (index !== -1) {
      this.queue.splice(index, 1);
      this.settle(task, undefined, reason);
      return;
    }
    if (this.active === task) {
      this.abandon(task, reason);
    }
  }

  private expire(task: Task, limitMs: number): void {
    const seconds = Math.round(limitMs / 1000);
    const index = this.queue.indexOf(task);
    if (index !== -1) {
      this.queue.splice(index, 1);
      this.settle(
        task,
        undefined,
        new FoundryLocalError(
          "timeout",
          `${task.request.kind} waited over ${seconds}s and was never sent to the worker`,
        ),
      );
      return;
    }
    if (this.active === task) {
      this.abandon(
        task,
        new FoundryLocalError("timeout", `${task.request.kind} exceeded ${seconds}s`),
      );
    }
  }

  /** Rejects the active caller now; recycles the worker if the native call does not end soon. */
  private abandon(task: Task, reason: unknown): void {
    this.settle(task, undefined, reason);
    const worker = this.worker;
    if (!worker || worker.retiring) {
      return;
    }
    this.send(worker, { kind: "cancel" });
    task.timer = setTimeout(() => {
      if (this.active === task) {
        this.recycle(worker);
      }
    }, ABANDON_GRACE_MS);
    task.timer.unref?.();
  }

  private dispatch(): void {
    if (this.closed || this.active || this.lease || this.worker?.retiring) {
      return;
    }
    const task = this.queue.shift();
    if (!task) {
      return;
    }
    this.active = task;
    if (!this.worker) {
      try {
        this.start();
      } catch (error) {
        this.finish(
          undefined,
          new FoundryLocalError("runtime", error instanceof Error ? error.message : undefined),
        );
        return;
      }
    }
    if (this.worker) {
      this.send(this.worker, task.request);
    }
  }

  private start(): void {
    const child = spawn(process.execPath, resolveRuntimeWorkerArgv(this.workerUrl), {
      env: workerEnv(),
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    const { promise: closed, resolve: resolveClosed } = createDeferred();
    const worker: Worker = { child, retiring: false, closed, resolveClosed };
    this.worker = worker;
    child.on("message", (reply: WorkerReply) => this.receive(worker, reply));
    child.once("disconnect", () => {
      // stop() disconnects on purpose so the worker can dispose its manager.
      if (!worker.retiring) {
        this.recycle(worker);
      }
    });
    // Node 26 on Windows emits only "exit", never "close", after a parent-initiated disconnect.
    let gone = false;
    const onGone = () => {
      if (gone) {
        return;
      }
      gone = true;
      clearTimeout(worker.killTimer);
      if (this.worker === worker && !this.poisoned) {
        this.worker = undefined;
        if (this.lease) {
          // The model and any generation using it ended with the process.
          clearTimeout(this.lease.timer);
          this.lease = undefined;
        }
        if (this.active) {
          this.finish(undefined, new FoundryLocalError("runtime", "worker exited"));
        } else {
          this.dispatch();
        }
      }
      worker.resolveClosed();
    };
    child.once("exit", onGone);
    child.once("close", onGone);
    child.on("error", () => {
      if (child.pid === undefined) {
        onGone();
      } else {
        this.recycle(worker);
      }
    });
    this.send(worker, { kind: "init", config: this.config });
  }

  private send(worker: Worker, request: WorkerRequest): void {
    try {
      worker.child.send(request, (error) => {
        if (error) {
          this.recycle(worker);
        }
      });
    } catch {
      this.recycle(worker);
    }
  }

  private receive(worker: Worker, reply: WorkerReply): void {
    if (this.worker !== worker || worker.retiring) {
      return;
    }
    if (reply.kind === "progress") {
      if (this.active && !this.active.settled) {
        this.active.onProgress?.(reply.percent);
      }
      return;
    }
    if (reply.kind === "error") {
      this.finish(undefined, new FoundryLocalError(reply.code, reply.detail));
      return;
    }
    this.finish(reply);
  }

  private finish(reply?: OperationReply, failure?: unknown): void {
    const task = this.active;
    if (!task) {
      return;
    }
    this.active = undefined;
    clearTimeout(task.timer);
    const worker = this.worker;
    if (reply?.kind === "ready" && !task.settled && worker) {
      const timer = setTimeout(() => this.recycle(worker), LEASE_MAX_MS);
      timer.unref?.();
      this.lease = { timer };
    }
    this.settle(task, reply, failure);
    this.dispatch();
  }

  /** Kills the worker; new work waits for its confirmed exit or fails once it is poisoned. */
  private recycle(worker: Worker): void {
    if (this.worker !== worker || worker.killTimer) {
      return;
    }
    worker.retiring = true;
    worker.killTimer = setTimeout(() => this.poison(worker), KILL_CONFIRM_MS);
    worker.killTimer.unref?.();
    worker.child.kill("SIGKILL");
  }

  private poison(worker: Worker): void {
    if (this.worker !== worker || this.poisoned) {
      return;
    }
    const poisoned = new FoundryLocalError("stop-unconfirmed", `pid ${worker.child.pid}`);
    this.poisoned = poisoned;
    if (this.lease) {
      clearTimeout(this.lease.timer);
      this.lease = undefined;
    }
    for (const task of this.queue.splice(0)) {
      this.settle(task, undefined, poisoned);
    }
    const active = this.active;
    if (active) {
      this.active = undefined;
      clearTimeout(active.timer);
      this.settle(active, undefined, poisoned);
    }
    worker.resolveClosed();
  }
}
