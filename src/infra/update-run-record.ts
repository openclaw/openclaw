import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { z } from "zod";
import type { UpdateRunRecord as PublicUpdateRunRecord } from "../../packages/gateway-protocol/src/schema/update-runs.js";
import type { UpdateDoctorConfigChange } from "./update-doctor-config.js";
import { classifyUpdateRunCause } from "./update-run-cause.js";
import type { UpdateRunDriverSchema } from "./update-run-driver-schema.js";
import { LEGACY_UPDATE_RUN_EXPIRED_REASON } from "./update-run-legacy-expiry.js";
import type { UpdateRunRecoveryState } from "./update-run-recovery-state.js";
import type { UpdateRunRecordSchema } from "./update-run-schema.js";
import type { UpdateStepResult } from "./update-step-result.js";

type UpdateRunDriver = z.infer<typeof UpdateRunDriverSchema>;

export function toUpdateRunDriver({ host, pid, startIdentity }: UpdateRunDriver): UpdateRunDriver {
  return { host, pid, startIdentity };
}

export function updateStepDiagnostics(
  step: Pick<UpdateStepResult, "failureFacts" | "stdoutTail" | "stderrTail">,
): { tails: string[]; reasonDetails?: string } {
  const stderr = step.stderrTail ?? "";
  const tails = [step.stdoutTail ?? "", stderr];
  if (
    !step.failureFacts?.length ||
    !/^\[openclaw\] (?:The CLI command failed\.|Reason: )/mu.test(stderr)
  ) {
    return { tails };
  }
  const messages = new Set(
    step.failureFacts.flatMap((fact) => (fact.message ? [fact.message] : [])),
  );
  const reason =
    /(?:^|\n)\[openclaw\] Reason: ([\s\S]*?)(?=\n\[openclaw\] (?:Debug: |Stack:|Try: |Help: )|$)/u.exec(
      stderr,
    )?.[1];
  const reasonDetails = reason
    ?.split(/\r?\n/u)
    .filter((line) => !messages.has(line.trim()))
    .join("; ")
    .trim();
  const filtered = tails.map((output) => {
    let tail = output;
    for (const message of messages) {
      const envelope = { ok: false, error: { type: "cli_error", message } };
      tail = tail
        .replaceAll(JSON.stringify(envelope), "")
        .replaceAll(JSON.stringify(envelope, null, 2), "");
    }
    return tail
      .split(/\r?\n/u)
      .filter(
        (line) =>
          !/^\[openclaw\] (?:The CLI command failed\.$|Debug: |Try: |Help: )/u.test(line) &&
          !messages.has(line.replace(/^\[openclaw\] Reason: /u, "").trim()),
      )
      .join("\n");
  });
  return { tails: filtered, reasonDetails };
}

export function summarizeUpdateStepFailure(
  step: Pick<
    UpdateStepResult,
    "name" | "exitCode" | "termination" | "signal" | "stdoutTail" | "stderrTail" | "failureFacts"
  >,
): string {
  const diagnostics = updateStepDiagnostics(step);
  const excerpts =
    step.name === "database-schema-preflight"
      ? [(step.stderrTail?.trim() || step.stdoutTail?.trim())?.split(/\r?\n/u)[0]]
      : diagnostics.tails.map((tail, index) => {
          const lines = tail.trim().split(/\r?\n/u);
          const lastLine =
            lines.findLast(
              (line) =>
                line.trim() && !line.trim().startsWith("Installation recovery is unverified;"),
            ) ??
            lines.at(-1) ??
            "";
          const cause =
            index === 1
              ? diagnostics.reasonDetails ||
                step.failureFacts?.map((fact) => fact.message?.trim() || fact.code).join("; ") ||
                lastLine
              : lastLine;
          const causeOnly = cause.split(/(?<=\.)\s+Installation recovery is unverified;/u)[0] ?? "";
          if (index !== 1 || !diagnostics.reasonDetails || causeOnly.includes(lastLine)) {
            return truncateUtf16Safe(causeOnly, 120);
          }
          const outcome = truncateUtf16Safe(lastLine, 60);
          return [truncateUtf16Safe(causeOnly, 120 - outcome.length - 2), outcome].join("; ");
        });
  return truncateUtf16Safe(
    [
      step.termination === "signal"
        ? `signal: ${step.signal ?? "unknown"}`
        : (step.termination ?? `Exit code: ${step.exitCode ?? "unknown"}`),
      ...excerpts,
    ]
      .filter(Boolean)
      .join("; "),
    300,
  );
}

