import { EventEmitter } from "node:events";
import { MessageChannel, type Worker } from "node:worker_threads";
import {
  resolveWorkspaceWorkerExecArgv,
  resolveWorkspaceWorkerUrl,
} from "openclaw/plugin-sdk/agent-workspace-runtime";
import { materializeErrorStack, toErrorObject } from "openclaw/plugin-sdk/error-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import {
  createSubsystemLogger,
  resolveGlobalSingleton,
} from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import { createCpuTrackedWorker } from "openclaw/plugin-sdk/process-runtime";
import { getResourceProfile } from "openclaw/plugin-sdk/resource-profile";
import type { MemoryFileWatcherOptions } from "./file-watcher.js";
import type {
  LocalWatchCommand,
  LocalWatchEvent,
  MemoryWatchFacts,
} from "./local-watch-protocol.js";

const log = createSubsystemLogger("memory");
const owner = resolveGlobalSingleton(
  Symbol.for("openclaw.memory.localWatchTransport"),
  (): { transport?: MemoryWatchTransport } => ({}),
);

const RESTART_DELAYS_MS = [500, 2_000, 5_000];
const FAILURE_WINDOW_MS = 60_000;
type WatchHost = EventEmitter & Pick<Worker, "postMessage" | "terminate">;
type WorkerRun = {
  worker: WatchHost;
  inThread: boolean;
  exited: ReturnType<typeof createDeferred<void>>;
  failure?: Error;
  replaced?: boolean;
};
type Subscription = { watcher: LocalMemoryFileWatcher; closing: boolean };

class MemoryWatchTransport {
  private run?: WorkerRun;
  private readonly subscriptions = new Map<number, Subscription>();
  private nextId = 0;
  private failures: number[] = [];
  private failure?: { error: Error; exhausted: boolean };
  private restartTimer?: ReturnType<typeof setTimeout>;
  private retirement?: Promise<void>;

  get retiring(): boolean {
    return Boolean(this.retirement);
  }

  private hasOpenSubscriptions(): boolean {
    return [...this.subscriptions.values()].some((entry) => !entry.closing);
  }

  // Lean serves memory watches on the Gateway thread unless one covers extraPaths, whose large
  // trees cost main-thread CPU and, when polled, Gateway heap.
  private startWorker(): void {
    let run: WorkerRun;
    try {
      const inThread =
        getResourceProfile() === "lean" &&
        ![...this.subscriptions.values()].some(
          ({ watcher, closing }) => !closing && watcher.watchesExtraPaths,
        );
      run = {
        worker: inThread
          ? startInThreadWatchHost()
          : createCpuTrackedWorker(resolveWorkspaceWorkerUrl("memory"), {
              execArgv: resolveWorkspaceWorkerExecArgv("memory"),
              name: "memory-files",
            }),
        inThread,
        exited: createDeferred<void>(),
      };
    } catch (error) {
      this.recover(toErrorObject(error, "Memory file worker failed to start"));
      return;
    }
    this.run = run;
    this.failure = undefined;
    run.worker.on("message", (event: LocalWatchEvent) => {
      if (event.type === "shutdown") {
        if (event.error) {
          run.failure = new Error(event.error);
          materializeErrorStack(run.failure);
          void run.worker.terminate().catch((error: unknown) => run.exited.reject(error));
        }
      } else if (!run.replaced || event.type !== "closed") {
        this.subscriptions.get(event.id)?.watcher.receive(event);
      }
    });
    run.worker.on("error", (error) => {
      run.failure = toErrorObject(error, "Memory file worker failed");
      materializeErrorStack(run.failure);
    });
    run.worker.on("exit", (code) => {
      this.run = undefined;
      if (run.replaced && code === 0 && !run.failure) {
        run.exited.resolve();
        if (!this.retiring && this.hasOpenSubscriptions()) {
          this.startWorker();
        }
        return;
      }
      if (!this.retiring || code !== 0) {
        run.failure ??= new Error(`Memory file worker exited unexpectedly (${code})`);
        materializeErrorStack(run.failure);
      }
      run.exited.resolve();
      if (!this.retiring && run.failure) {
        this.recover(run.failure);
      }
    });
    for (const [id, { watcher, closing }] of this.subscriptions) {
      if (!closing) {
        run.worker.postMessage(watcher.openCommand(id), []);
      }
    }
  }

