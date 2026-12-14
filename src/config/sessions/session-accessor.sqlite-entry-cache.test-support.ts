import type { DatabaseSync } from "node:sqlite";
import { sessionEntryCaches } from "./session-accessor.sqlite-entry-cache-state.js";

export function readCommittedSessionEntryCache(database: DatabaseSync) {
  return sessionEntryCaches.get(database)?.entries;
}
