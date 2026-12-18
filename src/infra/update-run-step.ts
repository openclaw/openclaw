import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { formatUpdateDoctorConfigChange } from "./update-doctor-config.js";
import { UPDATE_RUN_DIAGNOSTIC_LIMIT, UPDATE_RUN_TEXT_LIMIT } from "./update-run-limits.js";
import type { UpdateRunStepInput } from "./update-run-mutation.types.js";
import {
  summarizeUpdateStepFailure,
  type UpdateRunRecord,
  type UpdateRunStep,
} from "./update-run-record.js";
import type { UpdateRunResult } from "./update-run-result.js";
import type { UpdateStepResult } from "./update-step-result.js";

type ResultStep = Omit<UpdateStepResult, "command" | "cwd" | "durationMs" | "recoverySteps">;

function diagnosticStepKey(kind: string, name: string, index: number): string {
  return truncateUtf16Safe(
    `${kind}:${name}${index === 0 ? "" : `:${index + 1}`}`,
    UPDATE_RUN_TEXT_LIMIT,
  );
}

export function createUpdateStepFailureError(step: ResultStep): Error {
  return new Error(summarizeUpdateStepFailure(step), {
    cause: {
      exitCode: step.exitCode,
      stderrTail: step.stderrTail,
      failureFacts: step.failureFacts,
      signal: step.signal,
      killed: step.killed,
      outputLimitExceeded: step.outputLimitExceeded,
      termination: step.termination,
      snapshotCapacity: step.snapshotCapacity,
    },
  });
}

export function isFailedUpdateStep(
  step: Pick<
    UpdateStepResult,
    "exitCode" | "advisory" | "failureFacts" | "termination" | "killed" | "outputLimitExceeded"
  >,
): boolean {
  return (
    !step.advisory &&
    (step.exitCode !== 0 ||
      Boolean(step.failureFacts?.length || step.killed || step.outputLimitExceeded) ||
      (step.termination !== undefined && step.termination !== "exit"))
  );
}

export function isUpdateGatewayReadinessPending(result: UpdateRunResult): boolean {
  const step = result.steps.findLast(
    (entry) =>
      entry.name === "gateway verification" ||
      entry.name === "rollback gateway verification" ||
      entry.name === "gateway recovery verification",
  );
  return step?.termination === "timeout" && step.advisory?.kind === "recoverable-maintenance";
}

export function isUpdatePostInstallVerificationDeferred(step: ResultStep): boolean {
  return (
    step.name === "post-install-verify" &&
    step.exitCode === null &&
    step.advisory?.kind === "recoverable-maintenance"
  );
}

export function updateRunStepsFromResultStep(step: ResultStep): UpdateRunStepInput[] {
  const text = (value: string) => truncateUtf16Safe(value, UPDATE_RUN_TEXT_LIMIT);
  const failed = isFailedUpdateStep(step);
  const refusal = step.configWriteRefusal;
  const configWriteRefusal = refusal
    ? {
        reason: text(refusal.reason),
        message: text(refusal.message),
        keys: refusal.keys.slice(0, UPDATE_RUN_DIAGNOSTIC_LIMIT).map(text),
      }
    : undefined;
  const capacity = step.snapshotCapacity;
  const snapshotCapacity = capacity
    ? {
        ...capacity,
        candidates: capacity.candidates.slice(0, 3).map((candidate) => {
          const projected: (typeof capacity.candidates)[number] = {
            kind: candidate.kind,
            availableBytes: candidate.availableBytes,
            directory: text(candidate.directory),
          };
          if (candidate.allocationError) {
            projected.allocationError = text(candidate.allocationError);
          }
          return projected;
        }),
        selection: capacity.selection
          ? { ...capacity.selection, directory: text(capacity.selection.directory) }
          : null,
      }
    : undefined;
  const warnings = step.warnings ?? (step.advisory ? [step.advisory.message] : []);
  const migrations = step.configChanges?.filter((change) => change.kind === "migration");
  return [
    {
      step: text(step.name),
      ...(migrations?.length ? { configChanges: migrations } : {}),
      status: failed ? "failed" : "completed",
      exitCode: step.exitCode,
      termination: step.termination,
      signal: step.signal,
      stderrTail:
        failed &&
        (step.termination === "signal" || step.name === "candidate-state-snapshot") &&
        step.stderrTail
          ? truncateUtf16Safe(step.stderrTail, 8192)
          : undefined,
      failureFacts:
        step.failureFacts?.length && !step.advisory ? step.failureFacts.slice(0, 5) : undefined,
      configWriteRefusal,
      snapshotCapacity,
      detail:
        failed || step.exitCode !== 0
          ? text(step.advisory?.message ?? summarizeUpdateStepFailure(step))
          : undefined,
    },
    ...(step.doctorLintFindings
      ? [
          {
            step: text(`finalize:doctor-lint:${step.name}`),
            status: "completed" as const,
            detail: formatUpdateDoctorLintReceipt(step),
          },
        ]
      : []),
    ...[
      { kind: "warning", messages: warnings },
      { kind: "diagnostic", messages: step.diagnostics ?? [] },
    ].flatMap(({ kind, messages }) =>
      messages.slice(0, UPDATE_RUN_DIAGNOSTIC_LIMIT).map((detail, index) => ({
        step: diagnosticStepKey(kind, step.name, index),
        status: "completed" as const,
        detail: text(detail),
      })),
    ),
    ...(step.configChanges ?? []).slice(0, UPDATE_RUN_DIAGNOSTIC_LIMIT).map((change, index) => {
      const configChange =
        change.kind === "key"
          ? { kind: change.kind, key: text(change.key) }
          : { kind: change.kind, message: text(change.message) };
      return {
        step: text(`doctor-config:${step.name}:${index}`),
        status: "completed" as const,
        detail: text(formatUpdateDoctorConfigChange(configChange)),
        configChange,
      };
    }),
  ];
}