export type UpdateRunRecord = z.infer<typeof UpdateRunRecordSchema> & {
  configMigrations?: Extract<UpdateDoctorConfigChange, { kind: "migration" }>[];
};

export const UPDATE_RUN_REPAIRED_STEP = "finalize:repaired-run";

export function isUpdateRepairRun(run: Pick<UpdateRunRecord, "steps">): boolean {
  const steps = new Set(run.steps.map(({ step }) => step));
  return steps.has("repairing") && !steps.has("staging") && !steps.has("validating");
}

export function toPublicUpdateRun(record: UpdateRunRecord): PublicUpdateRunRecord {
  const { configMigrations: _configMigrations, ...publicRecord } = record;
  const origin = { ...record.origin };
  delete origin.updateRecoveryCapture;
  delete origin.windowsUserSid;
  delete origin.managedHandoff;
  delete origin.packageStage;
  delete origin.packageRelease;
  delete origin.gitActivation;
  delete origin.releaseAdmission;
  if (origin.driver) {
    origin.driver = toUpdateRunDriver(origin.driver);
  }
  if (origin.previousDrivers) {
    origin.previousDrivers = origin.previousDrivers.map(toUpdateRunDriver);
  }
  const verification = { ...record.verification };
  if (verification.recovery?.serviceRestartSafe === false) {
    verification.recovery = { ...verification.recovery };
    delete verification.recovery.dataAtRisk;
  }
  return {
    ...publicRecord, origin, verification,
    steps: record.steps.map((row: UpdateRunStep & Pick<UpdateStepResult, "configChanges">) => {
      const { configChanges: _configChanges, ...step } = row;
      return step;
    }),
  };
}
export type UpdateRunPhase = UpdateRunRecord["phase"];
export type UpdateRunStep = UpdateRunRecord["steps"][number];

export type CreateUpdateRunInput = Partial<
  Pick<UpdateRunRecord, "origin" | "target" | "before" | "after">
> & {
  runId?: string;
  trigger: UpdateRunRecord["trigger"];
  supersedeStaleIdentityless?: boolean;
  preview?: boolean;
  settlement?: { reason: string; detail: string };
  accepted?: { startedAtMs: number; steps?: (UpdateRunStep & Pick<UpdateStepResult, "configChanges">)[] };
  reportResult?: boolean;
};

export type UpdateRunDiagnostics = Pick<
  UpdateRunRecord["verification"],
  "recovery" | "rollbackOutcome"
> & {
  verification?: Omit<UpdateRunRecord["verification"], "recovery" | "rollbackOutcome">;
  steps?: UpdateStepResult[];
  failure?: Pick<UpdateRunStep, "step" | "detail" | "failureFacts" | "exitCode">;
};

export function isAbandonedUpdateRun(
  record: Pick<UpdateRunRecoveryState, "status" | "reason">,
): boolean {
  return (
    record.status === "failed" &&
    (record.reason === "abandoned" ||
      record.reason === "handoff-terminated" ||
      record.reason === LEGACY_UPDATE_RUN_EXPIRED_REASON)
  );
}

