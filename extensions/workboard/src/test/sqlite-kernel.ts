import { resolveRuntimeWorkerUrl } from "openclaw/plugin-sdk/process-runtime";
import { readSqliteDatabaseWriteTokenForPath } from "openclaw/plugin-sdk/sqlite-runtime";
import type { WorkboardKeyedStore } from "../persistence-types.js";
import { workboardSqliteBackendEntrypoint } from "../sqlite-backend-entrypoint.test-support.js";
import {
  createWorkboardSqliteKernel,
  createWorkboardSqliteStores,
  workboardTestDatabaseInput,
} from "./database-config.js";
import type { WorkboardSqliteTestStores } from "./sqlite-store.js";

// Native statement counts and error ordering stay with the synchronous worker kernel.
function asyncKeyedStore<T>(store: {
  register(key: string, value: T): void;
  lookup(key: string): T | undefined;
  delete(key: string): boolean;
  entries(): Array<{ key: string; value: T }>;
}): WorkboardKeyedStore<T> {
  return {
    register: async (key, value) => store.register(key, value),
    lookup: async (key) => store.lookup(key),
    delete: async (key) => store.delete(key),
    entries: async () => store.entries(),
  };
}

export function createKernelStores(dbPath: string): WorkboardSqliteTestStores {
  if (workboardTestDatabaseInput()) {
    return createWorkboardSqliteStores({
      dbPath,
      workerModuleUrl: resolveRuntimeWorkerUrl(workboardSqliteBackendEntrypoint),
    });
  }
  const kernel = createWorkboardSqliteKernel(dbPath);
  return {
    ready: Promise.resolve(),
    readWriteToken: () => readSqliteDatabaseWriteTokenForPath(dbPath),
    close: async () => kernel.close(),
    cards: {
      ...asyncKeyedStore(kernel.cards),
      entries: async (scope) => kernel.cards.entries(scope),
      registerIfAbsent: async (...args) => kernel.cards.registerIfAbsent(...args),
      registerIfUpdatedAt: async (...args) => kernel.cards.registerIfUpdatedAt(...args),
      claimIfOwnerAvailable: async (...args) => kernel.cards.claimIfOwnerAvailable(...args),
      deleteIfUpdatedAt: async (...args) => kernel.cards.deleteIfUpdatedAt(...args),
      findCardIdsByPrefix: async (prefix) => kernel.cards.findCardIdsByPrefix(prefix),
      listCardStatuses: async (ids) => kernel.cards.listCardStatuses(ids),
      listBoardAggregates: async () => kernel.cards.listBoardAggregates(),
      listStatsAggregates: async (boardId) => kernel.cards.listStatsAggregates(boardId),
      hasCards: async (boardId) => kernel.cards.hasCards(boardId),
    },
    resultReviews: {
      get: async (...args) => kernel.resultReviews.get(...args),
      list: async (...args) => kernel.resultReviews.list(...args),
      register: async (...args) => kernel.resultReviews.register(...args),
      resolve: async (...args) => kernel.resultReviews.resolve(...args),
    },
    boards: asyncKeyedStore(kernel.boards),
    sessionsBoard: {
      get: async (boardId) => kernel.sessionsBoard.get(boardId),
      update: async (...args) => kernel.sessionsBoard.update(...args),
      listPlacements: async (boardId) => kernel.sessionsBoard.listPlacements(boardId),
      repairPlacements: async () => kernel.sessionsBoard.repairPlacements(),
      writePlacement: async (...args) => kernel.sessionsBoard.writePlacement(...args),
    },
    subscriptions: asyncKeyedStore(kernel.subscriptions),
    attachments: asyncKeyedStore(kernel.attachments),
  };
}
