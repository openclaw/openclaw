import fs from "node:fs/promises";
import path from "node:path";
import { walkDirectory } from "@openclaw/fs-safe/walk";
import { note } from "../../packages/terminal-core/src/note.js";
import { repairAcpSessionMetaKeysForDoctor } from "../acp/runtime/session-meta-doctor.js";
import { resolveAgentSessionDirs } from "../agents/session-dirs.js";
import { formatCliCommand } from "../cli/command-format.js";
import { resolveStateDir } from "../config/paths.js";
import { getRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import {
  normalizeLegacyOpenAICodexTranscriptMetadata,
  selectActivePath,
  hasBrokenPromptRewriteBranch,
  type TranscriptEntry,
} from "../config/sessions/legacy-transcript-repair.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { HealthFinding, HealthRepairEffect } from "../flows/health-checks.js";
import { formatErrorMessage } from "../infra/errors.js";
import { isHistoricalSessionSqliteMigrationIssue } from "../infra/session-sqlite-migration-issues.js";
import type { SessionSqliteMigrationTargetInput } from "../infra/session-sqlite-migration-manifest.js";
import { listExistingAgentDatabaseTargets } from "../infra/session-sqlite-migration-readers.js";
import { createLegacyStateMigrationStepReceipt } from "../infra/state-migrations.messages.js";
import { runPostSessionPluginDoctorStateRepairs } from "../infra/state-migrations.plugin-doctor.js";
import type {
  LegacyStateMigrationInvocationPurpose,
  LegacyStateMigrationStepReceipt,
  MigrationMessages,
  PreparedPostSessionPluginMigration,
} from "../infra/state-migrations.types.js";
import { repairCanonicalSessionKeys } from "./doctor-session-canonical-keys.js";
import { repairLegacyDashboardChatTypes } from "./doctor-session-dashboard-chat-type.js";
import {
  repairCanonicalSessionDeliveryStates,
  repairLegacySessionEntryStates,
  repairCanonicalSessionResolvedSkills,
} from "./doctor-session-delivery-state.js";
import { repairLegacySessionExecPolicy } from "./doctor-session-exec-policy.js";
import { repairReservedIncognitoSessionKeys } from "./doctor-session-incognito-key-repair.js";
import {
  isInformationalMissingSessionIndex,
  type DoctorSessionSqliteReport,
} from "./doctor-session-sqlite-types.js";
import {
  collectSessionSqliteMigrationFindings,
  formatSessionSqliteMigrationWarnings,
} from "./doctor-session-sqlite-warnings.js";
import { repairStaleInvalidEntryWindows } from "./doctor-session-stale-windows.js";
import { repairLegacySessionTitles } from "./doctor-session-title-repair.js";
import { repairLegacySessionWorktreeWorkspaces } from "./doctor-session-worktree-workspace.js";
import {
  DoctorSqliteMaintenanceLockUnavailableError,
  withDoctorSqliteMaintenanceLock,
  type DoctorSqliteMaintenanceAuthority,
} from "./doctor-sqlite-maintenance-lock.js";

const SESSION_TRANSCRIPTS_CHECK_ID = "core/doctor/session-transcripts";

type SessionTranscriptHealthIssue = {
  filePath: string;
  broken: boolean;
  originalEntries: number;
  activeEntries: number;
  legacyOpenAICodexEntries: number;
  reason?: string;
  deferred?: boolean;
};

function parseTranscriptEntries(raw: string): TranscriptEntry[] {
  const entries: TranscriptEntry[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) {
      continue;
    }
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        entries.push(parsed as TranscriptEntry);
      }
    } catch {
      return [];
    }
  }
  return entries;
}

