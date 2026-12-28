import fs from "node:fs";
import { note } from "../../packages/terminal-core/src/note.js";
import { formatCliCommand } from "../cli/command-format.js";
import { scanDoctorSessionEntriesTolerant } from "../config/sessions/session-accessor.js";
import { SESSION_ENTRY_NUMERIC_FIELDS } from "../config/sessions/session-entry-numeric-snapshot.js";
import {
  hasLegacySessionEntryState,
  hasLegacySessionProviderState,
} from "../config/sessions/session-entry-state-format.js";
import { stripRuntimeOnlySessionSkillsFields } from "../config/sessions/store-entry-shape.js";
import { resolveAllAgentSessionStoreCandidateTargetsSync } from "../config/sessions/targets.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isTruthyEnvValue } from "../infra/env.js";
import { formatErrorMessage } from "../infra/errors.js";
import {
  projectExistingAgentDatabaseTargets,
  type ExistingAgentDatabaseTarget,
} from "../infra/session-sqlite-migration-readers.js";
import { isTerminalSqliteIntegrityError } from "../infra/sqlite-integrity.js";
import { resolveSqliteInspectionSignal } from "../infra/sqlite-readonly-worker-context.js";
import { SqliteSchemaMismatchError } from "../infra/sqlite-schema-issues.js";
import { isSqliteSnapshotCapacityError } from "../infra/sqlite-snapshot-capacity-error.js";
import { prepareArtifactPreservingSqliteRead } from "../infra/sqlite-snapshot-source.js";
import {
  assertExistingDatabaseIdentity,
  readDatabasePathIdentitySync,
} from "../infra/sqlite-worker-identity.js";
import { StartupMaintenanceRequiredError } from "../infra/startup-maintenance-required.js";
import { formatAgentDatabaseRecoveryCommandHint } from "../infra/state-migrations.agent-owner-guidance.js";
import { normalizeLegacySessionEntryDelivery } from "../infra/state-migrations.legacy-session-store.js";
import {
  createLegacyStateMigrationStepReceipt,
  DoctorStateMigrationRefusalError,
} from "../infra/state-migrations.messages.js";
import { AgentDatabaseMaintenanceRequiredError } from "../state/openclaw-agent-db-maintenance-authority.js";
import { OpenClawAgentDatabaseMediaMigrationRequiredError } from "../state/openclaw-agent-db-migration-required.js";
import {
  closeOpenClawAgentDatabaseByPathAsync,
  isOpenClawAgentDatabaseOpen,
} from "../state/openclaw-agent-db.js";
import { getOpenClawDatabaseMaintenanceScope } from "../state/openclaw-state-db-async-lifecycle.js";
import { runDoctorAgentDatabaseOperationAsync } from "./doctor-agent-database-operation.js";
import { backupDoctorMigrationDatabases } from "./doctor-migration-backup.js";
import type { DoctorSqliteMaintenanceAuthority } from "./doctor-sqlite-maintenance-lock.js";
import {
  rewriteDoctorSessionEntries,
  scanDoctorSessionEntryRecords,
} from "./doctor/shared/session-entry-rewrite.js";
import {
  inspectLegacyRestartTombstone,
  migrateLegacySessionEntryState,
  type SessionEntryStateRepair,
} from "./doctor/shared/session-entry-shape.js";

export type SessionDeliveryStateRepairReport = Awaited<
  ReturnType<typeof repairCanonicalSessionEntries>
>;

type CanonicalSessionRepairOptions = Omit<
  Parameters<typeof repairCanonicalSessionEntries>[0],
  "transform" | "updateDeliveryProjection"
>;

export function repairCanonicalSessionDeliveryStates(params: CanonicalSessionRepairOptions) {
  return repairCanonicalSessionEntries({
    ...params,
    transform: normalizeLegacySessionEntryDelivery,
    updateDeliveryProjection: true,
  });
}

export function repairCanonicalSessionResolvedSkills(params: CanonicalSessionRepairOptions) {
  return repairCanonicalSessionEntries({
    ...params,
    transform: stripRuntimeOnlySessionSkillsFields,
    updateDeliveryProjection: false,
  });
}

type SessionEntryRepairParams = {
  cfg: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  targets?: readonly ExistingAgentDatabaseTarget[];
  registeredDatabases?: readonly { agentId: string; path: string }[];
  excludedDatabasePaths?: ReadonlySet<string>;
  integrityCheck?: "quick" | "full";
  transform: (entry: SessionEntry, sessionKey: string, phase: "scan" | "repair") => SessionEntry;
  updateDeliveryProjection: boolean;
};