export function appendUpdateRunConfigMigrations(
  record: Pick<UpdateRunRecord, "configMigrations">,
  changes: UpdateRunStepInput["configChanges"],
): void {
  const migrations = changes?.filter((change) => change.kind === "migration");
  if (migrations?.length) {
    record.configMigrations = [
      ...new Map(
        [...(record.configMigrations ?? []), ...migrations].map((change) => [
          change.message,
          change,
        ]),
      ).values(),
    ];
  }
}

export function projectUpdateRunResultSteps<
  T extends Pick<UpdateRunRecord, "steps" | "configMigrations">,
>(record: T, additionalSteps: readonly UpdateStepResult[]): T {
  if (additionalSteps.length === 0) {
    return record;
  }
  const steps = new Map(record.steps.map((step) => [step.step, step]));
  for (const step of additionalSteps) {
    if (step.warnings !== undefined) {
      for (let index = 0; index < UPDATE_RUN_DIAGNOSTIC_LIMIT; index++) {
        steps.delete(diagnosticStepKey("warning", step.name, index));
      }
    }
    for (const projected of updateRunStepsFromResultStep(step)) {
      const { configChanges: _configChanges, ...diagnostic } = projected;
      steps.set(projected.step, diagnostic);
    }
  }
  const projected = { ...record, steps: [...steps.values()] };
  appendUpdateRunConfigMigrations(
    projected,
    additionalSteps.flatMap((step) => step.configChanges ?? []),
  );
  return projected;
}

export function updateRunWarningMessages(steps: readonly UpdateRunStep[]): string[] {
  const modelRetirementCompleted = steps.some(
    (step) => step.step === "finalize:doctor:model-retirement" && step.status === "completed",
  );
  return [
    ...new Set(
      steps.flatMap((step) =>
        (step.step === "reconcile:settle" ||
          (step.status === "completed" && step.step.startsWith("warning:"))) &&
        !(modelRetirementCompleted && step.step === "warning:finalize:doctor:model-retirement") &&
        step.detail
          ? [step.detail]
          : [],
      ),
    ),
  ];
}

export function formatUpdateDoctorLintReceipt(
  step: Pick<
    UpdateStepResult,
    "exitCode" | "termination" | "killed" | "outputLimitExceeded" | "doctorLintFindings"
  > & { signal?: string | null },
  maxBytes = UPDATE_RUN_TEXT_LIMIT,
): string {
  const errors: Array<{ checkId: string; message: string }> = [];
  const lint = {
    exitCode: step.exitCode,
    termination: step.termination,
    signal: step.signal,
    killed: step.killed,
    outputLimitExceeded: step.outputLimitExceeded,
    counts: { error: 0, warning: 0, info: 0 },
    errors,
    omitted: 0,
  };
  for (const finding of step.doctorLintFindings ?? []) {
    const severity =
      finding.severity === "warning" || finding.severity === "info" ? finding.severity : "error";
    lint.counts[severity]++;
    if (severity === "error") {
      lint.errors.push({
        checkId: truncateUtf16Safe(finding.checkId, 128),
        message: truncateUtf16Safe(
          [finding.requirement, finding.message].filter(Boolean).join(": "),
          200,
        ),
      });
    }
  }
  const utf8 = new TextEncoder();
  while (
    utf8.encode(JSON.stringify(JSON.stringify(lint))).length > maxBytes &&
    lint.errors.length
  ) {
    lint.errors.pop();
    lint.omitted++;
  }
  return JSON.stringify(lint);
}
