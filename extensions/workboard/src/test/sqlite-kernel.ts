import { resolveRuntimeWorkerUrl } from "openclaw/plugin-sdk/process-runtime";
import { readSqliteDatabaseWriteTokenForPath } from "openclaw/plugin-sdk/sqlite-runtime";
import type { WorkboardKeyedStore } from "../persistence-types.js";
import { workboardSqliteBackendEntrypoint } from "../sqlite-backend-entrypoint.test-support.js";
import {
  createWorkboardSqliteKernel,
  createWorkboardSqliteStores,
  workboardTestDatabaseInput,
} from "./database-config.js";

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

export function createKernelStores(
  dbPath: string,
): Omit<ReturnType<typeof createWorkboardSqliteStores>, "runWithWriteAuthority"> {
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
      maxPosition: async (boardId, status) => kernel.cards.maxPosition(boardId, status),
      dependsOn: async (cardId, targetParentId) => kernel.cards.dependsOn(cardId, targetParentId),
      countActiveByOwner: async (now) => kernel.cards.countActiveByOwner(now),
      listReferencingCardIds: async (id) => kernel.cards.listReferencingCardIds(id),
      findCardIdsByPrefix: async (prefix) => kernel.cards.findCardIdsByPrefix(prefix),
      listCardStatuses: async (ids) => kernel.cards.listCardStatuses(ids),
      listBoardAggregates: async () => kernel.cards.listBoardAggregates(),
      listStatsAggregates: async (boardId) => kernel.cards.listStatsAggregates(boardId),
      hasCards: async (boardId) => kernel.cards.hasCards(boardId),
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
