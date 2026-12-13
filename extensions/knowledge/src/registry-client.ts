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
import type { RegistryGrantResult, RegistrySnapshot } from "./store-registry.js";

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
  assertAvailable(): void {
    if (this.failure) {
      throw this.failure;
    }
  }
  private fail(error: unknown): RegistryUnavailable {
    return (this.failure = new RegistryUnavailable(
      error instanceof Error ? error.message : String(error),
      { cause: error },
    ));
  }

  private install<T>(result: { value: T; snapshot?: RegistrySnapshot }, committed = false): T {
    if (result.snapshot) {
      try {
        this.publish?.(this.current, result.snapshot);
      } catch (error) {
        const failure = this.fail(error);
        if (committed) {
          return result.value;
        }
        throw failure;
      }
      this.current = result.snapshot;
      this.failure = undefined;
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
      const outcomeUnknown = hasSqliteWorkerOutcomeUnknown(error);
      if (outcomeUnknown) {
        this.fail(error);
      }
      if (
        outcomeUnknown ||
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
              this.fail(error);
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
    beforeCommit?: () => void,
  ): Promise<RegistryGrantResult> {
    try {
      return await this.run((worker) =>
        runSqliteWorkerStoreWrite(
          worker,
          async (scope) => this.install(await scope.execute({ type: "grant", input: args }), true),
          assertCurrent,
          [path.join(this.stateRoot(), "registry.sqlite")],
          { beforeCommit },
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
      return await this.call("snapshot");
    } catch (error) {
      throw this.fail(error);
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