type PreparedSessionEntryRepairParams =
  | (SessionEntryRepairParams & { source: "canonical" })
  | (Omit<SessionEntryRepairParams, "transform"> & {
      source: "raw";
      rawNeedsRepair: (entry: Record<string, unknown>, sessionKey: string) => boolean;
      rawTransform: (
        entry: Record<string, unknown>,
        sessionKey: string,
        updatedAt: number,
      ) => SessionEntryStateRepair;
      deferSchemaRepair?: boolean;
      deferToMediaPreparation?: boolean;
    });

type AgentDatabaseFailureContext = {
  agentId: string;
  sqlitePath: string;
  env: NodeJS.ProcessEnv;
};

const agentDatabaseFailureContexts = new WeakMap<object, AgentDatabaseFailureContext>();

function rememberAgentDatabaseFailure(error: unknown, context: AgentDatabaseFailureContext): void {
  if (error !== null && (typeof error === "object" || typeof error === "function")) {
    agentDatabaseFailureContexts.set(error, context);
  }
}

function readAgentDatabaseFailureContext(error: unknown): AgentDatabaseFailureContext | undefined {
  return error !== null && (typeof error === "object" || typeof error === "function")
    ? agentDatabaseFailureContexts.get(error)
    : undefined;
}

function isConfirmedEmptyFile(pathname: string): boolean {
  try {
    const stat = fs.lstatSync(pathname);
    return stat.isFile() && stat.size === 0;
  } catch {
    return false;
  }
}

function formatSessionEntryRecoveryNotice(error: unknown, message: string): string | undefined {
  const context = readAgentDatabaseFailureContext(error);
  if (!context || message.includes("--session-sqlite recover")) {
    return undefined;
  }
  return formatAgentDatabaseRecoveryCommandHint(context.agentId, error, {
    env: context.env,
    confirmedEmpty: isConfirmedEmptyFile(context.sqlitePath),
  });
}

async function prepareSessionEntryRepairs(params: PreparedSessionEntryRepairParams) {
  const signal = resolveSqliteInspectionSignal();
  const targets = (
    params.targets ??
    projectExistingAgentDatabaseTargets(
      resolveAllAgentSessionStoreCandidateTargetsSync(params.cfg, {
        env: params.env,
        ...(params.registeredDatabases ? { registeredDatabases: params.registeredDatabases } : {}),
      }),
      params.env,
      params.cfg,
    )
  ).filter((target) => !params.excludedDatabasePaths?.has(target.sqlitePath));
  const inspectedTargets: Array<ExistingAgentDatabaseTarget & { canonicalPath: string }> = [];
  const pending: Array<{
    target: ExistingAgentDatabaseTarget;
    scope: { agentId: string; env: NodeJS.ProcessEnv; storePath: string };
    sessionKeys: string[];
    identity: ReturnType<typeof readDatabasePathIdentitySync>;
  }> = [];
  const deferredWarnings: string[] = [];
  for (const target of targets) {
    signal?.throwIfAborted();
    const sessionKeys: string[] = [];
    const scope = { agentId: target.agentId, env: params.env, storePath: target.sqlitePath };
    const scan = async () => {
      const identity = readDatabasePathIdentitySync(target.sqlitePath);
      if (isConfirmedEmptyFile(target.sqlitePath)) {
        throw new Error("SQLite agent database is empty (0 bytes)");
      }
      if (params.source === "raw") {
        await scanDoctorSessionEntryRecords(
          scope,
          ({ entry, sessionKey }) => {
            if (params.rawNeedsRepair(entry, sessionKey)) {
              sessionKeys.push(sessionKey);
            }
          },
          identity,
        );
      } else {
        await prepareArtifactPreservingSqliteRead(target.sqlitePath, signal);
        scanDoctorSessionEntriesTolerant(
          scope,
          ({ entry, recoveredFromProjections, sessionKey }) => {
            if (
              !recoveredFromProjections &&
              params.transform(entry, sessionKey, "scan") !== entry
            ) {
              sessionKeys.push(sessionKey);
            }
          },
        );
      }
      assertExistingDatabaseIdentity(target.sqlitePath, identity.key, identity.birthtime);
      return { target, scope, sessionKeys, identity };
    };
    try {
      const operation =
        params.source === "raw"
          ? { ok: true, value: await scan() }
          : await runDoctorAgentDatabaseOperationAsync({
              agentId: target.agentId,
              path: target.sqlitePath,
              run: scan,
            });
      signal?.throwIfAborted();
      if (!operation.ok) {
        continue;
      }
      inspectedTargets.push({
        ...target,
        canonicalPath: operation.value.identity.canonicalPath,
      });
      if (sessionKeys.length > 0) {
        pending.push(operation.value);
      }
    } catch (error) {
      signal?.throwIfAborted();
      if (
        params.source === "raw" &&
        (params.deferToMediaPreparation ||
          (params.deferSchemaRepair &&
            (error instanceof SqliteSchemaMismatchError ||
              (error instanceof Error && isTerminalSqliteIntegrityError(error)) ||
              (error instanceof StartupMaintenanceRequiredError &&
                error.kind === "state-migrations") ||
              error instanceof AgentDatabaseMaintenanceRequiredError ||
              error instanceof OpenClawAgentDatabaseMediaMigrationRequiredError)))
      ) {
        const owner = params.deferToMediaPreparation
          ? "media database preparation"
          : "database schema repair";
        note(
          `- Session entry inspection awaits ${owner}: ${formatErrorMessage(error)}`,
          "Session SQLite",
        );
        continue;
      }
      if (
        params.source === "raw" &&
        isTruthyEnvValue(process.env.OPENCLAW_UPDATE_IN_PROGRESS) &&
        isSqliteSnapshotCapacityError(error)
      ) {
        const warning = `Session entry state inspection deferred for agent ${target.agentId}: ${formatErrorMessage(error)}. Free temporary snapshot space, then run ${formatCliCommand("openclaw doctor --fix")} after the update.`;
        note(warning, "Doctor warning");
        deferredWarnings.push(warning);
        continue;
      }
      rememberAgentDatabaseFailure(error, {
        agentId: target.agentId,
        sqlitePath: target.sqlitePath,
        env: params.env,
      });
      throw error;
    }
  }
  return {
    targets,
    inspectedTargets,
    pending,
    deferredWarnings,
    found: pending.reduce((count, item) => count + item.sessionKeys.length, 0),
    scannedStores: targets.length,
    async apply(assertCurrent?: (target: ExistingAgentDatabaseTarget) => void): Promise<number> {
      let repaired = 0;
      for (const { target, scope, sessionKeys, identity } of pending) {
        const wasOpen = isOpenClawAgentDatabaseOpen(target.sqlitePath);
        try {
          repaired += rewriteDoctorSessionEntries({
            scope,
            sessionKeys,
            integrityCheck: params.integrityCheck,
            ...(params.source === "raw"
              ? { rawTransform: params.rawTransform }
              : {
                  transform: (entry: SessionEntry, sessionKey: string) =>
                    params.transform(entry, sessionKey, "repair"),
                }),
            expectedIdentity: identity,
            updateDeliveryProjection: params.updateDeliveryProjection,
            ...(assertCurrent ? { assertCurrent: () => assertCurrent(target) } : {}),
          });
        } catch (error) {
          rememberAgentDatabaseFailure(error, {
            agentId: target.agentId,
            sqlitePath: target.sqlitePath,
            env: params.env,
          });
          throw error;
        } finally {
          if (!wasOpen) {
            await closeOpenClawAgentDatabaseByPathAsync(target.sqlitePath);
          }
        }
      }
      return repaired;
    },
  };
}

