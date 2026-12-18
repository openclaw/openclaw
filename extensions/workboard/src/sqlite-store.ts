import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
import {
  getDatabaseEngineInput,
  openEngineWorkerStore,
  runEngineStoreOperation,
} from "openclaw/plugin-sdk/database-engine-runtime";
import { readSqliteDatabaseWriteTokenForPath } from "openclaw/plugin-sdk/sqlite-runtime";
import { resolveStateDir } from "openclaw/plugin-sdk/state-paths";
import type { WorkboardPersistence, WorkboardWriteAuthority } from "./persistence-types.js";
import {
  WORKBOARD_SQLITE_WRITE_OPERATIONS,
  type WorkboardSqliteOperations,
  type WorkboardSqliteWorkerOperations,
} from "./sqlite-store-contract.js";
import { unwrapWorkboardSqliteResult } from "./sqlite-store-errors.js";

type WorkboardSqliteStores = WorkboardPersistence & {
  ready: Promise<void>;
  readWriteToken(this: void): string | undefined;
  close(this: void): Promise<void>;
  runWithWriteAuthority: WorkboardWriteAuthority;
};

export function createWorkboardSqliteStores(options: {
  dbPath?: string;
  workerModuleUrl: URL;
  lazy?: boolean;
}): WorkboardSqliteStores {
  const databasePath = path.resolve(
    options.dbPath ?? path.join(resolveStateDir(), "plugins", "workboard", "workboard.sqlite"),
  );
  const selectedDatabase = getDatabaseEngineInput("workboard");
  const openWorker = () =>
    openEngineWorkerStore<WorkboardSqliteWorkerOperations>(
      {
        moduleUrl: options.workerModuleUrl,
        databasePath,
        input: selectedDatabase,
      },
      selectedDatabase,
    );
  let worker = options.lazy ? undefined : openWorker();
  let sealed = false;
  let closing: Promise<void> | undefined;
  const operations = new Set<Promise<unknown>>();
  const writeAuthority = new AsyncLocalStorage<{ active: boolean; assertCurrent?: () => void }>();
  const ready = worker ? worker.then(() => undefined) : Promise.resolve();
  void ready.catch(() => {});
  async function execute<K extends keyof WorkboardSqliteOperations>(
    type: K,
    input: WorkboardSqliteOperations[K]["input"],
  ): Promise<WorkboardSqliteOperations[K]["output"]> {
    const writes = WORKBOARD_SQLITE_WRITE_OPERATIONS.has(type);
    const authority = writes ? writeAuthority.getStore() : undefined;
    const store = await (worker ??= openWorker());
    const result = unwrapWorkboardSqliteResult(
      await runEngineStoreOperation(
        store,
        selectedDatabase,
        writes,
        (scope) => scope.execute({ type, input }),
        authority
          ? () => {
              if (!authority.active) {
                throw new Error("Workboard mutation authority has settled.");
              }
              authority.assertCurrent?.();
            }
          : undefined,
        databasePath,
      ),
    );
    if (authority && result !== false && result !== "conflict" && result !== "owner_busy") {
      authority.assertCurrent = undefined;
    }
    return result;
  }
  async function run<T>(operation: () => Promise<T>): Promise<T> {
    if (sealed) {
      throw new Error("Workboard SQLite connection is closed.");
    }
    const pending = operation();
    operations.add(pending);
    try {
      return await pending;
    } finally {
      operations.delete(pending);
    }
  }
  function bindOperation<K extends keyof WorkboardSqliteOperations>(type: K) {
    return (...args: WorkboardSqliteOperations[K]["input"]["args"]) =>
      run(() => execute(type, { args }));
  }
  return {
    async runWithWriteAuthority(assertCurrent, operation) {
      const authority: { active: boolean; assertCurrent?: () => void } = {
        active: true,
        assertCurrent,
      };
      try {
        return await writeAuthority.run(authority, operation);
      } finally {
        authority.active = false;
      }
    },
    ready,
    readWriteToken: () => readSqliteDatabaseWriteTokenForPath(databasePath),
    cards: {
      register: bindOperation("cards.register"),
      registerIfAbsent: bindOperation("cards.registerIfAbsent"),
      registerIfUpdatedAt: bindOperation("cards.registerIfUpdatedAt"),
      claimIfOwnerAvailable: bindOperation("cards.claimIfOwnerAvailable"),
      deleteIfUpdatedAt: bindOperation("cards.deleteIfUpdatedAt"),
      lookup: bindOperation("cards.lookup"),
      delete: bindOperation("cards.delete"),
      entries: bindOperation("cards.entries"),
      findCardIdsByPrefix: bindOperation("cards.findCardIdsByPrefix"),
      listCardStatuses: bindOperation("cards.listCardStatuses"),
      listBoardAggregates: bindOperation("cards.listBoardAggregates"),
      listStatsAggregates: bindOperation("cards.listStatsAggregates"),
      hasCards: bindOperation("cards.hasCards"),
    },
    boards: {
      register: bindOperation("boards.register"),
      lookup: bindOperation("boards.lookup"),
      delete: bindOperation("boards.delete"),
      entries: bindOperation("boards.entries"),
    },
    sessionsBoard: {
      get: bindOperation("sessionsBoard.get"),
      update: bindOperation("sessionsBoard.update"),
      listPlacements: bindOperation("sessionsBoard.listPlacements"),
      repairPlacements: bindOperation("sessionsBoard.repairPlacements"),
      writePlacement: bindOperation("sessionsBoard.writePlacement"),
    },
    subscriptions: {
      register: bindOperation("subscriptions.register"),
      lookup: bindOperation("subscriptions.lookup"),
      delete: bindOperation("subscriptions.delete"),
      entries: bindOperation("subscriptions.entries"),
    },
    attachments: {
      register: bindOperation("attachments.register"),
      lookup: bindOperation("attachments.lookup"),
      delete: bindOperation("attachments.delete"),
      entries: bindOperation("attachments.entries"),
    },
    close() {
      sealed = true;
      closing ??= Promise.resolve()
        .then(async () => {
          while (operations.size) {
            await Promise.allSettled(operations);
          }
          const store = await worker?.catch(() => undefined);
          await store?.close();
        })
        .catch((error: unknown) => {
          closing = undefined;
          throw error;
        });
      return closing;
    },
  };
}
