import { isMainThread } from "node:worker_threads";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { createLazyRuntimeModule } from "../shared/lazy-runtime.js";
import { hydrateOpenClawStateWorkerError } from "../state/openclaw-state-worker-error.js";
import { getDatabaseEngineSelection } from "./database-engine/context.js";
import type { DatabaseEngineId } from "./database-engine/types.js";
import { SqliteWorkerBroker } from "./sqlite-worker-broker.js";
import type {
  SqliteWorkerInputPreparation,
  SqliteWorkerInputRetention,
  SqliteWorkerOpenCustody,
  SqliteWorkerStoreOptions,
} from "./sqlite-worker-broker.types.js";
import {
  SqliteWorkerError,
  type SqliteWorkerOperations,
  type SqliteWorkerStore,
} from "./sqlite-worker-contract.js";
import {
  createSqliteWorkerOperationAdmission,
  type SqliteWorkerAdmissionFactory,
  type SqliteWorkerAdmissionRequest,
} from "./sqlite-worker-operation-admission.js";
import type { SqliteWorkerStateContext } from "./sqlite-worker-state-context.js";

function withCallerErrors<T>(result: Promise<T>): Promise<T> {
  return result.catch((error: unknown) => {
    if (error instanceof Error) {
      throw hydrateOpenClawStateWorkerError(error);
    }
    throw error;
  });
}

function bindCallerExecute<Operations extends SqliteWorkerOperations>(
  scope: Pick<SqliteWorkerStore<Operations>, "execute">,
): Pick<SqliteWorkerStore<Operations>, "execute"> {
  return {
    execute: (command, options) => {
      const result = withCallerErrors(scope.execute(command, options));
      void result.catch(() => undefined);
      return result;
    },
  };
}

export {
  SqliteWorkerError,
  type SqliteWorkerBackend,
  type SqliteWorkerCommand,
  type SqliteWorkerOperations,
  type SqliteWorkerStore,
} from "./sqlite-worker-contract.js";

export function runSqliteWorkerStoreOperation<Operations extends SqliteWorkerOperations, T>(
  store: SqliteWorkerStore<Operations>,
  operation: (scope: Pick<SqliteWorkerStore<Operations>, "execute">) => T | Promise<T>,
  stateContext?: SqliteWorkerStateContext,
  assertCurrent?: (commandType: PropertyKey) => void,
  createAdmission?: SqliteWorkerAdmissionFactory,
): Promise<T> {
  return withCallerErrors(
    resolveSqliteWorkerBroker().runOperation(
      store,
      (scope) => operation(bindCallerExecute(scope)),
      stateContext,
      assertCurrent,
      createAdmission,
    ),
  );
}

const loadStateDatabaseCache = createLazyRuntimeModule(
  () => import("../state/openclaw-state-db-cache.js"),
);

export function prepareSqliteWorkerBrokerClose(): Promise<unknown> {
  return loadStateDatabaseCache();
}

function resolveSqliteWorkerBroker() {
  return resolveGlobalSingleton(
    Symbol.for("openclaw.sqliteWorkerBroker"),
    () => new SqliteWorkerBroker(),
    (broker) =>
      withCallerErrors(
        broker.close(async () => {
          const { closeOpenClawStateDatabaseAsync } = await loadStateDatabaseCache();
          await closeOpenClawStateDatabaseAsync();
        }),
      ),
    "shared-state",
  );
}

export type { SqliteWorkerInputPreparation } from "./sqlite-worker-broker.types.js";

export function reserveSqliteWorkerInputPreparation(
  bytes: number,
  retention: SqliteWorkerInputRetention = "stream",
): SqliteWorkerInputPreparation {
  return resolveSqliteWorkerBroker().reserveInputPreparation(bytes, retention);
}

export function runSqliteWorkerStoreWrite<Operations extends SqliteWorkerOperations, T>(
  store: SqliteWorkerStore<Operations>,
  operation: (scope: Pick<SqliteWorkerStore<Operations>, "execute">) => Promise<T>,
  assertCurrent: () => void,
  nativeLocations: readonly string[],
): Promise<T> {
  return runSqliteWorkerStoreOperation(
    store,
    operation,
    undefined,
    assertCurrent,
    createSqliteWorkerWriteAdmission(assertCurrent, nativeLocations),
  );
}

export function createSqliteWorkerWriteAdmission(
  assertCurrent: (request: SqliteWorkerAdmissionRequest) => void,
  nativeLocations: readonly string[],
  attachment?: unknown,
  prepare?: (request: SqliteWorkerAdmissionRequest) => Promise<void>,
): SqliteWorkerAdmissionFactory {
  return () => {
    let phase: "waiting" | "transaction" | "commit" = "waiting";
    return {
      nativeLocations,
      admission: createSqliteWorkerOperationAdmission(
        (request, grant) => {
          if (
            !(
              ((phase === "waiting" || phase === "transaction") &&
                request.stage === "transaction") ||
              (phase === "transaction" && request.stage === "commit")
            )
          ) {
            throw new Error("SQLite worker write authority requested out of order");
          }
          assertCurrent(request);
          if (!grant()) {
            throw new Error("SQLite worker write authority expired");
          }
          phase = request.stage === "transaction" ? "transaction" : "commit";
        },
        attachment,
        prepare,
      ),
    };
  };
}

export function isSqliteWorkerStoreAvailable(store: object): boolean {
  return resolveSqliteWorkerBroker().isAvailable(store);
}

