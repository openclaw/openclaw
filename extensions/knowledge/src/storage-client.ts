import { AsyncLocalStorage } from "node:async_hooks";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import type { Worker } from "node:worker_threads";
import {
  createCpuTrackedWorker,
  createPluginRuntimeProcessEntrypoint,
  resolveRuntimeWorkerUrl,
} from "openclaw/plugin-sdk/process-runtime";
import type { VaultAccess } from "./access.js";
import type { LiveState } from "./live-state.js";
import { pluginFilesLocation } from "./plugin-files.js";
import type { StoreConfig } from "./real-vault.js";
import { KnowledgeRestartError } from "./restart-error.js";
import type { StorageOperations } from "./storage-host.js";
import { AUTHORITY_REVOKED, type HostMessage, type WorkerMessage } from "./storage-protocol.js";

type Output<Op extends keyof StorageOperations> = Awaited<ReturnType<StorageOperations[Op]>>;
type Input<Op extends keyof StorageOperations> = Parameters<StorageOperations[Op]>[2];
const storageEntrypoint = createPluginRuntimeProcessEntrypoint("knowledgeStorage", import.meta.url);
type Call = {
  access: VaultAccess;
  /** Runs in the calling operation's async context. Worker replies arrive in the
   * context of whichever call started the worker, which may be long retired. */
  inCallerContext: <R>(run: () => R) => R;
  resolve(value: unknown): void;
  reject(error: unknown): void;
  revoked?: unknown;
};

// SDK modules reachable from storage and registry code in the workers.
const SDK_MODULES = [
  "openclaw/plugin-sdk/feature-contract",
  "openclaw/plugin-sdk/file-access-runtime",
  "openclaw/plugin-sdk/routing",
  "openclaw/plugin-sdk/sqlite-worker-runtime",
  "openclaw/plugin-sdk/text-utility-runtime",
];
// Resolve through whatever resolver the host installed for this plugin module.
export function sdkUrls(): Record<string, string> {
  const urls: Record<string, string> = {},
    require = createRequire(import.meta.url);
  for (const specifier of SDK_MODULES) {
    try {
      urls[specifier] = import.meta.resolve(specifier);
      continue;
    } catch {
      /* Fall back to CommonJS resolution. */
    }
    try {
      urls[specifier] = pathToFileURL(require.resolve(specifier)).href;
    } catch {
      /* The worker uses normal resolution. */
    }
  }
  return urls;
}

export type StorageWorkerInit = { config: StoreConfig; signal: SharedArrayBuffer; watch: boolean };

/** Unbound workers only import code. The first accepted store call supplies its configuration. */
export function createStorageWorker(init?: StorageWorkerInit): Worker {
  const worker = createCpuTrackedWorker(resolveRuntimeWorkerUrl(storageEntrypoint), {
    workerData: { sdk: sdkUrls(), files: pluginFilesLocation(), ...init },
  });
  worker.unref();
  return worker;
}

/** Main-thread handle to one store's storage worker. Authorization stays here: the
 * worker receives only the resolved scope and asks this thread to re-check the
 * caller's live authority whenever storage calls `access.assertCurrent`. */
export class StorageClient {
  private worker?: Worker;
  private readonly signal = new Int32Array(new SharedArrayBuffer(8));
  private readonly calls = new Map<number, Call>();
  private nextId = 0;
  liveState: LiveState["state"] = "stopped";
  constructor(
    readonly config: StoreConfig,
    private readonly changed?: () => void,
    private readonly takePrepared?: () => Worker | undefined,
  ) {}
  invalidate() {
    this.worker?.postMessage({ type: "invalidate" } satisfies HostMessage);
  }
  call<Op extends keyof StorageOperations>(
    op: Op,
    access: VaultAccess,
    ...input: Input<Op> extends undefined ? [] : [Input<Op>]
  ): Promise<Output<Op>> {
    access.assertCurrent();
    const worker = this.start(),
      id = ++this.nextId;
    return new Promise<Output<Op>>((resolve, reject) => {
      this.calls.set(id, {
        access,
        inCallerContext: AsyncLocalStorage.snapshot(),
        // SAFETY: each call resolves with the output type of the operation it sent.
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      // Keep the process alive only while work is outstanding.
      worker.ref();
      worker.postMessage(
        {
          type: "call",
          id,
          op,
          input: input[0],
          scope: access.scope,
          agentId: access.agentId,
          activity: access.activity,
        } satisfies HostMessage<keyof StorageOperations>,
        [],
      );
    });
  }
  /** Stop the worker and resolve once it has exited. Outstanding calls fail;
   * the next call starts a new worker. */
  async close() {
    const worker = this.worker;
    this.worker = undefined;
    this.liveState = "stopped";
    this.fail(
      new KnowledgeRestartError(
        "storage-stopped",
        "Knowledge storage stopped; retry the original request.",
      ),
    );
    await worker?.terminate();
  }
  private start(): Worker {
    if (this.worker) {
      return this.worker;
    }
    const init = { config: this.config, signal: this.signal.buffer, watch: Boolean(this.changed) };
    const prepared = this.takePrepared?.();
    const worker = prepared ?? createStorageWorker(init);
    worker.on("message", (message: WorkerMessage) => this.receive(message, worker));
    worker.on("error", (error) => {
      if (this.worker === worker) {
        this.worker = undefined;
        this.fail(error);
      }
    });
    worker.on("exit", () => {
      if (this.worker === worker) {
        this.worker = undefined;
        this.fail(new Error("Knowledge storage worker exited; retry the original request."));
      }
    });
    this.worker = worker;
    if (prepared) {
      worker.postMessage(init, []);
    }
    return worker;
  }
  private receive(message: WorkerMessage, worker: Worker) {
    if (message.type === "changed") {
      if (this.worker === worker) {
        this.changed?.();
      }
      return;
    }
    const call = this.calls.get(message.id);
    if (message.type === "assert") {
      // Answer through shared memory: the worker is blocked waiting for it.
      let current = false;
      try {
        if (call) {
          call.access.onWorkerCheck?.();
          call.inCallerContext(() => call.access.assertCurrent());
        }
        current = Boolean(call);
      } catch (error) {
        if (call) {
          call.revoked = error;
        }
      }
      Atomics.store(this.signal, 1, current ? 1 : 2);
      Atomics.store(this.signal, 0, 1);
      Atomics.notify(this.signal, 0);
      return;
    }
    if (!call) {
      return;
    }
    this.calls.delete(message.id);
    if (!this.calls.size) {
      worker.unref();
    }
    if (message.ok) {
      this.liveState = message.live;
      call.resolve(message.value);
      return;
    }
    call.reject(
      call.revoked && message.message === AUTHORITY_REVOKED
        ? call.revoked
        : new Error(message.message),
    );
  }
  private fail(error: unknown) {
    const calls = [...this.calls.values()];
    this.calls.clear();
    for (const call of calls) {
      call.reject(error);
    }
  }
}
