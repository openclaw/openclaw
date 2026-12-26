import fs from "node:fs/promises";
import path from "node:path";
import { sanitizeTerminalText } from "../../packages/terminal-core/src/safe-text.js";
import { resolveSharedMainAuthAgentDir } from "../agents/auth-profiles/shared-main-dir.js";
import { throwExpectedCliError } from "../cli/expected-cli-error.js";
import { createConfigIO, resolveStateDir } from "../config/config.js";
import { resolveConfiguredAgentDatabaseCandidatePaths } from "../config/sessions/targets.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveDatabaseEngineSelection } from "../infra/database-engine/config.js";
import {
  getDatabaseEngineInput,
  withDatabaseEngineSelection,
} from "../infra/database-engine/context.js";
import {
  readBackupEngineImage,
  readBackupEngineInProcess,
} from "../infra/database-engine/physical-store-inspection.js";
import {
  assertDatabasePortNamespaceOwner,
  withDatabasePortConnection,
} from "../infra/database-engine/port-provider.js";
import { readPostgresStoreMetadata } from "../infra/database-engine/postgres-store-metadata.js";
import type { BackupEngine } from "../infra/database-engine/types.js";
import { ignoreMissingPath } from "../infra/errno.js";
import { sameFileMutationFingerprint } from "../infra/file-descriptor.js";
import { formatDurationHuman } from "../infra/format-time/format-duration.js";
import { resolveImmutableSqliteFileUri } from "../infra/node-sqlite.js";
import { isPathInside } from "../infra/path-guards.js";
import { readSourceJournalMode, readSourceSidecars } from "../infra/sqlite-readonly-location.js";
import { DoctorMaintenanceRefusalError } from "../infra/update-doctor-result.js";
import { getUpdateRunHistoryStatusAsync } from "../infra/update-run-reader.js";
import {
  assertUpdateRecoveryAdmission,
  InterruptedStateRestoreError,
  readUpdateRecoveryAdmissionFactsAsync,
} from "../infra/update-run-recovery-admission.js";
import { isUpdateRecoveryPending } from "../infra/update-run-recovery-schema.js";
import { isUpdateRunVerificationConfirmed } from "../infra/update-run-verification.js";
import { resolveCommandProcessSignal } from "../process/exec-spawn.js";
import { type RuntimeEnv, writeRuntimeJson } from "../runtime.js";
import {
  inspectDoctorPostgresCapture,
  listDoctorPostgresCaptures,
  PostgresCaptureDependencyError,
  verifyPostgresCaptureOnConnection,
} from "../snapshot/database-backup-core.worker.js";
import {
  PostgresRetirementDeferredError,
  prunePostgresSchemaCaptures,
  verifyMatchedPostgresBackup,
} from "../snapshot/database-backup.js";
import { listDefaultAgentDatabasePaths } from "../state/agent-database-path-discovery.js";
import { inspectOpenClawRegisteredAgentDatabases } from "../state/openclaw-agent-db-registry-listing.js";
import { withArtifactPreservingStateReads } from "../state/openclaw-state-db-readonly.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { assertOpenClawStateWriteAllowedAtPath } from "../state/openclaw-state-ownership-preflight.js";
import { assertDoctorAgentLeaseAdmission } from "./doctor-agent-lease-refusal.js";
import {
  assertDoctorSqliteMaintenancePathsNotAliased,
  withDoctorSqliteMaintenanceLock,
} from "./doctor-sqlite-maintenance-lock.js";
import { isUpdateDoctorLintPass } from "./doctor/shared/update-phase.js";

type Store = Extract<BackupEngine, { engine: "postgres" }> & {
  path: string;
  directoryPrefix: string;
  family: "state" | "agent";
};
type Copy = {
  captureId: string;
  schema: string;
  directory: string;
  store: string;
  createdAt?: string;
  ageMs?: number;
  bytes?: number;
  status:
    | "protected"
    | "candidate"
    | "removed"
    | "not-attempted"
    | "not-removed"
    | "pending"
    | "unconfirmed";
  reason: string;
  nextStep?: string;
};

function hasSidecars(file: string) {
  const sidecars = readSourceSidecars(file);
  return sidecars.wal || sidecars.shm || sidecars.journal;
}

function dependencyAdvice(error: PostgresCaptureDependencyError) {
  return `External object ${sanitizeTerminalText(error.identity)} depends on this copy. Keep the copy or resolve the dependency before retrying.`;
}