export function isAcknowledgedAbandonedUpdateRun(
  record: Pick<UpdateRunRecoveryState, "status" | "reason" | "steps">,
): boolean {
  return (
    isAbandonedUpdateRun(record) &&
    record.steps.some(
      (step) => step.step === "reconcile:acknowledged" && step.status === "completed",
    )
  );
}

// Spans update restart scheduling to the old Gateway's admission fence.
export const UPDATE_RESTART_WAIT_STEP = "waiting-for-active-work";

export type FinishUpdateRunResult = {
  status: Exclude<UpdateRunRecord["status"], "running">;
  reason?: string;
  nextAction?: string;
  after?: UpdateRunRecord["after"];
  downtimeMs?: number;
};

export type FinishUpdateRunInput = FinishUpdateRunResult & {
  before?: UpdateRunRecord["before"];
  diagnostics?: UpdateRunDiagnostics;
};

export function finishUpdateRunRecord(
  record: UpdateRunRecord,
  result: FinishUpdateRunResult,
): void {
  if (record.status !== "running") {
    return;
  }
  const now = Date.now();
  // Read the fence before unfinished steps are closed, so only a recorded fence counts.
  const fence = record.steps.find((step) => step.step === UPDATE_RESTART_WAIT_STEP);
  const fenceAtMs = fence?.status === "completed" ? fence.endedAtMs : undefined;
  for (const step of record.steps) {
    if (step.step === record.phase || step.status === "in_progress") {
      if (step.status === "in_progress" || step.endedAtMs === undefined) {
        step.endedAtMs = now;
      }
      step.status =
        result.status === "failed" || result.status === "skipped" ? result.status : "completed";
    }
  }
  record.status = result.status;
  record.phase = "finished";
  record.reason = result.reason ?? (result.status === "failed" ? record.reason : null);
  if (result.nextAction !== undefined) {
    record.origin.nextAction = result.nextAction;
  }
  record.origin.cause = classifyUpdateRunCause({
    status: record.status,
    reason: record.reason,
    facts: record.steps.flatMap((step) => step.failureFacts ?? []),
  });
  record.finishedAtMs = now;
  record.after = { ...record.after, ...result.after };
  // One source: the old Gateway's restart fence to the end of the restarting phase, when the
  // new Gateway is ready. A failed run may end that phase before rollback restores service, so
  // it and restarts without a fence keep the updater's own measurement.
  const readyAtMs = record.steps.find((step) => step.step === "restarting")?.endedAtMs;
  record.downtimeMs =
    result.status === "succeeded" &&
    fenceAtMs !== undefined &&
    readyAtMs !== undefined &&
    readyAtMs >= fenceAtMs
      ? readyAtMs - fenceAtMs
      : (result.downtimeMs ?? record.downtimeMs);
}

export function isUnacknowledgedPackageOwnerRefusal(record: UpdateRunRecord): boolean {
  const requested = record.steps.find((step) => step.step === "requested");
  return (
    record.trigger === "cli" &&
    record.phase === "finished" &&
    record.target.kind !== "git" &&
    !Object.keys(record.after).length &&
    !Object.keys(record.verification).length &&
    !record.repair.length &&
    record.steps.every(
      (step) =>
        step.step === "requested" ||
        (step.status === "completed" &&
          (step.step === "driver:adopted" ||
            step.step === "original-state-capture" ||
            /^warning:original-state-capture:[1-9]\d*$/u.test(step.step))) ||
        (step.step === "installation-inspection" && step.status === "skipped"),
    ) &&
    ((record.status === "skipped" &&
      record.reason === "unmanaged-package-install" &&
      requested?.status === "skipped") ||
      (record.status === "failed" &&
        record.reason === "update-failed" &&
        requested?.status === "failed" &&
        requested.detail?.startsWith(
          "Update refused: package manager owner is unknown; no changes were made.",
        ) === true))
  );
}

export type UpdateFetchFailure = {
  reason: "fetch-failed";
  failedAtMs: number;
  detail: string;
  runId: string;
};