async function inspectSessionTranscriptFile(
  filePath: string,
): Promise<SessionTranscriptHealthIssue> {
  const result: SessionTranscriptHealthIssue = {
    filePath,
    broken: false,
    originalEntries: 0,
    activeEntries: 0,
    legacyOpenAICodexEntries: 0,
  };
  try {
    if ((await fs.stat(filePath)).size > 1024 * 1024) {
      result.deferred = true;
      result.reason = "Detailed branch/provider classification deferred to offline staged import.";
      return result;
    }
    const raw = await fs.readFile(filePath, "utf-8");
    const entries = parseTranscriptEntries(raw);
    result.originalEntries = entries.length;
    result.legacyOpenAICodexEntries = normalizeLegacyOpenAICodexTranscriptMetadata(entries);
    const activePath = selectActivePath(entries);
    result.activeEntries = activePath?.entries.length ?? 0;
    const brokenBranch = activePath
      ? hasBrokenPromptRewriteBranch(entries, activePath.entries)
      : false;
    result.broken = brokenBranch || result.legacyOpenAICodexEntries > 0;
  } catch {}
  return result;
}

async function listSessionTranscriptFiles(sessionDirs: string[]): Promise<string[]> {
  const files: string[] = [];
  for (const sessionsDir of sessionDirs) {
    const { entries } = await walkDirectory(sessionsDir, {
      maxDepth: 1,
      include: (entry) => entry.kind === "file" && entry.name.endsWith(".jsonl"),
    });
    for (const entry of entries) {
      files.push(path.join(sessionsDir, entry.name));
    }
  }
  return files.toSorted((a, b) => a.localeCompare(b));
}

export async function detectSessionTranscriptHealthIssues(): Promise<
  SessionTranscriptHealthIssue[]
> {
  let sessionDirs: string[];
  try {
    sessionDirs = await resolveAgentSessionDirs(resolveStateDir(process.env));
  } catch {
    return [];
  }

  const files = await listSessionTranscriptFiles(sessionDirs);
  const issues: SessionTranscriptHealthIssue[] = [];
  for (const filePath of files) {
    const result = await inspectSessionTranscriptFile(filePath);
    if (result.broken || result.deferred) {
      issues.push(result);
    }
  }
  return issues;
}

export function sessionTranscriptIssueToHealthFinding(
  issue: SessionTranscriptHealthIssue,
): HealthFinding {
  const metadata =
    issue.legacyOpenAICodexEntries > 0
      ? ` ${issue.legacyOpenAICodexEntries} legacy OpenAI Codex metadata entr${
          issue.legacyOpenAICodexEntries === 1 ? "y" : "ies"
        }`
      : "";
  return {
    checkId: SESSION_TRANSCRIPTS_CHECK_ID,
    severity: "info",
    message: issue.deferred
      ? issue.reason!
      : `Session transcript has legacy branch or provider metadata that can be cleaned up.${metadata}`,
    path: issue.filePath,
    fixHint:
      "Run `openclaw doctor --fix` to repair legacy transcripts during their staged import into SQLite.",
  };
}

export function sessionTranscriptIssueToRepairEffect(
  issue: SessionTranscriptHealthIssue,
): HealthRepairEffect {
  return {
    kind: "file",
    action: "would-rewrite-session-transcript",
    target: issue.filePath,
    dryRunSafe: false,
  };
}

