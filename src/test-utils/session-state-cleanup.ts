// Cleans session-related shared state after tests.
import { mkdtempSync, realpathSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { closeAuthProfileReadPool } from "../agents/auth-profiles/sqlite-read-pool.js";
import { memorySessionActorOwners } from "../config/sessions/session-actor-memory-owner.js";
import { waitForSessionTranscriptIndexReconcilesInStateDir } from "../config/sessions/session-transcript-reconcile.js";
import { clearSessionStoreCacheForTest } from "../config/sessions/store-writer-state.js";
import { drainSessionStoreWriterQueuesForTest } from "../config/sessions/store-writer-state.test-support.js";
import { drainFileLockStateForTest } from "../infra/file-lock.js";
import { isPathInside } from "../infra/path-guards.js";
import {
  captureSqliteDatabaseAdmissions,
  retireSqliteDatabaseAdmissionForPath,
} from "../infra/sqlite-database-admission.js";
import { resolveDatabasePathKey } from "../infra/sqlite-worker-identity.js";
import { readGlobalSingleton } from "../shared/global-singleton.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
} from "../state/openclaw-agent-db-lifecycle.js";
import type { StateDatabaseLifecycle } from "../state/openclaw-state-db-cache.types.js";
import { STATE_DATABASE_LIFECYCLE_KEY } from "../state/openclaw-state-db-contract.js";
import { closeOpenClawStateDatabaseByPathAsync } from "../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { closeStateDatabaseForTest } from "./database-cleanup.js";

/** Settle case-owned work while a suite fixture retains its database workers. */
export async function drainSessionStateForTest(
  options: { stateDir?: string; rootPath?: string } = {},
): Promise<void> {
  await drainSessionStoreWriterQueuesForTest();
  if (options.stateDir) {
    // Writers can publish deferred reconciles as the initial drain settles.
    // Finish those owners and their writes before closing fixture databases.
    await waitForSessionTranscriptIndexReconcilesInStateDir(options.rootPath ?? options.stateDir);
    await drainSessionStoreWriterQueuesForTest();
  }
  await drainFileLockStateForTest();
  clearSessionStoreCacheForTest();
}

export async function cleanupSessionStateForTest(
  options: { stateDir?: string; rootPath?: string } = {},
): Promise<void> {
  await drainSessionStateForTest(options);
  if (!options.stateDir) {
    return;
  }
  const rootPath = options.rootPath ?? options.stateDir;
  for (const owner of memorySessionActorOwners.list()) {
    if (isPathInside(rootPath, owner.path)) {
      memorySessionActorOwners.closeDatabase(owner);
    }
  }
  closeAuthProfileReadPool({ kind: "root", rootPath });
  // Close agent handles before shared state: releasing their leases can reopen
  // shared state. Unrelated fixtures keep their handles.
  await closeOpenClawAgentDatabasesAsync(rootPath);
  // Retire pathname observations before removal can recycle an inode into the next fixture.
  closeOpenClawAgentDatabasesForTest(rootPath);
  // A case can override the state directory or open a database by path. Agent
  // retirement can use shared state, so collect its owners only after that drain.
  const admittedRoot = resolveDatabasePathKey(rootPath);
  const paths = new Set([
    resolveOpenClawStateSqlitePath({ ...process.env, OPENCLAW_STATE_DIR: options.stateDir }),
  ]);
  const state = readGlobalSingleton(STATE_DATABASE_LIFECYCLE_KEY) as
    | StateDatabaseLifecycle
    | undefined;
  if (state) {
    for (const { db, path: location } of [
      ...state.cachedDatabases.values(),
      ...state.retainedDatabaseHandles.values(),
    ]) {
      const identity = state.databaseIdentities.get(db);
      if (isPathInside(admittedRoot, identity?.canonicalPath ?? resolveDatabasePathKey(location))) {
        paths.add(location);
      }
    }
    // A worker can own an admission without a cached native handle here.
    for (const { location } of captureSqliteDatabaseAdmissions()) {
      if (isPathInside(admittedRoot, location) && state.asyncResources.knownIdentity(location)) {
        paths.add(location);
      }
    }
  }
  for (const location of paths) {
    await closeOpenClawStateDatabaseByPathAsync(location);
  }
  // Physical admissions outlive native handles; retire them before fixture removal.
  for (const { location } of captureSqliteDatabaseAdmissions()) {
    if (isPathInside(admittedRoot, location)) {
      retireSqliteDatabaseAdmissionForPath(location);
    }
  }
}

/**
 * Case directories for session stores under one suite root. Session writes leave
 * maintenance and history Workers on each store's agent database; the root is removed
 * only after one drain, so no owner reopens a database mid-removal.
 */
export function useSessionStoreTempDirs(
  registerCleanup: (cleanup: () => Promise<void>) => unknown,
  prefix: string,
): { make(): string } {
  let root: string | undefined;
  registerCleanup(async () => {
    if (!root) {
      return;
    }
    const currentRoot = root;
    root = undefined;
    await closeOpenClawAgentDatabasesAsync(currentRoot);
    closeOpenClawAgentDatabasesForTest(currentRoot);
    // Releasing agent leases can reopen shared state, which cases may keep under the root.
    await closeStateDatabaseForTest();
    await fs.rm(currentRoot, { recursive: true, force: true });
  });
  return {
    make() {
      // openclaw-temp-dir: allow suite-owned session stores require one drain before removal
      root ??= mkdtempSync(path.join(realpathSync.native(os.tmpdir()), prefix));
      // openclaw-temp-dir: allow isolated cases share the suite's database teardown
      return mkdtempSync(path.join(root, "case-"));
    },
  };
}