export function getSqliteWorkerActorIdentity(
  store: object,
): ReturnType<SqliteWorkerBroker["getActorIdentity"]> {
  return resolveSqliteWorkerBroker().getActorIdentity(store);
}

export function retireSqliteWorkerActor(identity: object): Promise<void> {
  return withCallerErrors(resolveSqliteWorkerBroker().retireActor(identity));
}

export function hasUnclaimedSharedStateSqliteCleanup(databasePath: string): boolean {
  return resolveSqliteWorkerBroker().hasUnclaimedSharedStateCleanup(databasePath);
}

export function closeUnclaimedSharedStateSqliteWorkers(databasePath: string): Promise<void> {
  return withCallerErrors(resolveSqliteWorkerBroker().closeUnclaimedSharedState(databasePath));
}

export function openSqliteWorkerStore<Operations extends SqliteWorkerOperations>(
  options: SqliteWorkerStoreOptions & { existingOnly: true },
): Promise<SqliteWorkerStore<Operations> | undefined>;
export function openSqliteWorkerStore<Operations extends SqliteWorkerOperations>(
  options: SqliteWorkerStoreOptions & { existingOnly?: false },
): Promise<SqliteWorkerStore<Operations>>;
export function openSqliteWorkerStore<Operations extends SqliteWorkerOperations>(
  options: SqliteWorkerStoreOptions,
): Promise<SqliteWorkerStore<Operations> | undefined>;
export function openSqliteWorkerStore<Operations extends SqliteWorkerOperations>(
  options: SqliteWorkerStoreOptions,
): Promise<SqliteWorkerStore<Operations> | undefined> {
  return openWorkerStoreForEngine<Operations>(options, "sqlite");
}

export function openWorkerStoreForEngine<Operations extends SqliteWorkerOperations>(
  options: SqliteWorkerStoreOptions & { existingOnly?: false },
  databaseEngine: DatabaseEngineId,
): Promise<SqliteWorkerStore<Operations>>;
export function openWorkerStoreForEngine<Operations extends SqliteWorkerOperations>(
  options: SqliteWorkerStoreOptions,
  databaseEngine: DatabaseEngineId,
): Promise<SqliteWorkerStore<Operations> | undefined>;
export function openWorkerStoreForEngine<Operations extends SqliteWorkerOperations>(
  options: SqliteWorkerStoreOptions,
  databaseEngine: DatabaseEngineId,
): Promise<SqliteWorkerStore<Operations> | undefined> {
  if (!isMainThread) {
    return Promise.reject(
      new SqliteWorkerError(
        "SQLite stores in application workers require the host broker connection",
        "unavailable",
      ),
    );
  }
  return resolveSqliteWorkerBroker().open<Operations>(options, undefined, undefined, {
    databaseEngine,
  });
}

export function openAgentDatabaseSqliteWorkerStore<Operations extends SqliteWorkerOperations>(
  options: SqliteWorkerStoreOptions,
  custody: {
    startupPreparation?: boolean;
    postgresWriter?: number;
    postgresStore?: object;
    stateContext?: SqliteWorkerStateContext;
    stateDatabasePath?: string;
    onNativeLost?: SqliteWorkerOpenCustody["onNativeLost"];
    onNativeStopped?: SqliteWorkerOpenCustody["onNativeStopped"];
    signal?: AbortSignal;
    assertCurrent(): void;
    createAdmission: SqliteWorkerAdmissionFactory;
  },
): Promise<SqliteWorkerStore<Operations> | undefined> {
  if (!isMainThread) {
    return Promise.reject(
      new SqliteWorkerError("Agent admission requires its host owner", "unavailable"),
    );
  }
  custody.assertCurrent();
  return withCallerErrors(
    resolveSqliteWorkerBroker().open<Operations>(
      options,
      custody.stateContext,
      () => custody.assertCurrent(),
      {
        postgresWriter: custody.postgresWriter,
        postgresStore: custody.postgresStore,
        databaseEngine:
          (custody.stateContext?.databaseEngineSelection ?? getDatabaseEngineSelection())
            ?.effectiveEngines.agent ?? "sqlite",
        carrierClass: custody.startupPreparation ? "agent" : undefined,
        createAdmission: custody.createAdmission,
        stateDatabasePath: custody.stateDatabasePath,
        onNativeLost: custody.onNativeLost,
        onNativeStopped: custody.onNativeStopped,
        signal: custody.signal,
      },
    ),
  );
}

export function openSharedStateSqliteWorkerStore<Operations extends SqliteWorkerOperations>(
  options: Omit<SqliteWorkerStoreOptions, "input">,
  stateContext: SqliteWorkerStateContext,
  assertCurrent?: () => void,
  lifecycle?: SqliteWorkerOpenCustody,
): Promise<SqliteWorkerStore<Operations> | undefined> {
  if (!isMainThread) {
    return Promise.reject(
      new SqliteWorkerError("Shared-state admission requires the host broker", "unavailable"),
    );
  }
  return withCallerErrors(
    resolveSqliteWorkerBroker().open<Operations>(
      { ...options, input: undefined },
      stateContext,
      assertCurrent,
      {
        ...lifecycle,
        carrierClass: "shared-state",
        databaseEngine:
          (stateContext.databaseEngineSelection ?? getDatabaseEngineSelection())?.effectiveEngines
            .state ?? "sqlite",
      },
    ),
  ).then((store) => {
    if (store) {
      const execute = store.execute.bind(store);
      const close = store.close.bind(store);
      store.execute = bindCallerExecute<Operations>({ execute }).execute;
      store.close = () => withCallerErrors(close());
    }
    return store;
  });
}
