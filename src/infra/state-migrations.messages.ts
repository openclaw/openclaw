import { truncateWithMarker } from "@openclaw/normalization-core/utf16-slice";
import { sanitizeTerminalText } from "../../packages/terminal-core/src/safe-text.js";
import { redactSensitiveText } from "../logging/redact.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  listAgentDatabaseAdmissionRefusals,
  listAgentDatabaseStartupFtsRepairs,
} from "../state/agent-database-admission.js";
import type {
  LegacyStateMigrationStepPlan,
  LegacyStateMigrationStepReceipt,
  MigrationLogger,
  MigrationMessages,
} from "./state-migrations.types.js";
import { formatUpdateFailureFact } from "./update-failure-facts-format.js";
import { normalizeUpdateFailureFacts, type UpdateFailureFact } from "./update-failure-facts.js";

type NoticeSource = { notices?: readonly string[] } | undefined;

const STARTUP_MIGRATION_FOLLOW_UP =
  'Run "openclaw doctor --fix" against the same state/config, then restart the gateway.';

export function formatStartupMigrationFailure(errors: readonly string[]): string {
  return [
    "OpenClaw startup migrations did not complete cleanly; refusing to report the gateway ready.",
    ...errors.map((error) => `- ${error}`),
    STARTUP_MIGRATION_FOLLOW_UP,
  ].join("\n");
}

let startupMigrationDetails: string | undefined;

function formatStartupMigrationDetails(warnings: readonly string[]): string {
  return sanitizeTerminalText(
    redactSensitiveText([...new Set(warnings)].map((warning) => `- ${warning}`).join("\n"), {
      mode: "tools",
    }),
  );
}

function boundStartupMigrationDetails(details: string): string {
  return truncateWithMarker(details, 2000, {
    marker: "… (see startup log)",
    reserve: 20,
    trimEnd: true,
  });
}

export function recordStartupMigrationWarnings(warnings: readonly string[]): void {
  if (warnings.length === 0) {
    return;
  }
  const details = formatStartupMigrationDetails(warnings);
  const summary = boundStartupMigrationDetails(details);
  if (startupMigrationDetails !== summary) {
    startupMigrationDetails = summary;
    createSubsystemLogger("state-migrations").warn(
      `Startup migration warnings; continuing with degraded state.\n${details}\n${STARTUP_MIGRATION_FOLLOW_UP}`,
    );
  }
}

export function readStartupMigrationWarning(includeSensitive = true): string | undefined {
  const admissionWarnings = listAgentDatabaseAdmissionRefusals()
    .filter((refusal) => refusal.code !== "agent-database-inspection-pending")
    .map((refusal) => `${refusal.reason}\n${refusal.repairHint}`);
  const repairs = listAgentDatabaseStartupFtsRepairs();
  const needsAttention = Boolean(startupMigrationDetails || admissionWarnings.length);
  const details = [
    startupMigrationDetails,
    formatStartupMigrationDetails([...admissionWarnings, ...repairs]),
  ]
    .filter(Boolean)
    .join("\n");
  if (!details) {
    return undefined;
  }
  return includeSensitive
    ? `${boundStartupMigrationDetails(details)}${needsAttention ? `\n${STARTUP_MIGRATION_FOLLOW_UP}` : ""}`
    : needsAttention
      ? `Startup migrations need attention. ${STARTUP_MIGRATION_FOLLOW_UP}`
      : "Startup rebuilt stale search indexes; see startup log.";
}

export function mergeNotices(sources: NoticeSource[]): string[] {
  return [...new Set(sources.flatMap((source) => (source?.notices ? [...source.notices] : [])))];
}

