import path from "node:path";
import {
  createPluginRuntimeProcessEntrypoint,
  resolveRuntimeWorkerUrl,
} from "openclaw/plugin-sdk/process-runtime";
import { getResourceProfile } from "openclaw/plugin-sdk/resource-profile";
import {
  hasSqliteWorkerOutcomeUnknown,
  openSqliteWorkerStore,
  runSqliteWorkerStoreWrite,
  SqliteWorkerError,
  type SqliteWorkerStore,
} from "openclaw/plugin-sdk/sqlite-runtime";
import { pluginFilesLocation } from "./plugin-files.js";
import type { RegistryMethods, RegistryOperations } from "./registry-host.js";
import { KnowledgeRestartError } from "./restart-error.js";
import type { RegistrySnapshot } from "./store-registry.js";

const stopped = () =>
  new KnowledgeRestartError(
    "registry-stopped",
    "Knowledge store registry stopped; retry the original request.",
  );
const registryEntrypoint = createPluginRuntimeProcessEntrypoint(
  "knowledgeRegistry",
  import.meta.url,
);
export class RegistryUnavailable extends Error {}

export class RegistryClient {
  private worker?: Promise<SqliteWorkerStore<RegistryOperations>>;
  private closing?: Promise<void>;
  private idleTimer?: NodeJS.Timeout;
  private pending = 0;
  private disposed = false;
  current?: RegistrySnapshot;
  failure?: RegistryUnavailable;
  constructor(
    private readonly stateRoot: () => string,
    private readonly publish?: (
      before: RegistrySnapshot | undefined,
      after: RegistrySnapshot,
    ) => void,
  ) {}

  private install<T>(result: { value: T; snapshot?: RegistrySnapshot }): T {
    if (result.snapshot) {
      const before = this.current;
      this.current = result.snapshot;
      this.publish?.(before, result.snapshot);
    }
    return result.value;
  }
  private async run<T>(
    operation: (store: SqliteWorkerStore<RegistryOperations>) => Promise<T>,
  ): Promise<T> {
    clearTimeout(this.idleTimer);
    this.pending += 1;
    try {
      return await operation(await this.start());
    } catch (error) {
      if (
        hasSqliteWorkerOutcomeUnknown(error) ||
        (error instanceof SqliteWorkerError &&
          (error.code === "closed" || error.code === "unavailable"))
      ) {
        try {
          await this.close();
        } catch (cleanup) {
          throw new AggregateError([error, cleanup], "Knowledge registry cleanup failed", {
            cause: cleanup,
          });
        }
      }
      throw error;
    } finally {
      this.pending -= 1;
      if (!this.pending && this.worker && !this.disposed && getResourceProfile() === "lean") {
        const worker = this.worker;
        this.idleTimer = setTimeout(() => {
          if (!this.pending && this.worker === worker) {
            void this.close().catch((error: unknown) => {
              this.failure = new RegistryUnavailable(
                error instanceof Error ? error.message : String(error),
                { cause: error },
              );
            });
          }
        }, 60_000).unref();
      }
    }
  }
  async call<Op extends Exclude<keyof RegistryOperations, "grant">>(
    op: Op,
    ...args: RegistryOperations[Op]["input"]
  ): Promise<ReturnType<RegistryMethods[Op]>> {
    return this.run(async (worker) =>
      this.install(await worker.execute({ type: op, input: args })),
    );
  }
  async grant(
    args: RegistryOperations["grant"]["input"],
    assertCurrent: () => void,
  ): Promise<RegistrySnapshot> {
    try {
      return await this.run((worker) =>
        runSqliteWorkerStoreWrite(
          worker,
          async (scope) => this.install(await scope.execute({ type: "grant", input: args })),
          assertCurrent,
          [path.join(this.stateRoot(), "registry.sqlite")],
        ),
      );
    } catch (error) {
      if (hasSqliteWorkerOutcomeUnknown(error)) {
        try {
          await this.load();
        } catch (reconciliation) {
          throw new AggregateError(
            [error, reconciliation],
            "Knowledge registry write outcome is unknown",
            { cause: reconciliation },
          );
        }
      }
      throw error;
    }
  }
  async load(): Promise<RegistrySnapshot> {
    try {
      this.failure = undefined;
      return await this.call("snapshot");
    } catch (error) {
      this.failure = new RegistryUnavailable(
        error instanceof Error ? error.message : String(error),
        { cause: error },
      );
      throw this.failure;
    }
  }
  close(): Promise<void> {
    clearTimeout(this.idleTimer);
    if (this.closing) {
      return this.closing;
    }
    const worker = this.worker;
    this.worker = undefined;
    if (!worker) {
      return Promise.resolve();
    }
    this.closing = worker
      .then((store) => store.close())
      .finally(() => {
        this.closing = undefined;
      });
    return this.closing;
  }
  dispose() {
    this.disposed = true;
    return this.close();
  }
  private async start(): Promise<SqliteWorkerStore<RegistryOperations>> {
    if (this.closing) {
      await this.closing;
    }
    if (this.disposed) {
      throw stopped();
    }
    if (!this.worker) {
      const stateRoot = this.stateRoot();
      const opened = openSqliteWorkerStore<RegistryOperations>({
        moduleUrl: resolveRuntimeWorkerUrl(registryEntrypoint),
        databasePath: path.join(stateRoot, "registry.sqlite"),
        input: { files: pluginFilesLocation(), stateRoot },
      });
      this.worker = opened;
      void opened.catch(() => {
        if (this.worker === opened) {
          this.worker = undefined;
        }
      });
    }
    return this.worker;
  }
}
