import fs from "node:fs/promises";
import path from "node:path";
import { terminalText } from "../../packages/terminal-core/src/safe-text.js";
import { resolveConfiguredAgentId } from "../agents/agent-scope-config.js";
import { throwExpectedCliError } from "../cli/expected-cli-error.js";
import { captureRuntimeConfigAsyncReader, resolveStateDir } from "../config/config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatErrorMessage } from "../infra/errors.js";
import { isSqliteCorruptionError } from "../infra/sqlite-error-diagnostics.js";
import { assertNotUpdateCapturePath } from "../infra/update-capture-paths.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { type RuntimeEnv, writeRuntimeJson } from "../runtime.js";
import { readBackupEngine } from "../snapshot/database-backup.js";
import { createLocalSqliteSnapshotProvider } from "../snapshot/local-repository.js";
import type { SnapshotDatabaseManifest } from "../snapshot/snapshot-provider.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { shortenHomePath } from "../utils.js";
import { logVerifiedSharedDatabaseNote } from "./backup-full-archive-note.js";
import {
  recordBackupOutcomeBestEffort,
  resolveBackupAgentRoot,
  resolveRequiredBackupPath,
} from "./backup-shared.js";

type BackupSqliteCreateOptions = {
  global?: boolean;
  agent?: string;
  repository?: string;
  json?: boolean;
};

const OPENCLAW_SNAPSHOT_READ_OPTIONS = {
  allowedDatabaseRoles: ["global", "agent"],
} as const;

export async function backupSqliteCreateCommand(
  runtime: RuntimeEnv,
  options: BackupSqliteCreateOptions,
) {
  const repositoryPath = resolveRequiredBackupPath(options.repository, "--repository");
  const globalPath = options.global === true ? resolveOpenClawStateSqlitePath() : undefined;
  if (globalPath) {
    assertNotUpdateCapturePath(globalPath, resolveStateDir());
  }
  const config = await captureRuntimeConfigAsyncReader({ skipPluginValidation: true })();
  try {
    const database = await resolveSnapshotDatabase(options, config, globalPath);
    let postgres = false;
    try {
      postgres = readBackupEngine(database.path).engine === "postgres";
    } catch (error) {
      if (!isSqliteCorruptionError(error)) {
        throw error;
      }
    }
    if (postgres) {
      throw new Error(
        "backup sqlite cannot copy a PostgreSQL anchor. Use openclaw backup create; stop through the service owner, then rerun.",
      );
    }
    const result = await createLocalSqliteSnapshotProvider({ repositoryPath }).create(database);
    const report = {
      ok: true as const,
      snapshotPath: result.ref.path,
      manifest: result.manifest,
    };
    await recordBackupOutcomeBestEffort(runtime, {
      kind: "sqlite-snapshot",
      archivePath: report.snapshotPath,
      status: "ok",
    });
    if (options.json) {
      writeRuntimeJson(runtime, report);
    } else {
      runtime.log(
        [
          terminalText`SQLite snapshot created: ${shortenHomePath(report.snapshotPath)}`,
          terminalText`Database: ${formatDatabaseIdentity(report.manifest.database)}`,
          terminalText`Size: ${report.manifest.artifact.sizeBytes} bytes`,
        ].join("\n"),
      );
    }
    return report;
  } catch (error) {
    await recordBackupOutcomeBestEffort(runtime, {
      kind: "sqlite-snapshot",
      archivePath: repositoryPath,
      status: "failed",
      error: formatErrorMessage(error),
    });
    throw error;
  }
}

export async function backupSqliteListCommand(
  runtime: RuntimeEnv,
  options: { repository?: string; json?: boolean },
) {
  const repositoryPath = resolveRequiredBackupPath(options.repository, "--repository");
  const snapshots = await createLocalSqliteSnapshotProvider({
    repositoryPath,
    ...OPENCLAW_SNAPSHOT_READ_OPTIONS,
  }).list();
  const report = {
    ok: true as const,
    repositoryPath,
    snapshots,
  };
  if (options.json) {
    writeRuntimeJson(runtime, report);
  } else if (snapshots.length === 0) {
    runtime.log(terminalText`No SQLite snapshots in ${shortenHomePath(repositoryPath)}.`);
  } else {
    runtime.log(
      snapshots
        .map(
          (snapshot) =>
            terminalText`${snapshot.manifest.createdAt}  ${formatDatabaseIdentity(snapshot.manifest.database)}  ${snapshot.manifest.artifact.sizeBytes} bytes  ${shortenHomePath(snapshot.ref.path)}`,
        )
        .join("\n"),
    );
  }
  return report;
}