export async function noteSessionTranscriptHealth(options?: {
  cfg?: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  shouldRepair?: boolean;
  invocationPurpose?: LegacyStateMigrationInvocationPurpose;
  integrityCheck?: "quick" | "full";
  startupImport?: {
    needsVerification: (target: SessionSqliteMigrationTargetInput) => boolean;
    defer: (
      targets: readonly SessionSqliteMigrationTargetInput[],
      unverified: readonly SessionSqliteMigrationTargetInput[],
      run: (
        targets: readonly SessionSqliteMigrationTargetInput[],
        authority: DoctorSqliteMaintenanceAuthority,
      ) => Promise<DoctorSessionSqliteReport>,
      settle: (
        reports: readonly DoctorSessionSqliteReport[],
        authority: DoctorSqliteMaintenanceAuthority,
      ) => Promise<void>,
    ) => void;
  };
  postSessionPluginMigration?: PreparedPostSessionPluginMigration;
  postSessionPluginMigrationPlanBound?: boolean;
  onStepReceipt?: (receipt: LegacyStateMigrationStepReceipt) => void;
  onChanges?: (changes: readonly string[]) => void;
  onWarnings?: (warnings: readonly string[]) => void;
  onFindings?: (findings: readonly import("../flows/health-checks.js").HealthFinding[]) => void;
}): Promise<LegacyStateMigrationStepReceipt | undefined> {
  const params = {
    ...options,
    env: options?.env ?? process.env,
    shouldRepair: options?.shouldRepair === true,
  };
  const { hasRetainedDoctorSessionSources, runDoctorSessionSqlite } =
    await import("./doctor-session-sqlite.js");
  let postSessionPluginReceipt: LegacyStateMigrationStepReceipt | undefined;
  const recordPostSessionRefusal = (refusal: { code: string; message: string }) => {
    if (!params.postSessionPluginMigration || postSessionPluginReceipt) {
      return postSessionPluginReceipt;
    }
    postSessionPluginReceipt = createLegacyStateMigrationStepReceipt(
      { ...params.postSessionPluginMigration.step, refusal },
      { changes: [], warnings: [refusal.message] },
    );
    params.onStepReceipt?.(postSessionPluginReceipt);
    return postSessionPluginReceipt;
  };
  const publishChanges = (changes: readonly string[]) => {
    if (params.shouldRepair && changes.length > 0) {
      params.onChanges?.(changes);
    }
  };
  const publishWarnings = (warnings: readonly string[]) => {
    if (warnings.length > 0) {
      params.onWarnings?.(warnings);
    }
  };
  const repairSessionRows = async (
    previewTargets: ReturnType<typeof listExistingAgentDatabaseTargets> | undefined,
    maintenanceAuthority?: DoctorSqliteMaintenanceAuthority,
  ) => {
    const { migrateLegacyMainSessionKeys } =
      await import("../config/sessions/legacy-main-session-migration.js");
    const legacyMainSessionResult = await migrateLegacyMainSessionKeys({
      cfg: params.cfg ?? {},
      env: params.env,
      mode: params.shouldRepair ? "doctor-fix" : "detect",
    });
    publishChanges(legacyMainSessionResult.changes);
    publishWarnings(legacyMainSessionResult.warnings);
    const repairParams = {
      apply: params.shouldRepair,
      cfg: params.cfg ?? {},
      env: params.env,
      integrityCheck: params.integrityCheck,
    };
    const canonicalKeyReport = await repairCanonicalSessionKeys(repairParams);
    publishChanges(
      canonicalKeyReport.repairedGroups > 0
        ? [`Canonicalized session-key group(s): ${canonicalKeyReport.repairedGroups}.`]
        : [],
    );
    const rowRepairParams = {
      ...repairParams,
      targets: previewTargets ?? listExistingAgentDatabaseTargets(repairParams.cfg, params.env),
    };
    const resolvedSkillsReport = await repairCanonicalSessionResolvedSkills(rowRepairParams);
    publishWarnings(resolvedSkillsReport.warnings ?? []);
    publishChanges(
      resolvedSkillsReport.repaired > 0
        ? [
            `Stripped runtime-only skills from durable session row(s): ${resolvedSkillsReport.repaired}.`,
          ]
        : [],
    );
    const reservedKeyReport = await repairReservedIncognitoSessionKeys(rowRepairParams);
    publishWarnings(reservedKeyReport.warnings ?? []);
    publishChanges(
      reservedKeyReport.repaired > 0
        ? [`Renamed reserved incognito session key(s): ${reservedKeyReport.repaired}.`]
        : [],
    );
    const deliveryReport = await repairCanonicalSessionDeliveryStates(rowRepairParams);
    publishWarnings(deliveryReport.warnings ?? []);
    publishChanges(
      deliveryReport.repaired > 0
        ? [`Canonicalized delivery state for durable session row(s): ${deliveryReport.repaired}.`]
        : [],
    );
    const execPolicyReport = await repairLegacySessionExecPolicy(rowRepairParams);
    publishWarnings(execPolicyReport.warnings ?? []);
    publishChanges(
      execPolicyReport.repaired > 0
        ? [`Retired legacy exec policy from durable session row(s): ${execPolicyReport.repaired}.`]
        : [],
    );
    const dashboardReport = await repairLegacyDashboardChatTypes(rowRepairParams);
    publishWarnings(dashboardReport.warnings ?? []);
    publishChanges(
      dashboardReport.repaired > 0
        ? [`Recorded direct chat type for dashboard session(s): ${dashboardReport.repaired}.`]
        : [],
    );
    const staleWindowReport = await repairStaleInvalidEntryWindows(rowRepairParams);
    publishChanges(
      staleWindowReport.repaired > 0
        ? [
            `Ended running session window(s) for deleted session entries: ${staleWindowReport.repaired}.`,
          ]
        : [],
    );
    const acpKeyReport = await repairAcpSessionMetaKeysForDoctor({
      ...rowRepairParams,
      authority: maintenanceAuthority,
      integrityCheck: params.integrityCheck,
    });
    publishWarnings(acpKeyReport.warnings);
    publishChanges(
      acpKeyReport.repaired > 0 ? [`Repaired ACP metadata key(s): ${acpKeyReport.repaired}.`] : [],
    );
    const titleReport = await repairLegacySessionTitles({
      ...rowRepairParams,
      authority: maintenanceAuthority,
    });
    publishWarnings(titleReport.warnings);
    publishChanges(
      titleReport.repaired > 0
        ? [`Repaired missing session title(s): ${titleReport.repaired}.`]
        : [],
    );
    const worktreeWorkspaceReport = await repairLegacySessionWorktreeWorkspaces({
      ...rowRepairParams,
      apply:
        params.shouldRepair && (!legacyMainSessionResult.armed || legacyMainSessionResult.complete),
    });
    publishWarnings(worktreeWorkspaceReport.warnings);
    publishChanges(
      worktreeWorkspaceReport.repaired > 0
        ? [
            `Repaired workspace metadata for managed-worktree session(s): ${worktreeWorkspaceReport.repaired}.`,
          ]
        : [],
    );
    return {
      legacyMainSessionResult,
      canonicalKeyReport,
      resolvedSkillsReport,
      reservedKeyReport,
      deliveryReport,
      acpKeyReport,
      titleReport,
      worktreeWorkspaceReport,
    };
  };
  const importSessions = async (
    authority?: DoctorSqliteMaintenanceAuthority,
    selectStartupTargets?: Parameters<typeof runDoctorSessionSqlite>[0]["selectStartupTargets"],
    cfg = params.cfg,
  ) => {
    const report = await runDoctorSessionSqlite(
      {
        allAgents: true,
        ...(cfg ? { cfg } : {}),
        env: params.env,
        mode: params.shouldRepair ? "import" : "dry-run",
        ...(params.invocationPurpose ? { invocationPurpose: params.invocationPurpose } : {}),
        integrityCheck: params.integrityCheck,
        selectStartupTargets,
      },
      authority,
    );
    publishChanges([
      ...(report.totals.importedEntries > 0
        ? [`Imported ${report.totals.importedEntries} legacy session entry(ies) into SQLite.`]
        : []),
      ...((report.totals.archivedLegacyStoreFiles ?? 0) > 0
        ? [
            `Archived ${report.totals.archivedLegacyStoreFiles} migrated legacy session index file(s).`,
          ]
        : []),
      ...(report.totals.archivedTranscriptFiles > 0
        ? [`Archived ${report.totals.archivedTranscriptFiles} migrated session transcript file(s).`]
        : []),
    ]);
    return report;
  };
  const settlePlugins = async (
    reports: readonly DoctorSessionSqliteReport[],
    maintenanceAuthority?: DoctorSqliteMaintenanceAuthority,
    deferred = false,
    cfg = params.cfg,
  ) => {
    if (params.postSessionPluginMigrationPlanBound && !params.postSessionPluginMigration) {
      return;
    }
    if (params.postSessionPluginMigration?.step.requiredness === "not-required") {
      postSessionPluginReceipt = createLegacyStateMigrationStepReceipt(
        params.postSessionPluginMigration.step,
        { changes: [], warnings: [] },
      );
      if (!deferred) {
        params.onStepReceipt?.(postSessionPluginReceipt);
      }
      return;
    }
    if (!params.shouldRepair && params.postSessionPluginMigration) {
      recordPostSessionRefusal({
        code: "repair-not-authorized",
        message: "Post-session plugin repair was planned but Doctor repair was not authorized.",
      });
      return;
    }
    let pluginRepair: MigrationMessages;
    let receiptStep = params.postSessionPluginMigration?.step;
    try {
      pluginRepair = await runPostSessionPluginDoctorStateRepairs({
        config: cfg ?? {},
        env: params.env,
        maintenanceAuthority,
        ...(deferred ? { inspectBeforeMaintenance: true } : {}),
        ...(maintenanceAuthority &&
        reports.some((report) => hasRetainedDoctorSessionSources(report))
          ? {
              beforeCompletion: async (
                completedPluginIds: readonly string[],
                assertCurrent: () => void,
              ) => {
                const { settleRetainedDoctorSessionSources } =
                  await import("./doctor-session-sqlite.js");
                for (const report of reports) {
                  await settleRetainedDoctorSessionSources(
                    report,
                    completedPluginIds,
                    maintenanceAuthority,
                    assertCurrent,
                  );
                }
              },
            }
          : {}),
        ...(params.postSessionPluginMigration
          ? {
              plannedActions: params.postSessionPluginMigration.plannedActions,
              inventory: params.postSessionPluginMigration.inventory,
            }
          : {}),
      });
    } catch (error) {
      const message = `Plugin session repair failed before the planned step completed: ${String(error)}`;
      pluginRepair = { changes: [], warnings: [message] };
      if (receiptStep) {
        receiptStep = { ...receiptStep, refusal: { code: "step-threw", message } };
      }
    }
    if (receiptStep) {
      postSessionPluginReceipt = createLegacyStateMigrationStepReceipt(receiptStep, pluginRepair);
      if (!deferred) {
        params.onStepReceipt?.(postSessionPluginReceipt);
      }
    }
    publishChanges(pluginRepair.changes);
    publishWarnings(pluginRepair.warnings);
    const pluginMessages = [...pluginRepair.changes, ...pluginRepair.warnings];
    if (pluginMessages.length > 0) {
      note(pluginMessages.join("\n"), "Plugin session repair");
    }
  };
  const captureDeferredConfig = (authority: DoctorSqliteMaintenanceAuthority) => {
    const runtimeConfig = getRuntimeConfigSnapshot();
    return {
      cfg: runtimeConfig ?? params.cfg,
      authority: {
        assertCurrent() {
          authority.assertCurrent();
          if (getRuntimeConfigSnapshot() !== runtimeConfig) {
            throw new Error("Gateway configuration changed during legacy session import");
          }
        },
      },
    };
  };
  const runSessionSqlite = async (maintenanceAuthority?: DoctorSqliteMaintenanceAuthority) => {
    const previewTargets = params.shouldRepair
      ? undefined
      : listExistingAgentDatabaseTargets(params.cfg ?? {}, params.env);
    if (!params.shouldRepair) {
      const entryStateReport = await repairLegacySessionEntryStates({
        apply: false,
        cfg: params.cfg ?? {},
        env: params.env,
        targets: previewTargets,
      });
      if (entryStateReport.found > 0) {
        return { entryStateReport };
      }
    }
    const startupImport = params.startupImport;
    let deferred: readonly SessionSqliteMigrationTargetInput[] = [];
    let unverified: readonly SessionSqliteMigrationTargetInput[] = [];
    const report = await importSessions(
      maintenanceAuthority,
      startupImport &&
        ((targets) => {
          unverified = targets.filter(startupImport.needsVerification);
          const waiting = new Set(unverified.map(({ storePath }) => path.dirname(storePath)));
          deferred = targets.filter(({ storePath }) => waiting.has(path.dirname(storePath)));
          return targets.filter(({ storePath }) => !waiting.has(path.dirname(storePath)));
        }),
    );
    const repairs =
      params.invocationPurpose === "startup"
        ? undefined
        : await repairSessionRows(previewTargets, maintenanceAuthority);
    if (startupImport && deferred.length > 0) {
      startupImport.defer(
        deferred,
        unverified,
        async (group, authority) => {
          const captured = captureDeferredConfig(authority);
          const selected = await importSessions(
            captured.authority,
            (targets) => {
              const matches = targets.filter((target) =>
                group.some(
                  (pending) =>
                    target.agentId === pending.agentId &&
                    target.sqlitePath === pending.sqlitePath &&
                    target.storePath === pending.storePath,
                ),
              );
              if (matches.length !== group.length) {
                throw new Error("Legacy session import targets changed during verification");
              }
              return matches;
            },
            captured.cfg,
          );
          noteSessionSqliteReport(selected, params);
          return selected;
        },
        async (reports, authority) => {
          const captured = captureDeferredConfig(authority);
          const { assertRetainedDoctorSessionTargetsCurrent } =
            await import("./doctor-session-sqlite.js");
          captured.authority.assertCurrent();
          const imported = [report, ...reports];
          assertRetainedDoctorSessionTargetsCurrent(imported, captured.cfg ?? {}, params.env);
          await settlePlugins(imported, captured.authority, true, captured.cfg);
        },
      );
    } else {
      await settlePlugins([report], maintenanceAuthority);
    }
    return { entryStateReport: undefined, report, repairs };
  };
  let result: Awaited<ReturnType<typeof runSessionSqlite>>;
  try {
    result = params.shouldRepair
      ? await withDoctorSqliteMaintenanceLock({
          env: params.env,
          operation: "session SQLite import",
          run: runSessionSqlite,
        })
      : await runSessionSqlite();
  } catch (error) {
    if (!(error instanceof DoctorSqliteMaintenanceLockUnavailableError)) {
      recordPostSessionRefusal({
        code: "blocked-by-session-repair-failure",
        message: formatErrorMessage(error),
      });
      throw error;
    }
    const failure = formatErrorMessage(error);
    note(
      `- Skipped: ${failure} Then run "${formatCliCommand("openclaw doctor --fix", params.env)}" for session-store maintenance.`,
      "Session SQLite",
    );
    params.onWarnings?.([failure]);
    recordPostSessionRefusal({
      code: "sqlite-maintenance-unavailable",
      message: failure,
    });
    return postSessionPluginReceipt;
  }
  if (result.entryStateReport) {
    note(
      `- Found ${result.entryStateReport.found} durable session row(s) with legacy pending-delivery, fallback, or memory-flush state. Run "openclaw doctor --fix" before further session inspection.`,
      "Session SQLite",
    );
    return postSessionPluginReceipt;
  }
  if (!result.repairs) {
    noteSessionSqliteReport(result.report, params);
    return postSessionPluginReceipt;
  }
  const orphanStores = result.report.targets.filter((target) => target.sqliteEntries > 0);
  if (orphanStores.length > 0) {
    const { reconcileSubagentArchivePage } =
      await import("../config/sessions/session-subagent-archive.js");
    let unresolved = 0;
    let incomplete = 0;
    const failureExamples: string[] = [];
    const examples: string[] = [];
    for (const { agentId, sqlitePath } of orphanStores) {
      let afterSessionKey: string | undefined;
      try {
        do {
          const page = await reconcileSubagentArchivePage({
            cfg: params.cfg ?? {},
            store: { agentId, storePath: sqlitePath },
            env: params.env,
            afterSessionKey,
            reportOnly: true,
          });
          afterSessionKey = page.nextSessionKey;
          unresolved += page.unresolved;
          examples.push(...page.samples.slice(0, 5 - examples.length));
        } while (afterSessionKey !== undefined);
      } catch (error) {
        incomplete += 1;
        if (failureExamples.length < 5) {
          failureExamples.push(`- ${agentId}: ${formatErrorMessage(error)}`);
        }
      }
    }
    if (unresolved > 0 || incomplete > 0) {
      const warnings = [
        ...(unresolved > 0
          ? [
              "Found " +
                unresolved +
                " active subagent session(s) without a stored parent. Doctor did not change them.",
              ...examples.map((key) => "- " + key),
            ]
          : []),
        ...(incomplete > 0
          ? [
              `Could not complete the subagent parent check for ${incomplete} store(s). Doctor did not change unchecked sessions.`,
              ...failureExamples,
              `Check that the affected session stores are accessible, then rerun "${formatCliCommand("openclaw doctor", params.env)}". If the check still fails, include the error above when reporting it.`,
            ]
          : []),
      ];
      params.onWarnings?.(warnings);
      note(warnings.join("\n"), "Subagent sessions");
    }
  }
  const {
    worktreeWorkspaceReport,
    acpKeyReport,
    titleReport,
    reservedKeyReport,
    canonicalKeyReport,
    deliveryReport,
    resolvedSkillsReport,
    legacyMainSessionResult,
  } = result.repairs;
  const noteRepair = (found: number, title: string, message: () => string): void => {
    if (found > 0) {
      note(message(), title);
    }
  };

  noteRepair(worktreeWorkspaceReport.found, "Session worktrees", () =>
    params.shouldRepair
      ? `- Repaired saved workspace metadata for ${worktreeWorkspaceReport.repaired} of ${worktreeWorkspaceReport.found} managed-worktree session(s). Check project/worktree ownership for any remaining entries.`
      : `- Found ${worktreeWorkspaceReport.found} managed-worktree session(s) missing saved workspace metadata. Run "openclaw doctor --fix" to repair them.`,
  );
  if (acpKeyReport.found > 0 || acpKeyReport.warnings.length > 0) {
    params.onWarnings?.(acpKeyReport.warnings);
    note(
      [
        params.shouldRepair
          ? `- Repaired ${acpKeyReport.repaired} of ${acpKeyReport.found} legacy ACP metadata record(s).`
          : `- Found ${acpKeyReport.found} legacy ACP metadata record(s). Run "openclaw doctor --fix" to repair them.`,
        ...(acpKeyReport.backups ?? []).map((backup) => `- Saved ACP metadata backup: ${backup}`),
        ...acpKeyReport.warnings,
      ].join("\n"),
      "ACP session keys",
    );
  }
  if (titleReport.found > 0 || titleReport.warnings.length > 0) {
    note(
      [
        params.shouldRepair
          ? `- Repaired ${titleReport.repaired} of ${titleReport.found} missing session title(s) without changing activity.`
          : `- Found ${titleReport.found} missing session title(s). Run "openclaw doctor --fix" to repair them.`,
        ...titleReport.warnings,
      ].join("\n"),
      "Session titles",
    );
  }
  noteRepair(reservedKeyReport.found, "Session SQLite", () =>
    params.shouldRepair
      ? `- Renamed ${reservedKeyReport.repaired} durable session key(s) that collided with the reserved incognito namespace.`
      : `- Found ${reservedKeyReport.found} durable session key(s) that collide with the reserved incognito namespace. Run "openclaw doctor --fix" to rename them.`,
  );
  noteRepair(canonicalKeyReport.localPlacementKeys, "Session SQLite", () =>
    params.shouldRepair
      ? `- Updated the local placement for ${canonicalKeyReport.localPlacementKeys} Matrix thread session(s) to use the original thread key.`
      : `- Found ${canonicalKeyReport.localPlacementKeys} Matrix thread session(s) with an outdated local placement key. Run "openclaw doctor --fix" to repair them.`,
  );
  noteRepair(canonicalKeyReport.foundGroups, "Session SQLite", () =>
    params.shouldRepair
      ? `- Canonicalized ${canonicalKeyReport.repairedGroups} session-key group(s) in ${canonicalKeyReport.repairBatches} transaction batch(es), removed ${canonicalKeyReport.removedRows} duplicate or alias row(s), and preserved cross-store history in ${canonicalKeyReport.archivedTranscriptDirectories.length} archive director${canonicalKeyReport.archivedTranscriptDirectories.length === 1 ? "y" : "ies"}.`
      : `- Found ${canonicalKeyReport.foundGroups} outdated or duplicate session-key group(s). Run "openclaw doctor --fix" to preserve their history and update the rows to use the current keys.`,
  );
  noteRepair(deliveryReport.found, "Session SQLite", () =>
    params.shouldRepair
      ? `- Canonicalized delivery state for ${deliveryReport.repaired} durable session row(s).`
      : `- Found ${deliveryReport.found} durable session row(s) with legacy delivery fields. Run "openclaw doctor --fix" to canonicalize them.`,
  );
  noteRepair(resolvedSkillsReport.found, "Session SQLite", () =>
    params.shouldRepair
      ? `- Stripped the runtime-only skills catalog from ${resolvedSkillsReport.repaired} durable session row(s). Logical SQLite pages are freed; shrinking the on-disk database requires "openclaw doctor --session-sqlite compact --session-sqlite-all-agents".`
      : `- Found ${resolvedSkillsReport.found} durable session row(s) carrying a runtime-only skills catalog. Run "openclaw doctor --fix" to strip it.`,
  );
  if (legacyMainSessionResult.changes.length > 0 || legacyMainSessionResult.warnings.length > 0) {
    note(
      [
        ...legacyMainSessionResult.changes.map((change) => `- ${change}`),
        ...legacyMainSessionResult.warnings.map((warning) => `- ${warning}`),
      ].join("\n"),
      "Legacy main sessions",
    );
  }
  noteSessionSqliteReport(result.report, params);
  return postSessionPluginReceipt;
}

