import { listAgentIds } from "../agents/agent-scope-config.js";
import { isUpdateDoctorLintPass } from "../commands/doctor/shared/update-phase.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { UPDATE_POST_INSTALL_DOCTOR_RESULT_PATH_ENV } from "../infra/update-doctor-result.js";
import { resolveUpdateRehearsalRoot } from "../infra/update-rehearsal-paths.js";
import type { HealthFinding } from "./health-checks.js";

export type DoctorUpdateWork =
  | { kind: "startup" }
  | { kind: "inspection"; scope: "run" | "agent"; repairs?: true }
  | { kind: "standalone" }
  | { kind: "finalize" };

export type DoctorUpdateBudget = {
  readonly agentCount: number;
  readonly inspectionDeadlineMs: number;
  readonly disposalDeadlineMs?: number;
  readonly commandStartedAtMs?: number;
  readonly phase: "validation" | "activation";
  readonly source:
    | "validation-command"
    | "validation-ledger"
    | "activation-policy"
    | "unavailable-validation-origin";
  readonly deferred: Map<string, HealthFinding>;
};

const PUBLISHED_VALIDATION_WORK_MS = 298_000;
const COMMAND_SPAWN_MARGIN_MS = 10_000;
const COMMAND_VALIDATION_WORK_MS = PUBLISHED_VALIDATION_WORK_MS - COMMAND_SPAWN_MARGIN_MS;
const INSPECTION_WINDOW_MS = PUBLISHED_VALIDATION_WORK_MS / 2;
const AGENT_INSPECTION_ALLOWANCE_MS = 2_000;
const RUN_INSPECTION_ALLOWANCE_MS = 5_000;

function resolveCommandStartedAt(
  inherited: number | undefined,
  validationStartedAt: number,
): number {
  const started = inherited ?? Math.floor(performance.timeOrigin);
  return Math.min(Math.max(started, validationStartedAt), Date.now());
}

export async function resolveDoctorUpdateBudget(params: {
  cfg: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  preparedAgentCount?: number;
  commandStartedAtMs?: number;
}): Promise<DoctorUpdateBudget | undefined> {
  const rehearsal = resolveUpdateRehearsalRoot(params.env);
  const recordedUpdateDoctor =
    isUpdateDoctorLintPass(params.env) &&
    Boolean(params.env[UPDATE_POST_INSTALL_DOCTOR_RESULT_PATH_ENV]?.trim());
  if (!rehearsal && !recordedUpdateDoctor) {
    return undefined;
  }
  const { listUpdateRunsAsync } = await import("../infra/update-run-reader.js");
  let validationStartedAt: number | undefined;
  let freshCommandBudget = false;
  try {
    const runs = await listUpdateRunsAsync({ active: true, limit: 2 }, { env: params.env });
    const run = runs.length === 1 ? runs[0] : undefined;
    validationStartedAt = run?.steps.find(
      (step) => step.step === "validating" && step.startedAtMs !== undefined,
    )?.startedAtMs;
    freshCommandBudget = Boolean(
      run?.steps.some(
        (step) => step.step === "candidate-state-snapshot" && step.status === "in_progress",
      ),
    );
  } catch {}
  if (!rehearsal && validationStartedAt === undefined) {
    return undefined;
  }
  const agentCount = Math.max(listAgentIds(params.cfg).length, params.preparedAgentCount ?? 0);
  const deferred = new Map<string, HealthFinding>();
  if (!rehearsal) {
    return {
      agentCount,
      phase: "activation",
      inspectionDeadlineMs: Date.now() + INSPECTION_WINDOW_MS,
      source: "activation-policy",
      deferred,
    };
  }
  if (validationStartedAt === undefined) {
    return {
      agentCount,
      phase: "validation",
      inspectionDeadlineMs: Date.now(),
      source: "unavailable-validation-origin",
      deferred,
    };
  }
  if (freshCommandBudget) {
    const commandStartedAtMs = resolveCommandStartedAt(
      params.commandStartedAtMs,
      validationStartedAt,
    );
    return {
      agentCount,
      phase: "validation",
      commandStartedAtMs,
      disposalDeadlineMs: commandStartedAtMs + COMMAND_VALIDATION_WORK_MS,
      inspectionDeadlineMs: commandStartedAtMs + COMMAND_VALIDATION_WORK_MS / 2,
      source: "validation-command",
      deferred,
    };
  }
  return {
    agentCount,
    phase: "validation",
    disposalDeadlineMs: validationStartedAt + PUBLISHED_VALIDATION_WORK_MS,
    inspectionDeadlineMs: validationStartedAt + INSPECTION_WINDOW_MS,
    source: "validation-ledger",
    deferred,
  };
}

export function admitDoctorUpdateInspection(
  budget: DoctorUpdateBudget | undefined,
  scope: "run" | "agent",
  checks: readonly { id: string; label: string }[],
): boolean {
  if (!budget) {
    return true;
  }
  const allowance =
    scope === "agent"
      ? Math.max(1, budget.agentCount) * AGENT_INSPECTION_ALLOWANCE_MS
      : RUN_INSPECTION_ALLOWANCE_MS;
  if (
    Date.now() + allowance <= budget.inspectionDeadlineMs &&
    checks.every((check) => !budget.deferred.has(check.id))
  ) {
    return true;
  }
  for (const check of checks) {
    if (budget.deferred.has(check.id)) {
      continue;
    }
    budget.deferred.set(check.id, {
      checkId: check.id,
      source: "doctor",
      severity: "warning",
      errorCode: "update-inspection-deferred",
      requirement: "update-validation-budget",
      message: `${check.label} deferred until after activation: ${budget.agentCount} agent scopes need a ${allowance}ms inspection allowance, with ${Math.max(0, budget.inspectionDeadlineMs - Date.now())}ms remaining in the ${budget.phase} inspection window (${budget.source}).`,
      fixHint:
        "Run `openclaw doctor --fix` after activation to complete deferred checks and repairs.",
    });
  }
  return false;
}