export async function repairCanonicalSessionEntries(
  params: SessionEntryRepairParams & { apply: boolean; assertCurrent?: () => void },
) {
  params.assertCurrent?.();
  const plan = await prepareSessionEntryRepairs({ ...params, source: "canonical" });
  return {
    found: plan.found,
    repaired: params.apply ? await plan.apply(params.assertCurrent) : 0,
    scannedStores: plan.scannedStores,
  };
}

function needsLegacySessionEntryRepair(entry: Record<string, unknown>): boolean {
  return (
    hasLegacySessionEntryState(entry) ||
    inspectLegacyRestartTombstone(entry)?.retire ||
    SESSION_ENTRY_NUMERIC_FIELDS.some((field) => typeof entry[field] === "string")
  );
}

export async function repairLegacySessionEntryStates(params: {
  apply: boolean;
  cfg: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  authority?: DoctorSqliteMaintenanceAuthority;
  targets?: readonly ExistingAgentDatabaseTarget[];
  registeredDatabases?: readonly { agentId: string; path: string }[];
  excludedDatabasePaths?: ReadonlySet<string>;
  deferSchemaRepair?: boolean;
  deferToMediaPreparation?: boolean;
  integrityCheck?: "quick" | "full";
  onInspectedTargets?: (
    targets: readonly (ExistingAgentDatabaseTarget & { canonicalPath: string })[],
  ) => void;
}): Promise<SessionDeliveryStateRepairReport & { warnings?: string[] }> {
  try {
    let repairedIsoEndedAt = 0;
    const recoveredTombstones = new Map<string, string>();
    const retainedWarnings = new Map<string, string>();
    const reportRetained = () => {
      for (const [sessionKey, warning] of retainedWarnings) {
        note(`${sessionKey}: ${warning}`, "Session recovery warning");
      }
    };
    const plan = await prepareSessionEntryRepairs({
      ...params,
      source: "raw",
      rawNeedsRepair: (entry, sessionKey) => {
        const tombstone = inspectLegacyRestartTombstone(entry);
        if (tombstone && !tombstone.retire) {
          retainedWarnings.set(sessionKey, tombstone.warning);
        }
        return needsLegacySessionEntryRepair(entry);
      },
      rawTransform: (entry, sessionKey, updatedAt) => {
        if (!needsLegacySessionEntryRepair(entry)) {
          return { entry };
        }
        const next = migrateLegacySessionEntryState(entry, updatedAt);
        if (next.repairedIsoEndedAt) {
          repairedIsoEndedAt += 1;
        }
        const tombstone = inspectLegacyRestartTombstone(entry);
        retainedWarnings.delete(sessionKey);
        if (tombstone?.retire) {
          recoveredTombstones.set(
            sessionKey,
            tombstone.doctorOnly
              ? `${sessionKey}: ${tombstone.warning}`
              : `Recovered legacy restart tombstone for ${sessionKey}; obsolete claims and pending delivery retired (original state backed up).`,
          );
        } else if (tombstone) {
          retainedWarnings.set(sessionKey, tombstone.warning);
        }
        return {
          ...next,
          entry: hasLegacySessionProviderState(entry)
            ? normalizeLegacySessionEntryDelivery(next.entry)
            : next.entry,
        };
      },
      updateDeliveryProjection: true,
    });
    const report = {
      found: plan.found,
      repaired: 0,
      scannedStores: plan.scannedStores,
      ...(plan.deferredWarnings.length > 0 ? { warnings: plan.deferredWarnings } : {}),
    };
    if (!params.apply || plan.found === 0) {
      reportRetained();
      params.onInspectedTargets?.(plan.inspectedTargets);
      return report;
    }
    const runWithAuthority = async (authority: DoctorSqliteMaintenanceAuthority) => {
      const identities = new Map(plan.pending.map(({ target, identity }) => [target, identity]));
      const assertTargetCurrent = (target: ExistingAgentDatabaseTarget) => {
        authority.assertCurrent();
        const identity = identities.get(target)!;
        assertExistingDatabaseIdentity(target.sqlitePath, identity.key, identity.birthtime);
      };
      const assertCurrent = () => {
        for (const target of identities.keys()) {
          assertTargetCurrent(target);
        }
      };
      assertCurrent();
      const pendingDatabasePaths = plan.pending.map(({ target }) => target.sqlitePath);
      const databasePaths = (
        params.deferToMediaPreparation ? plan.inspectedTargets : plan.targets
      ).map((target) => target.sqlitePath);
      const backup = await backupDoctorMigrationDatabases({
        env: params.env,
        pendingDatabasePaths,
        databasePaths,
        sqliteAuthority: { assertCurrent },
      });
      assertCurrent();
      note(backup.changes.map((change) => `- ${change}`).join("\n"), "Session SQLite backups");
      for (const warning of backup.warnings) {
        note(warning, "Doctor warning");
      }
      report.repaired = await plan.apply(assertTargetCurrent);
      if (repairedIsoEndedAt > 0) {
        note(
          `Normalized ISO-8601 endedAt timestamps for ${repairedIsoEndedAt} durable session row(s).`,
          "Session recovery warning",
        );
      }
      reportRetained();
      for (const warning of recoveredTombstones.values()) {
        note(warning, "Session recovery warning");
      }
      params.onInspectedTargets?.(plan.inspectedTargets);
      note(
        `- Canonicalized entry state for ${report.repaired} durable session row(s).`,
        "Session SQLite",
      );
      return report;
    };
    const maintenance = getOpenClawDatabaseMaintenanceScope();
    const authority =
      params.authority ??
      (maintenance?.ownsSchemaMaintenance
        ? { assertCurrent: () => maintenance.assertAdmission() }
        : undefined);
    if (authority) {
      return await runWithAuthority(authority);
    }
    const { withDoctorSqliteMaintenanceLock } = await import("./doctor-sqlite-maintenance-lock.js");
    return await withDoctorSqliteMaintenanceLock({
      env: params.env,
      operation: "session entry state repair",
      run: runWithAuthority,
    });
  } catch (error) {
    const endpoints = [{ kind: "owner" as const, id: "session-entry-state" }];
    // Keep the raw diagnostic in the warning (bounded failure facts) and carry only the
    // generated recovery guidance in a separate sanitized notice, as media migration does.
    const warning = formatErrorMessage(error);
    const notice = formatSessionEntryRecoveryNotice(error, warning);
    throw new DoctorStateMigrationRefusalError([
      createLegacyStateMigrationStepReceipt(
        {
          id: "session-entry-state",
          phase: "final",
          source: endpoints,
          target: endpoints,
          requiredness: "required",
          reversibility: "checkpoint-required",
        },
        {
          changes: [],
          warnings: [warning],
          // Recovery commands must survive the persisted failure facts' 200-character limit.
          ...(notice ? { notices: [notice] } : {}),
        },
      ),
    ]);
  }
}