  private recover(error: Error): void {
    if (!this.hasOpenSubscriptions()) {
      return;
    }
    const now = Date.now();
    this.failures = this.failures.filter((time) => now - time < FAILURE_WINDOW_MS);
    this.failures.push(now);
    const delay = RESTART_DELAYS_MS[this.failures.length - 1];
    const message =
      delay === undefined
        ? `Memory file worker unavailable after repeated failures; restart the Gateway to retry: ${error.message}`
        : `Memory file worker unavailable; restarting in ${delay} ms: ${error.message}`;
    log.warn(message);
    const failure = new Error(message);
    materializeErrorStack(failure);
    this.failure = { error: failure, exhausted: delay === undefined };
    for (const { watcher, closing } of this.subscriptions.values()) {
      if (!closing) {
        watcher.failed(failure, delay === undefined);
      }
    }
    if (delay !== undefined) {
      this.restartTimer = setTimeout(() => {
        this.restartTimer = undefined;
        this.startWorker();
      }, delay);
      this.restartTimer.unref();
    }
  }

  add(watcher: LocalMemoryFileWatcher): number {
    const id = ++this.nextId;
    this.subscriptions.set(id, { watcher, closing: false });
    if (this.failure) {
      watcher.failed(this.failure.error, this.failure.exhausted);
    } else if (this.run?.inThread && watcher.watchesExtraPaths) {
      if (!this.run.replaced) {
        this.run.replaced = true;
        this.run.worker.postMessage({ type: "shutdown" } satisfies LocalWatchCommand, []);
      }
    } else if (this.run && !this.run.replaced) {
      this.run.worker.postMessage(watcher.openCommand(id), []);
    } else if (!this.run && !this.restartTimer) {
      this.startWorker();
    }
    return id;
  }

  async remove(id: number, retired: Promise<void>): Promise<void> {
    this.subscriptions.get(id)!.closing = true;
    const run = this.run;
    try {
      if (run) {
        if (!run.failure) {
          run.worker.postMessage({ type: "close", id } satisfies LocalWatchCommand, []);
        }
        await Promise.race([retired, run.exited.promise]);
        if (run.failure) {
          await run.exited.promise;
          throw run.failure;
        }
      }
    } finally {
      this.subscriptions.delete(id);
      if (!this.subscriptions.size) {
        clearTimeout(this.restartTimer);
        this.restartTimer = undefined;
        this.retirement = (async () => {
          const active = this.run;
          try {
            if (active) {
              active.worker.postMessage({ type: "shutdown" } satisfies LocalWatchCommand, []);
              await active.exited.promise;
              if (active.failure) {
                throw active.failure;
              }
            }
          } finally {
            owner.transport = undefined;
          }
        })();
        await this.retirement;
      }
    }
  }

  async waitForExit(): Promise<void> {
    await this.retirement;
  }
}

function startInThreadWatchHost(): WatchHost {
  const { port1, port2 } = new MessageChannel();
  const closed = new Promise<void>((resolve) => {
    port1.once("close", resolve);
  });
  const host = Object.assign(new EventEmitter(), {
    postMessage: (command: LocalWatchCommand) => port1.postMessage(command),
    terminate: async () => {
      port1.close();
      return await exited;
    },
  });
  port1.on("message", (event: LocalWatchEvent) => host.emit("message", event));
  const exited = import("../remote/memory-watch.worker.js")
    .then(({ serveLocalMemoryWatches }) => serveLocalMemoryWatches(port2))
    .then(
      () => 0,
      (error: unknown) => {
        host.emit("error", error);
        return 1;
      },
    )
    .then(async (code) => {
      port1.close();
      await closed;
      host.emit("exit", code);
      return code;
    });
  return host;
}

export class LocalMemoryFileWatcher {
  private facts: MemoryWatchFacts = { health: [], capacityDegraded: false };
  private readonly ready = createDeferred<void>();
  private readonly retired = createDeferred<void>();
  private attachment?: Promise<void>;
  private starting?: Promise<void>;
  private closing?: Promise<void>;
  private syncing?: Promise<void>;
  private transport?: MemoryWatchTransport;
  private id?: number;
  private closed = false;
  private settled = false;