export function createLegacyStateMigrationStepReceipt(
  step: Omit<LegacyStateMigrationStepPlan, "outcome">,
  result: MigrationMessages,
): LegacyStateMigrationStepReceipt {
  const refused = result.warnings.length > 0 && result.warningDisposition !== "recoverable";
  return {
    ...step,
    outcome: refused
      ? "refused"
      : result.outcome
        ? result.outcome
        : result.warnings.length > 0
          ? "warning"
          : result.changes.length > 0
            ? "completed"
            : "skipped",
    changes: result.changes,
    warnings: result.warnings,
    ...(result.leaseLoss ? { leaseLoss: result.leaseLoss } : {}),
    ...(result.deferred?.length ? { deferred: result.deferred } : {}),
    ...(result.sqliteFamilies?.length ? { sqliteFamilies: result.sqliteFamilies } : {}),
    ...(result.refusedAgentDatabasePaths?.length
      ? { refusedAgentDatabasePaths: result.refusedAgentDatabasePaths }
      : {}),
    ...(result.recoveredAgentDatabasePaths?.length
      ? { recoveredAgentDatabasePaths: result.recoveredAgentDatabasePaths }
      : {}),
    ...(result.notices?.length ? { notices: result.notices } : {}),
    ...(result.rehearsal ? { rehearsal: result.rehearsal } : {}),
    ...(refused
      ? {
          refusal: step.refusal ?? {
            code: result.refusedAgentDatabasePaths?.length
              ? "agent-database-ownership-mismatch"
              : "step-refused",
            message: result.warnings.join("\n"),
          },
        }
      : {}),
  };
}

export class DoctorStateMigrationRefusalError extends Error {
  readonly stepReceipts: readonly LegacyStateMigrationStepReceipt[];
  readonly failureFacts: UpdateFailureFact[];

  constructor(stepReceipts: readonly LegacyStateMigrationStepReceipt[]) {
    const refused = stepReceipts.filter((receipt) => receipt.outcome === "refused");
    const isBlocked = (receipt: LegacyStateMigrationStepReceipt) =>
      receipt.refusal?.code === "blocked-by-prior-refusal" ||
      receipt.refusal?.code === "blocked-by-agent-database-refusal";
    const failureFacts = normalizeUpdateFailureFacts(
      refused
        .toSorted((left, right) => Number(isBlocked(left)) - Number(isBlocked(right)))
        .flatMap((receipt) =>
          receipt.refusal
            ? [
                {
                  check: receipt.id,
                  code: receipt.refusal.code,
                  message: receipt.refusal.message,
                  leaseLoss: receipt.leaseLoss,
                },
              ]
            : [],
        ),
    );
    const onlyAgentOwnershipRefusals =
      refused.length > 0 &&
      refused.every(
        (receipt) =>
          receipt.refusal?.code === "agent-database-ownership-mismatch" ||
          receipt.refusal?.code === "blocked-by-agent-database-refusal",
      );
    super(
      [
        onlyAgentOwnershipRefusals
          ? "Doctor stopped because an agent database ownership mismatch remains. Independent state repairs were run; repairs requiring the refused database were skipped. Resolve the reported ownership mismatch before retrying."
          : "Doctor stopped because a state migration refused to continue. Resolve the reported migration failure before retrying. Later repairs were not run.",
        ...failureFacts.map(formatUpdateFailureFact),
        ...mergeNotices(refused).map((notice) => formatStartupMigrationDetails([notice])),
      ].join("\n"),
    );
    this.name = "DoctorStateMigrationRefusalError";
    this.stepReceipts = [...stepReceipts];
    this.failureFacts = failureFacts;
  }
}

export function throwIfDoctorStateMigrationRefused(
  stepReceipts: readonly LegacyStateMigrationStepReceipt[] = [],
): void {
  if (stepReceipts.some((receipt) => receipt.outcome === "refused")) {
    throw new DoctorStateMigrationRefusalError(stepReceipts);
  }
}

export function logStateMigrationResult(
  result: MigrationMessages,
  logger: MigrationLogger = createSubsystemLogger("state-migrations"),
): void {
  for (const [key, title, level] of [
    ["changes", "Auto-migrated legacy state", "info"],
    ["warnings", "Legacy state migration warnings", "warn"],
    ["notices", "Legacy state migration notes", "info"],
  ] as const) {
    if (result[key]?.length) {
      logger[level](`${title}:\n${result[key].map((entry) => `- ${entry}`).join("\n")}`);
    }
  }
}
