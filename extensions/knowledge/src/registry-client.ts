import type { Worker } from "node:worker_threads";
import {
  createCpuTrackedWorker,
  createPluginRuntimeProcessEntrypoint,
  resolveRuntimeWorkerUrl,
} from "openclaw/plugin-sdk/process-runtime";
import { getResourceProfile } from "openclaw/plugin-sdk/resource-profile";
import { pluginFilesLocation } from "./plugin-files.js";
import type { RegistryOperations, RegistryRequest, RegistryResponse } from "./registry-host.js";
import { KnowledgeRestartError } from "./restart-error.js";
import { sdkUrls } from "./storage-client.js";
import type { RegistrySnapshot } from "./store-registry.js";

const stopped = () =>
  new KnowledgeRestartError(
    "registry-stopped",
    "Knowledge store registry stopped; retry the original request.",
  );
type Pending = {
  resolve(value: unknown): void;
  reject(error: unknown): void;
  authority?: { signal: Int32Array<SharedArrayBuffer>; assertCurrent(): void };
};
const registryEntrypoint = createPluginRuntimeProcessEntrypoint(
  "knowledgeRegistry",
  import.meta.url,
);
export class RegistryUnavailable extends Error {}

export class RegistryClient {
  private worker?: Worker;
  private idleTimer?: NodeJS.Timeout;
  private closing?: Promise<void>;
  private readonly pending = new Map<number, Pending>();
  private nextId = 0;
  private disposed = false;
  current?: RegistrySnapshot;
  failure?: RegistryUnavailable;
  constructor(private readonly stateRoot: () => string) {}

  async call<Op extends keyof RegistryOperations>(
    op: Op,
    ...args: Parameters<RegistryOperations[Op]>
  ): Promise<ReturnType<RegistryOperations[Op]>> {
    return this.dispatch(op, args);
  }
  /** Permission mutations ask their original host owner immediately before
   * the worker's synchronous effect, not only before dispatch. */
  async callGuarded<Op extends keyof RegistryOperations>(
    assertCurrent: () => void,
    op: Op,
    ...args: Parameters<RegistryOperations[Op]>
  ): Promise<ReturnType<RegistryOperations[Op]>> {
    assertCurrent();
    try {
      return await this.dispatch(op, args, {
        signal: new Int32Array(new SharedArrayBuffer(8)),
        assertCurrent,
      });
    } catch (error) {
      // A permission write may have committed before its reply was lost.
      // Reconcile durable facts before any old authority can be used again.
      this.current = undefined;
      throw error;
    }
  }
  private async dispatch<Op extends keyof RegistryOperations>(
    op: Op,
    args: Parameters<RegistryOperations[Op]>,
    authority?: Pending["authority"],
  ): Promise<ReturnType<RegistryOperations[Op]>> {
    clearTimeout(this.idleTimer);
    if (this.closing) {
      await this.closing;
    }
    const worker = this.start(),
      id = ++this.nextId;
    const value = await new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject, authority });
      worker.ref();
      worker.postMessage(
        { id, op, args, authority: authority?.signal.buffer } satisfies RegistryRequest,
        [],
      );
    });
    if (value && typeof value === "object" && "bindings" in value && "stores" in value) {
      // SAFETY: only snapshot-returning registry operations answer with both bindings and stores.
      this.current = value as RegistrySnapshot;
    }
    // SAFETY: the registry worker answers each operation with that operation's return value.
    return value as ReturnType<RegistryOperations[Op]>;
  }
  async load(): Promise<RegistrySnapshot> {
    try {
      this.failure = undefined;
      return await this.call("snapshot");
    } catch (e) {
      if (e instanceof RegistryUnavailable) {
        this.failure = e;
      }
      throw e;
    }
  }
  close(): Promise<void> {
    clearTimeout(this.idleTimer);
    const worker = this.worker;
    this.worker = undefined;
    this.fail(stopped());
    if (worker) {
      this.closing = worker.terminate().then(() => {
        this.closing = undefined;
      });
    }
    return this.closing ?? Promise.resolve();
  }
  dispose() {
    this.disposed = true;
    return this.close();
  }
  private start(): Worker {
    if (this.worker) {
      return this.worker;
    }
    if (this.disposed) {
      throw stopped();
    }
    const worker = createCpuTrackedWorker(resolveRuntimeWorkerUrl(registryEntrypoint), {
      workerData: { sdk: sdkUrls(), files: pluginFilesLocation(), stateRoot: this.stateRoot() },
    });
    worker.unref();
    worker.on("message", (message: RegistryResponse) => {
      const call = this.pending.get(message.id);
      if (!call) {
        return;
      }
      if (message.type === "assert") {
        const authority = call.authority;
        if (!authority) {
          return;
        }
        let allowed = false;
        try {
          authority.assertCurrent();
          allowed = true;
        } catch {
          /* Denied by the original owner. */
        }
        Atomics.store(authority.signal, 1, allowed ? 1 : 2);
        Atomics.store(authority.signal, 0, 1);
        Atomics.notify(authority.signal, 0);
        return;
      }
      this.pending.delete(message.id);
      if (!this.pending.size) {
        worker.unref();
        if (getResourceProfile() === "lean") {
          this.idleTimer = setTimeout(() => {
            if (this.worker === worker && !this.pending.size) {
              void this.close().catch(() => {});
            }
          }, 60_000).unref();
        }
      }
      if (message.ok) {
        call.resolve(message.value);
      } else {
        call.reject(
          message.recovery ? new RegistryUnavailable(message.message) : new Error(message.message),
        );
      }
    });
    worker.on("error", (error) => {
      if (this.worker === worker) {
        this.worker = undefined;
        this.current = undefined;
        this.fail(error);
      }
    });
    worker.on("exit", () => {
      if (this.worker === worker) {
        this.worker = undefined;
        this.current = undefined;
        this.fail(new Error("Knowledge store registry worker exited; retry the original request."));
      }
    });
    this.worker = worker;
    return worker;
  }
  private fail(error: unknown) {
    const calls = [...this.pending.values()];
    this.pending.clear();
    for (const call of calls) {
      call.reject(error);
    }
  }
}
