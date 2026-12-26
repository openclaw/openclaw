import fs from "node:fs/promises";
import path from "node:path";
import { resolveSharedMainAuthAgentDir } from "../agents/auth-profiles/shared-main-dir.js";
import { throwExpectedCliError } from "../cli/expected-cli-error.js";
import { createConfigIO, resolveStateDir } from "../config/config.js";
import { resolveConfiguredAgentDatabaseCandidatePaths } from "../config/sessions/targets.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { getDatabaseEngineInput } from "../infra/database-engine/context.js";
import {
  readBackupEngineImage,
  readBackupEngineInProcess,
} from "../infra/database-engine/physical-store-inspection.js";
import type { BackupEngine } from "../infra/database-engine/types.js";
import { ignoreMissingPath } from "../infra/errno.js";
import { sameFileMutationFingerprint } from "../infra/file-descriptor.js";
import { resolveImmutableSqliteFileUri } from "../infra/node-sqlite.js";
import { isPathInside } from "../infra/path-guards.js";
import { readSourceJournalMode, readSourceSidecars } from "../infra/sqlite-readonly-location.js";
import { listDefaultAgentDatabasePaths } from "../state/agent-database-path-discovery.js";
import { inspectOpenClawRegisteredAgentDatabases } from "../state/openclaw-agent-db-registry-listing.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { assertDoctorSqliteMaintenancePathsNotAliased } from "./doctor-sqlite-maintenance-lock.js";

type Store = Extract<BackupEngine, { engine: "postgres" }> & {
  path: string;
  directoryPrefix: string;
  family: "state" | "agent";
};

function hasSidecars(file: string) {
  const sidecars = readSourceSidecars(file);
  return sidecars.wal || sidecars.shm || sidecars.journal;
}

export async function readPostgresCleanupConfig(env: NodeJS.ProcessEnv) {
  const snapshot = await createConfigIO({
    env: { ...env },
    observe: false,
    pluginValidation: "core-only",
  }).readConfigFileSnapshot();
  if (!snapshot.valid) {
    throwExpectedCliError(
      "Resolve configuration errors before inspecting PostgreSQL recovery copies.",
    );
  }
  return snapshot.config;
}

export async function readDoctorPostgresStores(env: NodeJS.ProcessEnv, config?: OpenClawConfig) {
  const stateDir = resolveStateDir(env);
  const required = new Set<string>();
  const candidates = new Set<string>();
  if (getDatabaseEngineInput("state")) {
    required.add(resolveOpenClawStateSqlitePath(env));
  }
  if (getDatabaseEngineInput("agent")) {
    const cfg = config ?? (await readPostgresCleanupConfig(env));
    const registered = await inspectOpenClawRegisteredAgentDatabases({
      env,
      includeIncompatibleSchemaVersions: true,
    });
    for (const entry of registered) {
      required.add(entry.path);
    }
    candidates.add(path.join(resolveSharedMainAuthAgentDir(env), "openclaw-agent.sqlite"));
    for (const file of resolveConfiguredAgentDatabaseCandidatePaths(cfg, { env })) {
      candidates.add(file);
    }
    for (const entry of await listDefaultAgentDatabasePaths(stateDir)) {
      candidates.add(entry.path);
    }
  }
  const stores: Store[] = [];
  const excludedStores: string[] = [];
  const live = new Set<string>();
  for (const file of new Set([...required, ...candidates])) {
    const before = await fs.lstat(file, { bigint: true }).catch(ignoreMissingPath);
    if (!before) {
      continue;
    }
    const owned = isPathInside(stateDir, file);
    assertDoctorSqliteMaintenancePathsNotAliased(
      "PostgreSQL recovery cleanup",
      [file],
      [owned ? stateDir : path.parse(file).root],
    );
    const requiredAnchor = required.has(file);
    if (
      !requiredAnchor &&
      before.isFile() &&
      readSourceJournalMode(file) === "wal" &&
      !hasSidecars(file)
    ) {
      const image = readBackupEngineImage(resolveImmutableSqliteFileUri(file), file);
      if (
        hasSidecars(file) ||
        !sameFileMutationFingerprint(before, await fs.lstat(file, { bigint: true }))
      ) {
        throwExpectedCliError("Store changed during PostgreSQL recovery discovery. Preview again.");
      }
      if (image.engine === "sqlite") {
        continue;
      }
    }
    const anchor = await readBackupEngineInProcess(file, requiredAnchor);
    if (anchor.engine !== "postgres") {
      if (!requiredAnchor) {
        continue;
      }
      throw new Error("Configured PostgreSQL store has no matching anchor.");
    }
    live.add(anchor.namespace);
    if (!owned) {
      excludedStores.push(file);
      continue;
    }
    stores.push({
      ...anchor,
      path: file,
      directoryPrefix: file + ".pre-startup-migration-",
      family: file === resolveOpenClawStateSqlitePath(env) ? "state" : "agent",
    });
  }
  return { stores, live, excludedStores };
}
