import fs from "node:fs/promises";
import path from "node:path";
import { memorySessionActorOwners } from "../config/sessions/session-actor-memory-owner.js";
import { isPathInside } from "../infra/path-guards.js";
import { retireSqliteDatabaseAdmissionForPath } from "../infra/sqlite-database-admission.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
} from "../state/openclaw-agent-db.js";
import { drainOpenClawAgentWriteQueuesForTest } from "../state/openclaw-agent-write-admission.test-support.js";
import { closeOpenClawStateDatabaseByPathAsync } from "../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";

export async function closeGatewayTestHomeDatabases(home: string): Promise<void> {
  await drainOpenClawAgentWriteQueuesForTest();
  for (const owner of memorySessionActorOwners.list()) {
    if (isPathInside(home, owner.path)) {
      memorySessionActorOwners.closeDatabase(owner);
    }
  }
  await closeOpenClawAgentDatabasesAsync(home);
  closeOpenClawAgentDatabasesForTest(home);
  const databasePath = resolveOpenClawStateSqlitePath({
    OPENCLAW_STATE_DIR: path.join(home, ".openclaw"),
  });
  await closeOpenClawStateDatabaseByPathAsync(databasePath);
  // Suite resets replace this path. Release its admission descriptor with the old file.
  retireSqliteDatabaseAdmissionForPath(databasePath);
}

export async function recreateGatewayTestStateDir(home: string, stateDir: string): Promise<void> {
  await closeGatewayTestHomeDatabases(home);
  await fs.rm(stateDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
  await fs.mkdir(stateDir, { recursive: true, mode: 0o700 });
}
