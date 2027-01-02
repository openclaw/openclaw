import { AsyncLocalStorage } from "node:async_hooks";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import {
  getDatabaseEngineInput,
  openEngineWorkerStore,
  runEngineStoreOperation,
} from "openclaw/plugin-sdk/database-engine-runtime";
import { resolveRuntimeWorkerUrl } from "openclaw/plugin-sdk/process-runtime";
import {
  runSessionTranscriptSourceAdmissionOperation,
  type PreparedSessionTranscriptSourceAdmission,
} from "openclaw/plugin-sdk/session-transcript-runtime";
import { readSqliteDatabaseWriteTokenForPath } from "openclaw/plugin-sdk/sqlite-runtime";
import { resolveStateDir } from "openclaw/plugin-sdk/state-paths";
import type {
  WorkboardPersistence,
  WorkboardSourceCardInput,
  WorkboardWriteAuthority,
} from "./persistence-types.js";
import { workboardSqliteSourceEntrypoint } from "./sqlite-source-entrypoint.js";
import type {
  WorkboardSqliteOperations,
  WorkboardSqliteWorkerOperations,
  WorkboardSourceWorkerOperations,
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
  /** Schema discovery must not allocate a durable store before a tool executes. */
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
    writes = false,
  ): Promise<WorkboardSqliteOperations[K]["output"]> {
    const authority = writes ? writeAuthority.getStore() : undefined;
    const store = await (worker ??= openWorker());
    const reviewWrite = type === "resultReviews.register" || type === "resultReviews.resolve";
    if (reviewWrite && (!authority?.assertCurrent || selectedDatabase)) {
      throw new Error("Result review writes require current native authority and SQLite.");
    }
    const guardedCardWrite =
      Boolean(authority?.assertCurrent) &&
      (type === "cards.register" ||
        type === "cards.registerIfAbsent" ||
        type === "cards.registerIfUpdatedAt");
    const protectedWrite = reviewWrite || guardedCardWrite;
    const result = unwrapWorkboardSqliteResult(
      await runEngineStoreOperation(
        store,
        selectedDatabase,
        protectedWrite ? "protected" : writes,
        (scope) =>
          scope.execute({
            type,
            input: guardedCardWrite ? { ...input, requireCommitAdmission: true } : input,
          }),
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
    // A rejected comparison has accepted no mutation; a retry still needs authority.
    if (authority && result !== false && result !== "conflict" && result !== "owner_busy") {
      authority.assertCurrent = undefined;
    }
    return result;
  }
  async function registerSource(
    input: WorkboardSourceCardInput,
    source: PreparedSessionTranscriptSourceAdmission,
  ) {
    const authority = writeAuthority.getStore();
    const assertCurrent = () => {
      if (!authority?.active || !authority.assertCurrent) {
        throw new Error("Workboard source mutation authority has settled.");
      }
      authority.assertCurrent();
    };
    assertCurrent();
    if (selectedDatabase) {
      throw new Error("Workboard transcript source publication requires a SQLite destination.");
    }
    await (worker ??= openWorker());
    const canonicalPath = await realpath(databasePath);
    const identity = await stat(canonicalPath, { bigint: true });
    const result = unwrapWorkboardSqliteResult(
      await runSessionTranscriptSourceAdmissionOperation<WorkboardSourceWorkerOperations>(
        source,
        {
          moduleUrl: resolveRuntimeWorkerUrl(workboardSqliteSourceEntrypoint),
          input: {
            databasePath: canonicalPath,
            destinationIdentity: {
              dev: identity.dev.toString(),
              ino: identity.ino.toString(),
              birthtime: identity.birthtimeNs.toString(),
            },
          },
        },
        { type: "create", input },
        assertCurrent,
      ),
    );
    // The first admitted write has settled. Any dependent writes may finish using
    // the established mutation owner, including after the originating request closes.
    if (authority && result.inserted) {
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
  function bindOperation<K extends keyof WorkboardSqliteOperations>(type: K, writes = false) {
    return (...args: WorkboardSqliteOperations[K]["input"]["args"]) =>
      run(() => execute(type, { args }, writes));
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
      register: bindOperation("cards.register", true),
      registerIfAbsent: bindOperation("cards.registerIfAbsent", true),
      registerSource: (input, source) => run(() => registerSource(input, source)),
      registerIfUpdatedAt: bindOperation("cards.registerIfUpdatedAt", true),
      claimIfOwnerAvailable: bindOperation("cards.claimIfOwnerAvailable", true),
      deleteIfUpdatedAt: bindOperation("cards.deleteIfUpdatedAt", true),
      lookup: bindOperation("cards.lookup"),
      delete: bindOperation("cards.delete", true),
      entries: bindOperation("cards.entries"),
      findCardIdsByPrefix: bindOperation("cards.findCardIdsByPrefix"),
      listCardStatuses: bindOperation("cards.listCardStatuses"),
      listBoardAggregates: bindOperation("cards.listBoardAggregates"),
      listStatsAggregates: bindOperation("cards.listStatsAggregates"),
      hasCards: bindOperation("cards.hasCards"),
    },
    resultReviews: {
      get: bindOperation("resultReviews.get"),
      list: bindOperation("resultReviews.list"),
      register: bindOperation("resultReviews.register", true),
      resolve: bindOperation("resultReviews.resolve", true),
    },
    boards: {
      register: bindOperation("boards.register", true),
      lookup: bindOperation("boards.lookup"),
      delete: bindOperation("boards.delete", true),
      entries: bindOperation("boards.entries"),
    },
    sessionsBoard: {
      get: bindOperation("sessionsBoard.get"),
      update: bindOperation("sessionsBoard.update", true),
      listPlacements: bindOperation("sessionsBoard.listPlacements"),
      repairPlacements: bindOperation("sessionsBoard.repairPlacements", true),
      writePlacement: bindOperation("sessionsBoard.writePlacement", true),
    },
    subscriptions: {
      register: bindOperation("subscriptions.register", true),
      lookup: bindOperation("subscriptions.lookup"),
      delete: bindOperation("subscriptions.delete", true),
      entries: bindOperation("subscriptions.entries"),
    },
    attachments: {
      register: bindOperation("attachments.register", true),
      lookup: bindOperation("attachments.lookup"),
      delete: bindOperation("attachments.delete", true),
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
