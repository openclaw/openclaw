import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { formatRecoveryCommand } from "../cli/command-format.js";
import type { UpdateRunRecord, UpdateRunStep } from "./update-run-record.js";

const OWED_STEP_PREFIX = "finalize:owed:";
const OWED_REASON_LIMIT = 500;

const UPDATE_OWED_STEPS = {
  "shell-completion": {
    label: "Shell completion refresh",
    retry: "Retried by the next `openclaw update`; run `openclaw update repair` to retry it now.",
  },
  "service-definition": {
    label: "Gateway service definition refresh",
    retry:
      "Settled once the service starts the updated install; the next update to a new version rechecks it, and `openclaw update repair` rechecks it when it runs finalization.",
  },
  "plugin-convergence": {
    label: "Plugin convergence",
    retry: "Retried by the next `openclaw update`; run `openclaw update repair` to retry it now.",
  },
  "post-plugin-doctor": {
    label: "Post-plugin Doctor",
    retry:
      "Settled when `openclaw update` next completes Doctor after changing plugins; run `openclaw update repair` to retry it now.",
  },
} as const;

export const UPDATE_OWED_STEP_HISTORY = 50;

export type UpdateOwedStepId = keyof typeof UPDATE_OWED_STEPS;
export type UpdateOwedStep = { id: string; runId: string; reason: string };

export function isUpdateOwedStepId(id: string): id is UpdateOwedStepId {
  return Object.hasOwn(UPDATE_OWED_STEPS, id);
}

export function isUpdateOwedStepRow(step: string): boolean {
  return step.startsWith(OWED_STEP_PREFIX);
}

export function updateRunOwesSteps(run: Pick<UpdateRunRecord, "status">): boolean {
  return run.status !== "failed" && run.status !== "rolled-back";
}

export function updateOwedStepRow(id: string, reason?: string): UpdateRunStep {
  return {
    step: `${OWED_STEP_PREFIX}${id}`,
    status: reason === undefined ? "completed" : "skipped",
    endedAtMs: Date.now(),
    ...(reason === undefined ? {} : { detail: truncateUtf16Safe(reason, OWED_REASON_LIMIT) }),
  };
}

export function listUpdateOwedSteps(run: {
  status: UpdateRunRecord["status"];
  steps: readonly UpdateRunStep[];
  runId?: string;
}): UpdateOwedStep[] {
  return updateRunOwesSteps(run)
    ? run.steps.flatMap((step) =>
        isUpdateOwedStepRow(step.step) && step.status === "skipped"
          ? [
              {
                id: step.step.slice(OWED_STEP_PREFIX.length),
                runId: run.runId ?? "",
                reason: step.detail ?? "no reason recorded",
              },
            ]
          : [],
      )
    : [];
}

export function selectUpdateOwedSteps(runs: readonly UpdateRunRecord[]): UpdateOwedStep[] {
  const decided = new Set<string>();
  return runs.flatMap((run) => {
    if (!updateRunOwesSteps(run)) {
      return [];
    }
    const undecided = run.steps.filter(
      (step) => isUpdateOwedStepRow(step.step) && !decided.has(step.step),
    );
    for (const step of undecided) {
      decided.add(step.step);
    }
    return listUpdateOwedSteps({ ...run, steps: undecided });
  });
}

export function owesPluginConvergence(run: Parameters<typeof listUpdateOwedSteps>[0]): boolean {
  return listUpdateOwedSteps(run).some(({ id }) => id === "plugin-convergence");
}

export function owesAutomaticPluginRetry(
  runs: readonly UpdateRunRecord[],
  version: string,
): boolean {
  if (runs.some((run) => run.status === "running")) {
    return false;
  }
  const owedRow = `${OWED_STEP_PREFIX}plugin-convergence`;
  let retried = false;
  for (const run of runs) {
    retried ||=
      run.trigger === "campaign" &&
      run.target.version === version &&
      run.before.version === version;
    const row = updateRunOwesSteps(run)
      ? run.steps.find((step) => step.step === owedRow)
      : undefined;
    if (row) {
      return (
        row.status === "skipped" &&
        !retried &&
        (run.after.version ?? run.target.version) === version
      );
    }
  }
  return false;
}

export function formatUpdateOwedStep(
  step: Pick<UpdateOwedStep, "id" | "reason">,
  env: Record<string, string | undefined> = {},
  maxLength = Infinity,
): string {
  const { label, retry } = isUpdateOwedStepId(step.id)
    ? UPDATE_OWED_STEPS[step.id]
    : { label: `Update step ${step.id}`, retry: "Update OpenClaw to a version that retries it." };
  const prefix = `${label} is owed: `;
  const suffix = `. ${formatRetry(retry, env)}`;
  const reason = truncateUtf16Safe(step.reason, maxLength - prefix.length - suffix.length);
  return prefix + reason.replace(/[.\s]+$/u, "") + suffix;
}

function formatRetry(retry: string, env: Record<string, string | undefined>): string {
  return retry.replace(/openclaw update(?: repair)?/gu, (command) =>
    formatRecoveryCommand(command, env),
  );
}

export function formatUpdateOwedWarning(
  warning: string,
  env: Record<string, string | undefined>,
  maxLength = Infinity,
): string {
  for (const [id, { label, retry }] of Object.entries(UPDATE_OWED_STEPS)) {
    const prefix = `${label} is owed: `;
    const suffix = `. ${retry}`;
    if (warning.startsWith(prefix) && warning.endsWith(suffix)) {
      const reason = warning.slice(prefix.length, -suffix.length);
      return formatUpdateOwedStep({ id, reason }, env, maxLength);
    }
  }
  return truncateUtf16Safe(warning, maxLength);
}
