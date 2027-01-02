import { deserialize, serialize } from "node:v8";
import { getPostgresPool } from "../postgres-sync/pool.js";
import type { SqliteWorkerStoreOptions } from "../sqlite-worker-broker.types.js";
import {
  SqliteWorkerError,
  type SqliteWorkerOperations,
  type SqliteWorkerStore,
} from "../sqlite-worker-contract.js";
import {
  isSqliteWorkerStoreAvailable,
  openWorkerStoreForEngine,
  runSqliteWorkerStoreOperation,
  runSqliteWorkerStoreWrite,
} from "../sqlite-worker-store.js";
import { observeDatabaseRequest } from "./observation.js";
import type { DatabaseEngineInput } from "./types.js";
import { withPostgresWriter } from "./writer-operation.js";

type EngineStoreOptions = SqliteWorkerStoreOptions & { existingOnly?: false; target?: never };

class EngineWorkerStore<
  Operations extends SqliteWorkerOperations,
> implements SqliteWorkerStore<Operations> {
  private reopening?: Promise<void>;
  private closing?: Promise<void>;
  private closed = false;

  constructor(
    private readonly options: EngineStoreOptions,
    private readonly input: DatabaseEngineInput,
    private store: SqliteWorkerStore<Operations>,
  ) {}

  async current(): Promise<SqliteWorkerStore<Operations>> {
    if (this.closed) {
      throw new SqliteWorkerError("Database engine store is closed", "closed");
    }
    if (!isSqliteWorkerStoreAvailable(this.store)) {
      this.reopening ??= (async () => {
        await this.store.close();
        this.store = await observeDatabaseRequest(this.input ? "postgres" : "sqlite", () =>
          openWorkerStoreForEngine<Operations>(this.options, this.input ? "postgres" : "sqlite"),
        );
      })().finally(() => {
        this.reopening = undefined;
      });
      await this.reopening;
      if (this.closed) {
        throw new SqliteWorkerError("Database engine store is closed", "closed");
      }
    }
    return this.store;
  }

  async execute<Key extends keyof Operations>(
    command: { type: Key; input: Operations[Key]["input"] },
    options?: { signal?: AbortSignal },
  ): Promise<Operations[Key]["output"]> {
    let store = this.store;
    let captured = command;
    if (this.closed || !isSqliteWorkerStoreAvailable(store)) {
      const payload = serialize(command);
      store = await this.current();
      captured = deserialize(payload);
    }
    return observeDatabaseRequest(this.input ? "postgres" : "sqlite", () =>
      store.execute(captured, options),
    );
  }

  close(): Promise<void> {
    this.closed = true;
    this.closing ??= (async () => {
      await this.reopening?.catch(() => undefined);
      await observeDatabaseRequest(this.input ? "postgres" : "sqlite", () => this.store.close());
    })().catch((error: unknown) => {
      this.closing = undefined;
      throw error;
    });
    return this.closing;
  }
}

export async function openEngineWorkerStore<Operations extends SqliteWorkerOperations>(
  options: EngineStoreOptions,
  input: DatabaseEngineInput,
): Promise<SqliteWorkerStore<Operations>> {
  if (input) {
    getPostgresPool();
  }
  const captured = {
    ...options,
    moduleUrl: new URL(options.moduleUrl),
    input: deserialize(serialize(options.input)),
  };
  const store = await observeDatabaseRequest(input ? "postgres" : "sqlite", () =>
    openWorkerStoreForEngine<Operations>(captured, input ? "postgres" : "sqlite"),
  );
  return new EngineWorkerStore(captured, input, store);
}

export async function runEngineStoreOperation<Operations extends SqliteWorkerOperations, T>(
  ...args:
    | [group: { intent: "write"; run: () => Promise<T> }]
    | [
        store: SqliteWorkerStore<Operations>,
        input: DatabaseEngineInput,
        writes: boolean,
        operation: (scope: Pick<SqliteWorkerStore<Operations>, "execute">) => Promise<T>,
        assertCurrent: (() => void) | undefined,
        databasePath: string,
      ]
): Promise<T> {
  if (args.length === 1) {
    return withPostgresWriter(args[0].run);
  }
  const [store, input, writes, operation, assertCurrent, databasePath] = args;
  const current: SqliteWorkerStore<Operations> =
    store instanceof EngineWorkerStore ? await store.current() : store;
  const observed = (scope: Pick<SqliteWorkerStore<Operations>, "execute">) =>
    operation({
      execute: (command, options) =>
        observeDatabaseRequest(input ? "postgres" : "sqlite", () =>
          scope.execute(command, options),
        ),
    });
  if (input && writes) {
    return withPostgresWriter(() =>
      runSqliteWorkerStoreWrite(current, observed, assertCurrent ?? (() => {}), [databasePath]),
    );
  }
  return assertCurrent
    ? runSqliteWorkerStoreOperation(current, observed, undefined, assertCurrent)
    : observed(current);
}
