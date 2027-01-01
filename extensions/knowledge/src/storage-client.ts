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
import { serveGit } from "./git-broker.js";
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
  inCallerContext: <R>(run: () => R) => R;
  resolve(value: unknown): void;
  reject(error: unknown): void;
  revoked?: unknown;
};

const SDK_MODULES = [
  "openclaw/plugin-sdk/feature-contract",
  "openclaw/plugin-sdk/file-access-runtime",
  "openclaw/plugin-sdk/routing",
  "openclaw/plugin-sdk/sqlite-worker-runtime",
  "openclaw/plugin-sdk/text-utility-runtime",
  "openclaw/plugin-sdk/time-runtime",
];
export function sdkUrls(): Record<string, string> {
  const urls: Record<string, string> = {},
    require = createRequire(import.meta.url);
  for (const specifier of SDK_MODULES) {
    try {
      urls[specifier] = import.meta.resolve(specifier);
      continue;
    } catch {}
    try {
      urls[specifier] = pathToFileURL(require.resolve(specifier)).href;
    } catch {}
  }
  return urls;
}

export type StorageWorkerInit = { config: StoreConfig; signal: SharedArrayBuffer; watch: boolean };

export function createStorageWorker(init?: StorageWorkerInit): Worker {
  const worker = createCpuTrackedWorker(resolveRuntimeWorkerUrl(storageEntrypoint), {
    workerData: { sdk: sdkUrls(), files: pluginFilesLocation(), ...init },
  });
  worker.unref();
  return worker;
}

export class StorageClient {
  private worker?: Worker;
  private readonly signal = new Int32Array(new SharedArrayBuffer(8));
  private readonly calls = new Map<number, Call>();
  private nextId = 0;
  private stopGit?: () => Promise<void>;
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
    const stopGit = this.stopGit;
    this.stopGit = undefined;
    await Promise.all([worker?.terminate(), stopGit?.()]);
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
    if (message.type === "git") {
      if (this.worker === worker) {
        this.stopGit = serveGit(message, this.stopGit?.());
      }
      return;
    }
    const call = this.calls.get(message.id);
    if (message.type === "assert") {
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
