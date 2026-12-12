// Doctor cron repair orchestration for legacy stores, run logs, payloads, and warnings.
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { note } from "../../../../packages/terminal-core/src/note.js";
import { formatCliCommand } from "../../../cli/command-format.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { isJobEnabled } from "../../../cron/service/jobs-scheduling.js";
import { resolveCronJobsStorePath } from "../../../cron/store.js";
import type { HealthFinding } from "../../../flows/health-checks.js";
import { formatErrorMessage as errorMessage } from "../../../infra/errors.js";
import { executeExistingOpenClawStateRead } from "../../../state/openclaw-state-db-readonly.js";
import { resolveOpenClawStateSqlitePath } from "../../../state/openclaw-state-db.paths.js";
import { shortenHomePath } from "../../../utils.js";
import type { DoctorPrompter, DoctorOptions } from "../../doctor-prompter.js";
import { countLabel as pluralize } from "../../doctor-state-integrity-format.js";
import {
  maybeRepairCronStoreSelection,
  readCronStoreSelectionForDoctor,
} from "./default-store-selection.js";
import type { LegacyCronRepairState } from "./legacy-repair-plan.js";
import {
  applyLegacyCronStoreRepair,
  loadLegacyCronRepairState,
  readLegacyCronStorePath,
} from "./legacy-repair.js";
import {
  formatLegacyIssuePreview,
  formatLegacyGatewayExecAdvisory,
  formatScheduledToolPolicyAdvisory,
  formatUnresolvedPromptAdvisory,
} from "./repair-plan.js";
import { rethrowSqliteSchemaVersionError } from "./schema-safety.js";
import { normalizeStoredCronJobs } from "./store-migration.js";
import { noteCronDeliveryTargetAdvisory, noteCronModelOverrides } from "./warnings.js";

export {
  collectLegacyWhatsAppCrontabHealthWarning,
  noteLegacyWhatsAppCrontabHealthCheck,
} from "./warnings.js";

// The advisory threshold is independent of the scheduler's transient-retry budget.
const CHRONIC_FAILURE_MIN_CONSECUTIVE_ERRORS = 3;