async function readStores(config: OpenClawConfig, env: NodeJS.ProcessEnv) {
  const stateDir = resolveStateDir(env);
  const required = new Set<string>();
  const candidates = new Set<string>();
  if (getDatabaseEngineInput("state")) {
    required.add(resolveOpenClawStateSqlitePath(env));
  }
  if (getDatabaseEngineInput("agent")) {
    const registered = await inspectOpenClawRegisteredAgentDatabases({
      env,
      includeIncompatibleSchemaVersions: true,
    });
    for (const entry of registered) {
      required.add(entry.path);
    }
    candidates.add(path.join(resolveSharedMainAuthAgentDir(env), "openclaw-agent.sqlite"));
    for (const file of resolveConfiguredAgentDatabaseCandidatePaths(config, { env })) {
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

type StoreInventory = Awaited<ReturnType<typeof readStores>>;

async function interruptedRestoreBlock(env: NodeJS.ProcessEnv): Promise<RecoveryBlock | undefined> {
  try {
    await assertUpdateRecoveryAdmission({ env });
  } catch (error) {
    if (!(error instanceof InterruptedStateRestoreError)) {
      throw error;
    }
    return { reason: "interrupted-state-restore", nextStep: sanitizeTerminalText(error.message) };
  }
}

async function updateBlock(env: NodeJS.ProcessEnv): Promise<RecoveryBlock | undefined> {
  const facts = await readUpdateRecoveryAdmissionFactsAsync({ env });
  if (!facts) {
    return updateHistoryBlock("unreadable-update-history");
  }
  const { activeRun, lastRun } = await getUpdateRunHistoryStatusAsync({ env }, { current: true });
  if (
    facts.recoveries.some(({ record }) => isUpdateRecoveryPending(record)) ||
    activeRun ||
    lastRun?.finishedAtMs === null ||
    isUpdateDoctorLintPass(env)
  ) {
    return updateHistoryBlock("update-or-recovery-pending");
  }
  if (
    lastRun?.status === "failed" ||
    lastRun?.status === "rolled-back" ||
    (lastRun?.status === "succeeded" && !isUpdateRunVerificationConfirmed(lastRun.verification))
  ) {
    return updateHistoryBlock("unverified-update");
  }
  return undefined;
}

async function inventory(
  config: OpenClawConfig,
  { stores, live }: StoreInventory,
  block: string | undefined,
  signal: AbortSignal,
) {
  if (!stores.length) {
    return [];
  }
  return withDatabasePortConnection(
    config,
    async (client, reserveControl) => {
      const copies: Copy[] = [];
      const marked = await listDoctorPostgresCaptures(
        client,
        stores.map((store) => store.directoryPrefix),
      );
      if (!marked.length) {
        return copies;
      }
      if (!(await reserveControl())) {
        throwExpectedCliError("PostgreSQL recovery verification requires a second connection.");
      }
      const groups = new Map<string, typeof marked>();
      for (const entry of marked) {
        const group = groups.get(entry.directoryPrefix);
        if (group) {
          group.push(entry);
        } else {
          groups.set(entry.directoryPrefix, [entry]);
        }
      }
      for (const store of stores) {
        const entries = groups.get(store.directoryPrefix);
        if (!entries) {
          continue;
        }
        const metadata = await readPostgresStoreMetadata(client, store);
        if (metadata.store !== store.family) {
          throwExpectedCliError("PostgreSQL store type does not match the active anchor.");
        }
        const verified: { copy: Copy; created: number; legacy: boolean }[] = [];
        let newest = -Infinity;
        for (const entry of entries) {
          signal.throwIfAborted();
          const { schema, directory, captureId, capture, legacy, origin } = entry;
          const copy: Copy = {
            captureId,
            schema,
            directory,
            store: store.path,
            status: "protected",
            reason: "unverifiable",
          };
          copies.push(copy);
          if (live.has(schema)) {
            copy.reason = "live-store";
            continue;
          }
          if (
            capture.retiring === true ||
            (await fs.lstat(directory + ".retiring-" + schema).catch(ignoreMissingPath))
          ) {
            copy.reason = "pending-retirement";
            copy.nextStep =
              "To finish this retirement, resolve the cause and run standalone openclaw doctor --fix with server captures enabled. Preview again with --dry-run.";
            continue;
          }
          try {
            assertDoctorSqliteMaintenancePathsNotAliased(
              "PostgreSQL recovery cleanup",
              [
                directory,
                path.join(directory, "manifest.json"),
                path.join(directory, "anchor.sqlite"),
              ],
              [path.dirname(store.path)],
            );
            await assertDatabasePortNamespaceOwner(client, schema);
            const manifest = await verifyMatchedPostgresBackup(directory, "exact");
            if (
              manifest.schema !== schema ||
              manifest.source.storeId !== store.storeId ||
              manifest.carrier !== "postgres-schema" ||
              manifest.source.owner !== metadata.store
            ) {
              continue;
            }
            copy.createdAt = manifest.createdAt;
            const created = Date.parse(manifest.createdAt);
            copy.ageMs = Date.now() - created;
            if (!Number.isFinite(created) || copy.ageMs < 0) {
              copy.reason = "invalid-timestamp";
              continue;
            }
            copy.bytes = await inspectDoctorPostgresCapture(client, schema, directory);
            if (!legacy && origin !== "standalone") {
              copy.reason =
                origin === "update"
                  ? "update-capture"
                  : origin === "startup"
                    ? "startup-capture"
                    : "unknown-origin";
              continue;
            }
            await verifyPostgresCaptureOnConnection(client, manifest, config, signal);
            copy.reason = legacy ? "newest-verified-copy" : "standalone-doctor";
            newest = Math.max(newest, created);
            verified.push({ copy, created, legacy });
          } catch (error) {
            signal.throwIfAborted();
            if (error instanceof PostgresCaptureDependencyError) {
              copy.reason = "external-dependency";
              copy.nextStep = dependencyAdvice(error);
            }
          }
        }
        for (const { copy, created, legacy } of verified) {
          if (!legacy || created >= newest) {
            continue;
          }
          copy.status = block ? "protected" : "candidate";
          copy.reason = block ?? "legacy-origin-unknown";
        }
      }
      return copies;
    },
    undefined,
    { signal, deferControl: true },
  );
}

const recoveryAdvice = {
  "update-or-recovery-pending":
    "Settle the update or recovery before previewing again with --dry-run.",
  "unverified-update":
    "Run openclaw update status and follow its recovery steps. Verify the update before previewing again with --dry-run.",
  "unreadable-update-history":
    "Restore access to the update history and run openclaw update status before previewing again with --dry-run.",
};

type RecoveryBlock = {
  reason: keyof typeof recoveryAdvice | "interrupted-state-restore";
  nextStep: string;
};

function updateHistoryBlock(reason: keyof typeof recoveryAdvice): RecoveryBlock {
  return { reason, nextStep: recoveryAdvice[reason] };
}

type ReportCopy = Omit<Copy, "store" | "directory" | "schema"> &
  Partial<Pick<Copy, "store" | "directory" | "schema">>;

function blockedRecoveryOutcome(captureId: string, block: RecoveryBlock): ReportCopy {
  return {
    captureId,
    status: "not-attempted",
    ...block,
  };
}

const retrySelection = "Preview again, then retry the explicit --remove selection with --yes.";

function markNotAttempted(copy: Copy) {
  copy.status = "not-attempted";
  copy.reason = "batch-stopped";
  copy.nextStep = retrySelection;
}

async function removeSelected(
  config: OpenClawConfig,
  { stores, live }: StoreInventory,
  selected: Copy[],
  authority: { assertCurrent(): void },
  signal: AbortSignal,
  env: NodeJS.ProcessEnv,
) {
  const protectedSchemas = [...live];
  const retired: string[] = [];
  for (const copy of selected) {
    markNotAttempted(copy);
  }
  try {
    await assertDoctorAgentLeaseAdmission(env, signal);
    for (const store of stores) {
      const targets = selected.filter((copy) => copy.store === store.path);
      if (!targets.length) {
        continue;
      }
      const block = (await interruptedRestoreBlock(env)) ?? (await updateBlock(env));
      if (block) {
        for (const copy of selected) {
          if (copy.status === "not-attempted") {
            copy.reason = block.reason;
            copy.nextStep = block.nextStep;
          }
        }
        return block.nextStep;
      }
      const assertCurrent = async () => {
        authority.assertCurrent();
        signal.throwIfAborted();
        const current = await readBackupEngineInProcess(store.path, true);
        if (
          current.engine !== "postgres" ||
          current.storeId !== store.storeId ||
          current.namespace !== store.namespace
        ) {
          throw new Error("PostgreSQL anchor changed during cleanup.");
        }
        authority.assertCurrent();
        signal.throwIfAborted();
      };
      await assertCurrent();
      const previous = retired.length;
      await prunePostgresSchemaCaptures(config, {
        storeId: store.storeId,
        namespace: store.namespace,
        directoryPrefix: store.directoryPrefix,
        signal,
        assertCurrent,
        legacySelection: new Map(targets.map((copy) => [copy.directory, copy.schema])),
        onLegacyAttempt(directory) {
          const copy = targets.find((item) => item.directory === directory);
          if (copy) {
            copy.status = "not-removed";
            copy.reason = "not-staged";
          }
        },
        protectedSchemas,
        retired,
      });
      if (retired.length - previous !== targets.length) {
        return "Selection changed during cleanup. Preview again.";
      }
    }
    return undefined;
  } catch (error) {
    if (
      error instanceof DoctorMaintenanceRefusalError &&
      error.refusal.reason === "agent-database-in-use"
    ) {
      const advice =
        "An agent database is still in use. Stop the Gateway and other OpenClaw processes before retrying.";
      for (const copy of selected) {
        copy.reason = error.refusal.reason;
        copy.nextStep = advice;
      }
      return advice;
    }
    if (error instanceof PostgresCaptureDependencyError) {
      const message = dependencyAdvice(error);
      const copy = selected.find((item) => item.schema === error.schema);
      if (copy) {
        copy.reason = "external-dependency";
        copy.nextStep = message;
      }
      return message;
    }
    if (error instanceof PostgresRetirementDeferredError) {
      for (const copy of selected) {
        if (copy.status === "not-removed" && !retired.includes(copy.directory)) {
          copy.reason = error.reason;
          copy.nextStep = error.message + ". " + retrySelection;
        }
      }
      return error.message;
    }
    return "Cleanup stopped. Verify the remaining copies and maintenance ownership before retrying.";
  } finally {
    for (const copy of selected) {
      if (retired.includes(copy.directory)) {
        copy.status = "removed";
        copy.reason = "explicitly-selected";
        delete copy.nextStep;
      } else if (copy.status === "not-removed") {
        try {
          if (await fs.lstat(copy.directory).catch(ignoreMissingPath)) {
            continue;
          }
          if (copy.reason === "directory-sync-unavailable") {
            copy.status = "pending";
            copy.nextStep =
              "Restore directory synchronization, then run standalone openclaw doctor --fix.";
            continue;
          }
          if (
            await fs.lstat(copy.directory + ".retiring-" + copy.schema).catch(ignoreMissingPath)
          ) {
            copy.status = "pending";
            if (copy.reason === "external-dependency") {
              copy.nextStep += " Run standalone openclaw doctor --fix for the pending retirement.";
            } else {
              copy.reason = "retirement-interrupted";
              copy.nextStep = "Resolve the cause and run openclaw doctor --fix.";
            }
            continue;
          }
        } catch {
          copy.reason = "path-unreadable";
        }
        copy.status = "unconfirmed";
        const standby = copy.reason === "standby";
        if (!standby && copy.reason !== "path-unreadable") {
          copy.reason = "retirement-unconfirmed";
        }
        copy.nextStep = standby
          ? "After replication recovers, check the schema and run openclaw doctor --fix for any remaining marker."
          : "Check the schema and run standalone openclaw doctor --fix for any remaining marker.";
      }
    }
  }
}

export async function backupPostgresCleanupCommand(
  runtime: RuntimeEnv,
  options: { dryRun?: boolean; yes?: boolean; remove?: string[]; json?: boolean },
  env: NodeJS.ProcessEnv = process.env,
) {
  const ids = new Set(options.remove);
  if (options.yes && (options.dryRun || !ids.size)) {
    throwExpectedCliError("Use --yes only with --remove <capture-id> and without --dry-run.");
  }
  if (ids.size && !options.yes && !options.dryRun) {
    throwExpectedCliError(
      "Preview with --dry-run. Removing selected historical copies requires --yes.",
    );
  }
  const signal = resolveCommandProcessSignal() ?? new AbortController().signal;
  const stateDir = resolveStateDir(env);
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
  const config = snapshot.config;
  const selection = await resolveDatabaseEngineSelection(config, env);
  if (!selection.postgres) {
    throwExpectedCliError("No PostgreSQL stores are configured.");
  }
  const serverCaptures = selection.postgres.serverRecoveryCaptures;
  const restore = await interruptedRestoreBlock(env);
  if (!restore && options.yes && !serverCaptures) {
    throwExpectedCliError(
      "Enable server recovery captures so interrupted cleanup can be retried with Doctor.",
    );
  }
  return withDatabaseEngineSelection(selection, async () => {
    const cleanup = async (authority?: { assertCurrent(): void }) => {
      authority?.assertCurrent();
      const block =
        (authority ? await interruptedRestoreBlock(env) : restore) ??
        (serverCaptures ? await updateBlock(env) : undefined);
      if (block && (authority || block.reason === "interrupted-state-restore")) {
        return {
          stateDir,
          excludedStores: [],
          dryRun: !options.yes,
          complete: false,
          error: block.nextStep,
          reclaimableBytes: 0,
          removedBytes: 0,
          copies: Array.from(ids, (id) => blockedRecoveryOutcome(id, block)),
        };
      }
      const scope = await readStores(config, env);
      const copies = await inventory(
        config,
        scope,
        serverCaptures ? block?.reason : "server-captures-disabled",
        signal,
      );
      const selected = copies.filter((copy) => ids.has(copy.captureId));
      let refusal: string | undefined;
      for (const id of ids) {
        const matches = selected.filter((copy) => copy.captureId === id);
        const copy = matches[0];
        if (!copy || matches.length !== 1) {
          refusal ??= "Selection is ambiguous or missing. Preview with --dry-run before retrying.";
          continue;
        }
        if (copy.status !== "candidate") {
          copy.nextStep ??=
            block?.nextStep ??
            "Keep this protected copy. Preview with --dry-run and select only eligible legacy copies.";
          refusal ??= copy.nextStep;
        }
      }
      const reclaimableBytes = copies.reduce(
        (sum, item) =>
          sum +
          (item.status === "candidate" && (!ids.size || ids.has(item.captureId))
            ? (item.bytes ?? 0)
            : 0),
        0,
      );
      if (authority && refusal) {
        for (const copy of selected) {
          if (copy.status === "candidate") {
            markNotAttempted(copy);
          }
        }
      }
      const error =
        refusal ??
        (authority
          ? await removeSelected(config, scope, selected, authority, signal, env)
          : undefined);
      const removedBytes = selected.reduce(
        (sum, copy) => sum + (copy.status === "removed" ? (copy.bytes ?? 0) : 0),
        0,
      );
      const complete =
        !error && (!authority || selected.every((copy) => copy.status === "removed"));
      return {
        stateDir,
        excludedStores: scope.excludedStores,
        dryRun: !authority,
        complete,
        ...(error ? { error } : {}),
        reclaimableBytes,
        removedBytes,
        copies,
      };
    };
    const run = async (authority?: { assertCurrent(): void }) => {
      const report = await cleanup(authority);
      if (options.json) {
        writeRuntimeJson(runtime, report);
      } else {
        runtime.log(sanitizeTerminalText("PostgreSQL recovery copies: " + stateDir));
        for (const file of report.excludedStores) {
          runtime.log(
            sanitizeTerminalText("Excluded store outside the selected state directory: " + file),
          );
        }
        for (const copy of report.copies) {
          runtime.log(
            sanitizeTerminalText(
              [
                copy.status,
                copy.captureId,
                copy.store,
                copy.ageMs === undefined ? "age unknown" : formatDurationHuman(copy.ageMs) + " ago",
                copy.bytes === undefined ? "size unknown" : copy.bytes + " bytes",
                copy.reason,
                copy.nextStep,
              ]
                .filter(Boolean)
                .join("  "),
            ),
          );
        }
        runtime.log(
          (report.dryRun
            ? "Estimated reclaimable space: " + report.reclaimableBytes
            : "Removed copies: " + report.removedBytes) + " bytes. Actual space can differ.",
        );
        if (report.error) {
          runtime.error(sanitizeTerminalText(report.error));
        }
        if (report.dryRun) {
          runtime.log(
            "Nothing removed. Legacy copies may be rollback points. Keep an independent backup. To permanently remove a reviewed copy, stop the Gateway and use --remove <capture-id> --yes.",
          );
        }
      }
      return report;
    };
    if (restore || !options.yes) {
      const report = await withArtifactPreservingStateReads(() => run());
      if (!report.complete) {
        runtime.exit(1);
      }
      return report;
    }
    await assertOpenClawStateWriteAllowedAtPath({
      databasePath: resolveOpenClawStateSqlitePath(env),
      env,
      recoverOrphanedSidecars: false,
      signal,
    });
    const result = await withDoctorSqliteMaintenanceLock({
      env,
      operation: "PostgreSQL recovery cleanup",
      run,
    });
    if (!result.complete) {
      runtime.exit(1);
    }
    return result;
  });
}
