import path from "node:path";
import { readPreparedSessionEntryPublicationSource } from "../config/sessions/session-accessor.sqlite-entry-cache-publication-state.js";
import { resolveUnsuffixedSqliteTargetFromSessionStorePath } from "../config/sessions/session-sqlite-target-paths.js";
import type { DatabasePathIdentity } from "../infra/sqlite-worker-identity.js";
import {
  isSessionStoreTopologyChange,
  sessionChangeScopeAffectsStoredRows,
  type SessionRowChange,
} from "./session-row-changes.js";

export function prepareSessionRowPublicationScope(
  paths: readonly string[],
  identity?: string | symbol,
) {
  const storePaths = new Set(
    paths.flatMap((pathname) => [
      path.resolve(pathname),
      resolveUnsuffixedSqliteTargetFromSessionStorePath(pathname).path,
    ]),
  );
  const databaseIdentities = new Set<string | symbol>(identity === undefined ? [] : [identity]);
  return {
    storePaths,
    databaseIdentities,
    prepareSource(database: { path: string }, source: DatabasePathIdentity) {
      storePaths.add(database.path);
      storePaths.add(source.canonicalPath);
      if (source.key.startsWith("file:")) {
        databaseIdentities.add(source.key.slice("file:".length));
      }
    },
  };
}

export function sessionChangeAffectsStoredRow(
  change: SessionRowChange,
  target: {
    agentId?: string;
    sessionKeys: readonly string[];
    storePaths: ReadonlySet<string>;
    databaseIdentities: ReadonlySet<string | symbol>;
    ignoreStoreTopology?: boolean;
  },
): boolean {
  if (
    !sessionChangeScopeAffectsStoredRows(change) ||
    ("sessionKey" in change && !target.sessionKeys.includes(change.sessionKey))
  ) {
    return false;
  }
  const source = readPreparedSessionEntryPublicationSource(change);
  const matchesStore = (storePath: string) =>
    source.identity !== undefined && target.databaseIdentities.size > 0
      ? target.databaseIdentities.has(source.identity)
      : target.storePaths.has(path.resolve(storePath)) ||
        (source.canonicalPath !== undefined && target.storePaths.has(source.canonicalPath));
  if ("all" in change) {
    if (target.ignoreStoreTopology && isSessionStoreTopologyChange(change)) {
      return false;
    }
    if (typeof change.scope === "string") {
      return true;
    }
    return change.scope.storePath
      ? matchesStore(change.scope.storePath)
      : !change.scope.agentId || change.scope.agentId === target.agentId;
  }
  return change.storePath !== undefined && matchesStore(change.storePath);
}