function noteSessionSqliteReport(
  report: DoctorSessionSqliteReport,
  params: {
    env: NodeJS.ProcessEnv;
    shouldRepair: boolean;
    onFindings?: (findings: readonly HealthFinding[]) => void;
    onWarnings?: (warnings: readonly string[]) => void;
  },
): void {
  if (
    report.totals.legacyEntries === 0 &&
    report.totals.unreferencedJsonlFiles === 0 &&
    report.totals.issues === 0
  ) {
    return;
  }
  const informationalIndexes = report.targets.filter(isInformationalMissingSessionIndex);
  const actionableTargets = report.targets.filter(
    (target) => !isInformationalMissingSessionIndex(target),
  );
  const actionableIssues = actionableTargets.reduce(
    (count, target) =>
      count +
      target.issues.filter((issue) => !isHistoricalSessionSqliteMigrationIssue(issue)).length,
    0,
  );
  const lines = [
    `- Legacy entries: ${report.totals.legacyEntries}; SQLite entries: ${report.totals.sqliteEntries}.`,
    `- Transcript events: imported=${report.totals.importedTranscriptEvents}; validated=${report.totals.validatedTranscriptEvents}.`,
  ];
  for (const target of informationalIndexes) {
    for (const issue of target.issues) {
      lines.push(`- ${issue.message}`);
    }
  }
  if (report.totals.archivedTranscriptFiles > 0) {
    lines.push(
      `- Archived ${report.totals.archivedTranscriptFiles} legacy transcript artifact(s).`,
    );
  }
  if (report.totals.archivedUnreferencedJsonlFiles > 0) {
    lines.push(
      `- Archived ${report.totals.archivedUnreferencedJsonlFiles} unreferenced JSONL artifact(s).`,
    );
  }
  const warnings = formatSessionSqliteMigrationWarnings(actionableTargets, params.env);
  params.onWarnings?.(warnings);
  const findings = collectSessionSqliteMigrationFindings(actionableTargets, params.env);
  if (params.onFindings) {
    params.onFindings(findings);
  } else {
    for (const warning of warnings) {
      lines.push(`- ${warning}`);
    }
  }
  if (actionableIssues > 0) {
    lines.push(
      `- Found ${actionableIssues} session SQLite issue(s). Inspect with "${formatCliCommand("openclaw doctor --session-sqlite dry-run --session-sqlite-all-agents", params.env)}".`,
    );
  }
  if (!params.shouldRepair && actionableTargets.some((target) => target.legacyEntries > 0)) {
    lines.push(
      '- Run "openclaw doctor --fix" to migrate legacy session metadata/transcripts to SQLite.',
    );
  }
  if (params.shouldRepair && report.migrationRun && report.totals.archivedTranscriptFiles > 0) {
    lines.push(
      `- After verifying the upgrade, preview rollback retirement with "${formatCliCommand("openclaw update cleanup --dry-run", params.env)}" for state ${resolveStateDir(params.env)}. Keep the same OPENCLAW_STATE_DIR and OPENCLAW_CONFIG_PATH overrides.`,
    );
  }
  note(lines.join("\n"), "Session SQLite");
}