  constructor(private readonly options: MemoryFileWatcherOptions) {
    void this.ready.promise.catch(() => undefined);
    void this.retired.promise.catch(() => undefined);
  }

  get watchesExtraPaths(): boolean {
    return this.options.settings.extraPaths.length > 0;
  }

  get capacityDegraded(): boolean {
    return this.facts.capacityDegraded;
  }

  health(): MemoryWatchFacts["health"] {
    return this.facts.health;
  }

  start(): Promise<void> {
    if (this.starting) {
      return this.starting;
    }
    this.attachment = (async () => {
      while (owner.transport?.retiring) {
        await owner.transport.waitForExit();
      }
      if (this.closed) {
        this.ready.resolve();
        return;
      }
      const transport = (owner.transport ??= new MemoryWatchTransport());
      this.transport = transport;
      this.id = transport.add(this);
    })();
    this.starting = this.attachment.then(() => this.ready.promise);
    return this.starting;
  }

  openCommand(id: number): Extract<LocalWatchCommand, { type: "open" }> {
    return {
      type: "open",
      id,
      workspaceDir: this.options.workspaceDir,
      request: {
        agentId: this.options.agentId,
        settings: {
          extraPaths: this.options.settings.extraPaths,
          excludePaths: this.options.settings.excludePaths,
          multimodal: this.options.settings.multimodal,
          sync: { watchDebounceMs: this.options.settings.sync.watchDebounceMs },
        },
      },
    };
  }

  receive(event: Exclude<LocalWatchEvent, { type: "shutdown" }>): void {
    if (event.type === "closed") {
      if (event.error) {
        const error = new Error(event.error);
        materializeErrorStack(error);
        this.ready.reject(error);
        this.retired.reject(error);
      } else {
        this.ready.resolve();
        this.retired.resolve();
      }
      return;
    }
    if (event.type === "started") {
      this.ready.resolve();
    }
    if (event.type === "started" || event.type === "state") {
      this.facts = event.facts;
    }
    if (this.closed) {
      return;
    }
    try {
      this.options.runInBackgroundContext(() => {
        switch (event.type) {
          case "started":
          case "state":
            this.options.onState?.(event.facts);
            break;
          case "dirty":
            this.settled = false;
            this.options.onDirty?.();
            break;
          case "change":
            this.settled = true;
            this.drainChanges();
            break;
          case "unavailable":
            this.options.onUnavailable();
            break;
        }
      });
    } catch (error) {
      log.warn(`memory watch callback failed: ${String(error)}`);
    }
  }

  private drainChanges(): void {
    if (this.syncing || !this.settled || this.closed) {
      return;
    }
    this.settled = false;
    this.syncing = Promise.resolve()
      .then(() => this.options.runInBackgroundContext(() => this.options.onChange()))
      .catch((error: unknown) => {
        log.warn(`memory sync failed (watch): ${String(error)}`);
      })
      .finally(() => {
        this.syncing = undefined;
        this.drainChanges();
      });
  }

  failed(error: Error, exhausted: boolean): void {
    const health = this.facts.health.length
      ? this.facts.health
      : [
          {
            state: "unavailable" as const,
            mode: "events" as const,
            directories: 0,
            failure: undefined,
            pollingFallback: false,
            pollIntervalMs: 0,
          },
        ];
    this.receive({
      id: this.id!,
      type: "state",
      facts: {
        capacityDegraded: true,
        health: health.map((entry) => ({
          state: "unavailable",
          mode: entry.mode,
          directories: 0,
          pollingFallback: entry.pollingFallback,
          pollIntervalMs: entry.pollIntervalMs,
          failure: { operation: "watch", code: "worker-unavailable", error: error.message },
        })),
      },
    });
    if (exhausted) {
      this.ready.reject(error);
    }
    this.receive({ id: this.id!, type: "dirty" });
    this.receive({ id: this.id!, type: "unavailable" });
  }

  close(): Promise<void> {
    if (this.closing) {
      return this.closing;
    }
    this.closed = true;
    this.closing = (async () => {
      try {
        await this.attachment;
        if (this.transport && this.id !== undefined) {
          await this.transport.remove(this.id, this.retired.promise);
        }
      } finally {
        this.ready.resolve();
        await this.syncing;
      }
    })();
    return this.closing;
  }
}