export async function backupSqliteVerifyCommand(
  runtime: RuntimeEnv,
  snapshot: string,
  options: { scratch?: string; json?: boolean },
) {
  const resolved = resolveSnapshot(snapshot, options.scratch);
  const verified = await resolved.provider.verify(resolved.ref);
  const report = {
    ok: true as const,
    snapshotPath: resolved.ref.path,
    manifest: verified.manifest,
  };
  if (options.json) {
    writeRuntimeJson(runtime, report);
  } else {
    runtime.log(
      terminalText`SQLite snapshot verified: ${shortenHomePath(report.snapshotPath)} (${formatDatabaseIdentity(report.manifest.database)})`,
    );
    if (report.manifest.database.role === "global") {
      logVerifiedSharedDatabaseNote(runtime, report.manifest.database.userVersion);
    }
  }
  return report;
}

export async function backupSqliteRestoreCommand(
  runtime: RuntimeEnv,
  snapshot: string,
  options: { target?: string; json?: boolean },
) {
  const resolved = resolveSnapshot(snapshot);
  const targetPath = resolveRequiredBackupPath(options.target, "--target");
  const restored = await resolved.provider.restoreFresh(resolved.ref, targetPath);
  const report = {
    ok: true as const,
    snapshotPath: resolved.ref.path,
    targetPath,
    manifest: restored.manifest,
  };
  if (options.json) {
    writeRuntimeJson(runtime, report);
  } else {
    runtime.log(
      terminalText`SQLite snapshot restored: ${shortenHomePath(report.targetPath)} (${formatDatabaseIdentity(report.manifest.database)})`,
    );
  }
  return report;
}

async function resolveSnapshotDatabase(
  options: BackupSqliteCreateOptions,
  config: OpenClawConfig,
  globalPath: string | undefined,
) {
  const rawAgentId = options.agent?.trim();
  if (options.agent !== undefined && !rawAgentId) {
    throwExpectedCliError("--agent must not be blank");
  }
  if (options.global === true && rawAgentId) {
    throwExpectedCliError("Choose exactly one SQLite snapshot source: --global or --agent <id>.");
  }
  if (options.global !== true && !rawAgentId) {
    throwExpectedCliError("Choose a SQLite snapshot source: --global or --agent <id>.");
  }
  if (globalPath) {
    return {
      path: await fs.realpath(globalPath),
      identity: { role: "global" as const },
    };
  }
  const agentId = resolveConfiguredAgentId(config, normalizeAgentId(rawAgentId));
  const agentRoot = await resolveBackupAgentRoot(config, agentId);
  assertNotUpdateCapturePath(agentRoot.databasePath, resolveStateDir());
  return {
    path: await fs.realpath(agentRoot.databasePath),
    identity: { role: "agent" as const, agentId },
  };
}

function resolveSnapshot(snapshot: string, scratch?: string) {
  const snapshotPath = resolveRequiredBackupPath(snapshot, "<snapshot>");
  const repositoryPath = path.dirname(snapshotPath);
  const validationRootPath =
    scratch === undefined
      ? path.dirname(repositoryPath)
      : resolveRequiredBackupPath(scratch, "--scratch");
  return {
    provider: createLocalSqliteSnapshotProvider({
      repositoryPath,
      validationRootPath,
      ...OPENCLAW_SNAPSHOT_READ_OPTIONS,
    }),
    ref: { path: snapshotPath },
  };
}

function formatDatabaseIdentity(database: SnapshotDatabaseManifest): string {
  if (database.role === "global") {
    return "global";
  }
  if (database.role === "agent") {
    return `agent:${database.agentId}`;
  }
  return database.id;
}