function formatAlertDeliveryReason(value: unknown): string {
  if (typeof value !== "string") {
    return "no reason recorded";
  }
  const cleaned = value
    .replace(/\p{Cc}+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (!cleaned) {
    return "no reason recorded";
  }
  return cleaned.length > 200 ? `${cleaned.slice(0, 200)}…` : cleaned;
}

function inspectCronJobHealth(jobs: Array<Record<string, unknown>>) {
  let inFlightCount = 0;
  let chronicFailureCount = 0;
  const undeliveredAlertJobs: Array<{ id: string; name: string; reason: string }> = [];
  const autoDisabledJobs: Array<{
    id: string;
    name: string;
    reason: "consecutive-failures" | "schedule-errors" | "account-unavailable";
    consecutiveErrors: number;
  }> = [];
  for (const job of jobs) {
    const state = job.state;
    if (typeof state !== "object" || state === null) {
      continue;
    }
    // Scheduler startup owns interruption recovery; Doctor only reports retained markers.
    if ("runningAtMs" in state && typeof state.runningAtMs === "number") {
      inFlightCount += 1;
    }
    // Match the scheduler: only an explicit false disables a job.
    if (
      job.enabled !== false &&
      "consecutiveErrors" in state &&
      typeof state.consecutiveErrors === "number" &&
      state.consecutiveErrors >= CHRONIC_FAILURE_MIN_CONSECUTIVE_ERRORS
    ) {
      chronicFailureCount += 1;
    }
    if (
      isRecord(state) &&
      typeof job.id === "string" &&
      state.lastFailureNotificationDeliveryStatus === "not-delivered"
    ) {
      undeliveredAlertJobs.push({
        id: job.id,
        name: typeof job.name === "string" && job.name.trim() ? job.name.trim() : job.id,
        reason: formatAlertDeliveryReason(state.lastFailureNotificationDeliveryError),
      });
    }
    if (job.enabled !== false || typeof job.id !== "string" || !isRecord(state)) {
      continue;
    }
    const autoDisabled = state.autoDisabled;
    if (
      !isRecord(autoDisabled) ||
      (autoDisabled.reason !== "consecutive-failures" &&
        autoDisabled.reason !== "schedule-errors" &&
        autoDisabled.reason !== "account-unavailable") ||
      typeof autoDisabled.consecutiveErrors !== "number"
    ) {
      continue;
    }
    autoDisabledJobs.push({
      id: job.id,
      name: typeof job.name === "string" && job.name.trim() ? job.name.trim() : job.id,
      reason: autoDisabled.reason,
      consecutiveErrors: autoDisabled.consecutiveErrors,
    });
  }
  return { inFlightCount, chronicFailureCount, autoDisabledJobs, undeliveredAlertJobs };
}

const LEGACY_CRON_STORE_CHECK_ID = "core/doctor/legacy-cron-store";

function dockerStreamInventory(state: LegacyCronRepairState): HealthFinding[] {
  const inventory = new Map<string, string>();
  function inspect(
    job: Record<string, unknown> | undefined,
    status: string,
    id: unknown = job?.id ?? job?.jobId,
  ) {
    if (!job || typeof id !== "string" || !isRecord(job.schedule) || inventory.has(id)) {
      return;
    }
    const kind = job.schedule.kind;
    if (
      kind === "sandbox-stream" ||
      (kind === "stream" && isRecord(job.streamSandbox) && job.streamSandbox.backendId === "docker")
    ) {
      inventory.set(id, status);
    }
  }
  for (const job of state.loadedJobs) {
    if (job.streamSandbox?.backendId === "docker") {
      inventory.set(job.id, isJobEnabled(job) ? "is configured" : "is paused");
    }
  }
  if (state.ownerRows.length > state.loadedJobs.length) {
    // Read the definition and its ID from the same row. The loader can omit retired rows.
    for (const row of state.ownerRows) {
      if (!inventory.has(row.job_id)) {
        inspect(
          safeParseJsonRecord(row.job_json) ?? undefined,
          "has a definition the Gateway did not load",
          row.job_id,
        );
      }
    }
  }
  for (const { job, raw } of [
    ...state.persistedQuarantine,
    ...(state.legacyQuarantine?.jobs ?? []),
  ]) {
    inspect(
      job,
      "is quarantined",
      isRecord(raw) && typeof raw.jobId === "string" ? raw.jobId : undefined,
    );
  }

  const source = { checkId: LEGACY_CRON_STORE_CHECK_ID, path: resolveOpenClawStateSqlitePath() };
  return Array.from(inventory, ([id, status]) => ({
    ...source,
    severity: "info",
    requirement: "cron-sandbox-stream-inventory",
    target: id,
    message: `Docker stream ${JSON.stringify(id)} ${status}.`,
  }));
}

async function dockerStreamCleanupFindings(selectedStoreKey?: string): Promise<HealthFinding[]> {
  const source = {
    checkId: LEGACY_CRON_STORE_CHECK_ID,
    severity: "warning" as const,
    path: resolveOpenClawStateSqlitePath(),
  };
  try {
    const custody = await executeExistingOpenClawStateRead(
      {},
      { type: "sandboxPersistentExec.uncertainOwnerKeys", input: undefined },
    );
    const selectedPrefix = selectedStoreKey && `cron:${selectedStoreKey}:`;
    const findings: HealthFinding[] = [];
    for (const ownerKey of custody?.ownerKeys ?? []) {
      if (!ownerKey.startsWith("cron:")) {
        continue;
      }
      // Other partitions may no longer have a job or even an entry in the cron store inventory.
      const target =
        selectedPrefix && ownerKey.startsWith(selectedPrefix)
          ? ownerKey.slice(selectedPrefix.length)
          : ownerKey;
      findings.push({
        ...source,
        requirement: "cron-sandbox-stream-cleanup",
        target,
        message: `The Gateway recorded unconfirmed container cleanup for Docker stream ${JSON.stringify(target)}.`,
        fixHint:
          "Check the Gateway logs for the cleanup error and inspect the stream container on the original Docker daemon. If cleanup is still blocked, keep the record and report the error.",
      });
    }
    return findings;
  } catch (err) {
    rethrowSqliteSchemaVersionError(err);
    return [
      {
        ...source,
        requirement: "cron-sandbox-stream-cleanup-readable",
        message: `Doctor could not read the Docker stream cleanup records. ${errorMessage(err)}`,
        fixHint: `Check read access to the Gateway state database and rerun ${formatCliCommand("openclaw doctor --lint --only core/doctor/legacy-cron-store")}. If the read still fails, report the error.`,
      },
    ];
  }
}

function legacyCronStoreFinding(params: {
  readonly message: string;
  readonly path: string;
  readonly requirement: string;
  readonly fixHint?: string;
}): HealthFinding {
  return {
    checkId: LEGACY_CRON_STORE_CHECK_ID,
    severity: "warning",
    message: params.message,
    path: params.path,
    requirement: params.requirement,
    fixHint:
      params.fixHint ??
      `Run ${formatCliCommand("openclaw doctor --fix")} to normalize legacy cron storage.`,
  };
}

export async function collectLegacyCronStoreHealthFindings(params: {
  cfg: OpenClawConfig;
}): Promise<readonly HealthFinding[]> {
  let state: LegacyCronRepairState | null;
  let cleanup: HealthFinding[] = [];
  try {
    const selection = await readCronStoreSelectionForDoctor(params.cfg);
    cleanup = await dockerStreamCleanupFindings(
      selection.status === "ready" ? selection.storeKey : undefined,
    );
    if (selection.status === "unresolved") {
      return [
        ...cleanup,
        legacyCronStoreFinding({
          message: selection.message,
          path: selection.storePath,
          requirement: "cron-default-partition-selected",
          fixHint:
            "Run openclaw doctor --fix in an interactive terminal and complete Select the default cron partition. --yes does not choose a partition.",
        }),
      ];
    }
    state = await loadLegacyCronRepairState({ cfg: params.cfg, readOnly: true });
    if (!state) {
      return cleanup;
    }
  } catch (err) {
    rethrowSqliteSchemaVersionError(err);
    const storePath = resolveCronJobsStorePath(readLegacyCronStorePath(params.cfg));
    return [
      ...cleanup,
      legacyCronStoreFinding({
        message: `Unable to read cron job store at ${shortenHomePath(storePath)}.`,
        path: storePath,
        requirement: "cron-store-readable",
        fixHint: [
          `Fix the file's permissions or contents and re-run ${formatCliCommand("openclaw doctor")}.`,
          "Later health checks will continue.",
          `Details: ${errorMessage(err)}`,
        ].join(" "),
      }),
    ];
  }
  const findings = [...dockerStreamInventory(state), ...cleanup];
  const { legacyQuarantine, rawJobs } = state;
  const sqliteStorePath = resolveOpenClawStateSqlitePath();
  const recordFinding = (
    finding: Omit<Parameters<typeof legacyCronStoreFinding>[0], "path">,
    path = sqliteStorePath,
  ) => findings.push(legacyCronStoreFinding({ ...finding, path }));

  if (state.persistedQuarantine.length > 0) {
    recordFinding({
      message: `${pluralize(state.persistedQuarantine.length, "quarantined cron job row")} found in SQLite at ${shortenHomePath(sqliteStorePath)}.`,
      requirement: "quarantined-cron-rows",
      fixHint:
        "Review or repair quarantined rows before restoring any job to the active cron store.",
    });
  }

  if (legacyQuarantine) {
    recordFinding(
      {
        message: `Legacy JSON cron quarantine will be imported into SQLite from ${shortenHomePath(legacyQuarantine.path)}.`,
        requirement: "legacy-cron-quarantine",
      },
      legacyQuarantine.path,
    );
  }

  if (rawJobs.length === 0) {
    return findings;
  }

  const normalized = normalizeStoredCronJobs(rawJobs);
  for (const line of formatLegacyIssuePreview(normalized.issues)) {
    recordFinding({
      message: line.replace(/^- /u, ""),
      requirement: "legacy-cron-store-shape",
    });
  }
  for (const job of normalized.unsupportedDeliveryModeJobs) {
    recordFinding({
      message: `Cron job ${job} has an unsupported delivery mode; Doctor left it unchanged.`,
      requirement: "cron-delivery-mode-valid",
      fixHint: 'Review its intended delivery and set mode to "none", "announce", or "webhook".',
    });
  }
  for (const job of normalized.legacyTriggerScriptJobs) {
    recordFinding({
      message: `Legacy cron trigger script for ${job} can be migrated to direct tool calls.`,
      requirement: "legacy-cron-trigger-script",
    });
  }
  for (const job of normalized.unsupportedLegacyTriggerScriptJobs) {
    recordFinding({
      message: `Legacy cron trigger script for ${job} cannot be safely migrated automatically.`,
      requirement: "unsupported-legacy-cron-trigger-script",
      fixHint:
        "Inspect the automation and update its trigger script manually to use direct tool calls.",
    });
  }
  for (const [names, requirement, description] of [
    [
      normalized.legacyScheduledToolPolicyJobs,
      "cron-scheduled-authority-reauthorization",
      "require explicit scheduled authority reauthorization",
    ],
    [
      normalized.invalidScheduledToolPolicyJobs,
      "cron-scheduled-authority-valid",
      "have invalid scheduled authority provenance",
    ],
  ] as const) {
    if (names.length > 0) {
      recordFinding({
        message: `${pluralize(names.length, "tool-bearing automation")} ${description}.`,
        requirement,
        fixHint: `Review with ${formatCliCommand("openclaw automations list --all")} and reauthorize with ${formatCliCommand("openclaw automations edit <id> --tools <tool,...>")}.`,
      });
    }
  }

  if (normalized.legacyGatewayExecJobs.length > 0) {
    recordFinding({
      message: `${pluralize(normalized.legacyGatewayExecJobs.length, "automation")} require recreation because they grant the retired \`gateway_exec\` alias.`,
      requirement: "legacy-gateway-exec-recreation",
      fixHint:
        "Review the affected jobs with `openclaw automations list --all`, then recreate each one from a fresh authenticated creator turn or explicitly reauthorize its complete tool cap from a trusted operator shell.",
    });
  }

  const notifyCount = rawJobs.filter((job) => job.notify === true).length;
  if (notifyCount > 0) {
    recordFinding({
      message: `${pluralize(notifyCount, "job")} still uses legacy notify webhook fallback.`,
      requirement: "legacy-notify-fallback",
    });
  }

  return findings;
}

export async function maybeRepairLegacyCronStore(params: {
  cfg: OpenClawConfig;
  options: DoctorOptions;
  prompter: Pick<DoctorPrompter, "confirm"> & Partial<Pick<DoctorPrompter, "selectRuntimeRepair">>;
}) {
  let state: LegacyCronRepairState | null;
  try {
    const selection = await readCronStoreSelectionForDoctor(params.cfg);
    for (const { message, fixHint } of await dockerStreamCleanupFindings(
      selection.status === "ready" ? selection.storeKey : undefined,
    )) {
      note(fixHint ? `${message}\n- ${fixHint}` : message, "Cron warnings");
    }
    if (!(await maybeRepairCronStoreSelection({ ...params, selection }))) {
      return;
    }
    state = await loadLegacyCronRepairState({ cfg: params.cfg });
    if (!state) {
      return;
    }
    for (const { message } of dockerStreamInventory(state)) {
      note(message, "Cron");
    }
  } catch (err) {
    rethrowSqliteSchemaVersionError(err);
    const reason = err instanceof Error ? err.message : String(err);
    const storePath = resolveCronJobsStorePath(readLegacyCronStorePath(params.cfg));
    note(
      [
        `Unable to read cron job store at ${shortenHomePath(storePath)}.`,
        `- ${reason}`,
        `Fix the file's permissions or contents and re-run ${formatCliCommand("openclaw doctor")}; later health checks will continue.`,
      ].join("\n"),
      "Cron",
    );
    return;
  }
  const { storePath, legacyQuarantine, invalidConfigRows, persistedQuarantine, rawJobs } = state;
  const repair = async (normalized?: ReturnType<typeof normalizeStoredCronJobs>) => {
    if (
      await params.prompter.confirm({ message: "Repair legacy cron jobs now?", initialValue: true })
    ) {
      const result = await applyLegacyCronStoreRepair({
        cfg: params.cfg,
        state,
        ...(normalized ? { normalized } : {}),
        recoverQuarantinedScheduleJobs: true,
      });
      if (result.changes.length > 0) {
        note(result.changes.join("\n"), "Doctor changes");
      }
      if (result.warnings.length > 0) {
        note(result.warnings.join("\n"), "Doctor warnings");
      }
    }
  };
  const revalidatableQuarantineCount = persistedQuarantine.filter(
    (entry) => entry.reason === "invalid-schedule" && entry.job,
  ).length;
  const sqliteStorePath = resolveOpenClawStateSqlitePath();
  if (persistedQuarantine.length > 0) {
    note(
      [
        `Quarantined cron job rows found in SQLite at ${shortenHomePath(sqliteStorePath)}.`,
        `- ${pluralize(persistedQuarantine.length, "row")} was removed from the active cron store after runtime validation failed.`,
        "- Review or repair quarantined rows before restoring any job to the active cron store.",
      ].join("\n"),
      "Cron",
    );
  }
  const storagePreviewLines: string[] = [];
  if (legacyQuarantine) {
    storagePreviewLines.push("- legacy JSON cron quarantine will be imported into SQLite");
  }
  if (invalidConfigRows.length > 0) {
    storagePreviewLines.push(
      `- ${pluralize(invalidConfigRows.length, "malformed cron row")} will be quarantined in SQLite`,
    );
  }
  if (revalidatableQuarantineCount > 0) {
    storagePreviewLines.push(
      `- ${pluralize(revalidatableQuarantineCount, "quarantined automation")} will be revalidated and restored only if current validation passes`,
    );
  }
  if (rawJobs.length === 0) {
    if (!legacyQuarantine && invalidConfigRows.length === 0 && revalidatableQuarantineCount === 0) {
      return;
    }
    const noteHeading = legacyQuarantine
      ? `Legacy cron storage detected at ${shortenHomePath(storePath)}.`
      : `Cron store issues detected at ${shortenHomePath(sqliteStorePath)}.`;
    note(
      [
        noteHeading,
        ...storagePreviewLines,
        `Repair with ${formatCliCommand("openclaw doctor --fix")} to finish the migration.`,
      ].join("\n"),
      "Cron",
    );
    await repair();
    return;
  }
  noteCronModelOverrides({ cfg: params.cfg, jobs: rawJobs });
  await noteCronDeliveryTargetAdvisory({ cfg: params.cfg, jobs: rawJobs });

  const { inFlightCount, chronicFailureCount, autoDisabledJobs, undeliveredAlertJobs } =
    inspectCronJobHealth(rawJobs);
  if (inFlightCount > 0) {
    const subject = inFlightCount === 1 ? "it" : "them";
    note(
      [
        `${pluralize(inFlightCount, "automation")} ${inFlightCount === 1 ? "is" : "are"} still marked in-flight (\`state.runningAtMs\` is set).`,
        `- If no gateway is currently executing ${subject}, the marker is left over from an interrupted run; the gateway marks such runs interrupted the next time it starts.`,
        `- Review with ${formatCliCommand("openclaw automations list --all")} or ${formatCliCommand("openclaw automations show <id>")}.`,
      ].join("\n"),
      "Cron",
    );
  }

  if (chronicFailureCount > 0) {
    note(
      [
        `${pluralize(chronicFailureCount, "automation")} ${chronicFailureCount === 1 ? "has" : "have"} failed ${CHRONIC_FAILURE_MIN_CONSECUTIVE_ERRORS}+ runs in a row (\`state.consecutiveErrors\`), so the scheduler only re-fires ${chronicFailureCount === 1 ? "it" : "them"} on error backoff.`,
        `- The count resets on the next successful run and also counts runs interrupted by a gateway restart, so a lasting streak means repeated task failures, repeatedly interrupted runs, or a mix. Failure alerts are opt-in, so this may be the only notice.`,
        `- Review with ${formatCliCommand("openclaw automations list")} or ${formatCliCommand("openclaw automations show <id>")}.`,
      ].join("\n"),
      "Cron",
    );
  }

  if (autoDisabledJobs.length > 0) {
    note(
      [
        `${pluralize(autoDisabledJobs.length, "automation")} ${autoDisabledJobs.length === 1 ? "is" : "are"} auto-disabled after repeated failures.`,
        ...autoDisabledJobs.map(
          (job) =>
            `- ${job.name} (${job.id}): recorded reason \`${job.reason}\` after ${job.consecutiveErrors} consecutive errors. Fix the cause, then re-enable with ${formatCliCommand(`openclaw automations enable ${job.id}`)}.`,
        ),
      ].join("\n"),
      "Cron",
    );
  }

  if (undeliveredAlertJobs.length > 0) {
    note(
      [
        `${pluralize(undeliveredAlertJobs.length, "automation")} ${undeliveredAlertJobs.length === 1 ? "has" : "have"} a failure alert that could not be delivered.`,
        ...undeliveredAlertJobs.map((job) => `- ${job.name} (${job.id}): ${job.reason}`),
        `- Configure a messaging channel for the gateway or set an explicit delivery target on the job. Review with ${formatCliCommand("openclaw automations show <id>")}.`,
      ].join("\n"),
      "Cron",
    );
  }
  const normalized = normalizeStoredCronJobs(rawJobs);
  if (normalized.unsupportedDeliveryModeJobs.length > 0) {
    note(
      `Unsupported cron delivery modes were left unchanged: ${normalized.unsupportedDeliveryModeJobs.join(", ")}. Review their intended delivery and set mode to "none", "announce", or "webhook".`,
      "Cron",
    );
  }
  if (normalized.unsupportedLegacyTriggerScriptJobs.length > 0) {
    note(
      [
        "Legacy cron trigger scripts cannot be safely migrated automatically:",
        ...normalized.unsupportedLegacyTriggerScriptJobs.map((job) => `- ${job}`),
        "Inspect each automation and update its trigger script manually to use direct tool calls.",
      ].join("\n"),
      "Cron",
    );
  }
  const notifyCount = rawJobs.filter((job) => job.notify === true).length;
  // Unresolved agentTurn command prompts are not auto-fixable; keep them out of the
  // --fix preview so the repair note does not promise a fix that never lands.
  for (const advisory of [
    formatUnresolvedPromptAdvisory(normalized.unresolvedAgentTurnCommandPromptJobs, "command"),
    formatUnresolvedPromptAdvisory(normalized.unresolvedAgentTurnShellToolPromptJobs, "shell"),
    formatScheduledToolPolicyAdvisory({
      legacyJobs: normalized.legacyScheduledToolPolicyJobs,
      invalidJobs: normalized.invalidScheduledToolPolicyJobs,
    }),
    formatLegacyGatewayExecAdvisory(normalized.legacyGatewayExecJobs),
  ]) {
    if (advisory) {
      note(advisory, "Cron");
    }
  }
  const previewLines = formatLegacyIssuePreview(normalized.issues);
  if (normalized.legacyTriggerScriptJobs.length > 0) {
    previewLines.push(
      `- ${pluralize(normalized.legacyTriggerScriptJobs.length, "legacy cron trigger script")} will be migrated to direct tool calls: ${normalized.legacyTriggerScriptJobs.join(", ")}`,
    );
  }
  previewLines.push(...storagePreviewLines);
  if (notifyCount > 0) {
    previewLines.push(
      `- ${pluralize(notifyCount, "job")} still uses legacy \`notify: true\` webhook fallback`,
    );
  }
  if (previewLines.length === 0) {
    return;
  }

  const noteHeading = `Cron store issues detected at ${shortenHomePath(resolveOpenClawStateSqlitePath())}.`;

  note(
    [
      noteHeading,
      ...previewLines,
      `Repair with ${formatCliCommand("openclaw doctor --fix")} to normalize the store before the next scheduler run.`,
    ].join("\n"),
    "Cron",
  );

  await repair(normalized);
}
