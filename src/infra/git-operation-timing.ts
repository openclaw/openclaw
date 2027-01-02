import { performance } from "node:perf_hooks";
import { isMainThread, threadId } from "node:worker_threads";
import { redactSupportDiagnosticLine } from "../logging/diagnostic-support-redaction.js";
import type { SubsystemLogger } from "../logging/subsystem.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { isAbortError } from "./abort-signal.js";
import { areDiagnosticsEnabledForProcess } from "./diagnostic-events.js";
import {
  getActiveDiagnosticTraceContext,
  runWithDiagnosticTraceContext,
} from "./diagnostic-trace-context.js";
import { formatErrorMessage } from "./errors.js";
import { createFixedWindowBudget } from "./fixed-window-rate-limit.js";

const diagnosticNow = () => performance.now();

const operations = {
  "ref-mutation": {
    stateKey: "openclaw.gitRefMutationDiagnostics",
    message: "slow Git ref mutation",
    phases: ["resolveMs", "queueWaitMs", "queuedOperationMs"],
  },
  "worktree-removal": {
    stateKey: "openclaw.worktreeRemovalDiagnostics",
    message: "slow managed worktree removal",
    phases: ["admissionMs", "bodyMs", "finalizeMs"],
  },
  "content-read": {
    stateKey: "openclaw.gitContentReadDiagnostics",
    message: "slow Git content read",
    phases: ["firstHostRequestMs", "workerMs", "settlementMs"],
  },
} as const;

const removalStages = [
  ["preparation", "preparationMs"],
  ["snapshot", "snapshotMs"],
  ["checkoutRemoval", "checkoutRemovalMs"],
  ["finalization", "bodyFinalizeMs"],
] as const;
type RemovalStage = (typeof removalStages)[number][0];

type PreparationStep = "claim" | "workspace" | "registry" | "repository" | "git" | "lock";

export function startGitOperationTiming(
  kind: keyof typeof operations,
  log: Pick<SubsystemLogger, "isEnabled" | "info">,
  details?: () => Record<string, unknown>,
) {
  try {
    if (
      kind !== "worktree-removal" &&
      (!areDiagnosticsEnabledForProcess() || !log.isEnabled("info"))
    ) {
      return undefined;
    }
    const startedAt = performance.now();
    const trace = getActiveDiagnosticTraceContext();
    const operation = operations[kind];
    let firstPhaseEnd: number | undefined;
    let secondPhaseEnd: number | undefined;
    let removalStage: RemovalStage | undefined;
    let failedRemovalStage: RemovalStage | undefined;
    let removalStageStartedAt = 0;
    let removalDurations: Partial<Record<RemovalStage, number>> | undefined;
    let preparationStep: PreparationStep = "claim";
    let preparationFailure:
      | {
          preparationStep: PreparationStep;
          preparationStepMs: number;
          preparationAbort?: "caller" | "mutation" | "unattributed";
        }
      | undefined;
    let inventory: { tracked: number; untracked: number } | undefined;
    let recovery: "head" | "capture" | "none" | undefined;
    return {
      recordRecovery(snapshotRef?: string) {
        recovery = snapshotRef?.startsWith("refs/openclaw/snapshots/clean-v1/")
          ? "head"
          : snapshotRef
            ? "capture"
            : "none";
      },
      recordInventory(counts: { tracked: number; untracked: number }) {
        inventory = counts;
      },
      removalProgress() {
        return {
          stage: failedRemovalStage ?? removalStage ?? "preparation",
          elapsedMs: Math.round(performance.now() - startedAt),
        };
      },
      markRemovalFailure(error: unknown, caller?: AbortSignal, mutation?: AbortSignal) {
        failedRemovalStage ??= removalStage;
        if (removalStage === "preparation" && !preparationFailure) {
          preparationFailure = {
            preparationStep,
            preparationStepMs: Math.round(performance.now() - removalStageStartedAt),
            preparationAbort: caller?.aborted
              ? "caller"
              : mutation?.aborted
                ? "mutation"
                : isAbortError(error)
                  ? "unattributed"
                  : undefined,
          };
        }
      },
      markPhase() {
        if (firstPhaseEnd === undefined) {
          firstPhaseEnd = performance.now();
        } else {
          secondPhaseEnd = performance.now();
        }
      },
      markRemovalStage(next?: RemovalStage, step?: PreparationStep) {
        if (kind !== "worktree-removal") {
          return;
        }
        const now = performance.now();
        if (removalStage !== undefined) {
          removalDurations ??= {};
          removalDurations[removalStage] =
            (removalDurations[removalStage] ?? 0) + now - removalStageStartedAt;
        }
        if (step) {
          preparationStep = step;
        }
        removalStage = next;
        removalStageStartedAt = now;
      },
      finish(outcome: "returned" | "threw", error?: unknown) {
        try {
          const endedAt = performance.now();
          const durationMs = endedAt - startedAt;
          if (durationMs < 1_000 || !areDiagnosticsEnabledForProcess() || !log.isEnabled("info")) {
            return;
          }
          const state = resolveGlobalSingleton(Symbol.for(operation.stateKey), () => ({
            budget: createFixedWindowBudget({
              maxRequests: 60,
              windowMs: 60_000,
              now: diagnosticNow,
            }),
            omitted: 0,
          }));
          if (!state.budget.consume().allowed) {
            state.omitted = Math.min(Number.MAX_SAFE_INTEGER, state.omitted + 1);
            return;
          }
          const fields = {
            pid: process.pid,
            threadId,
            isMainThread,
            durationMs: Math.round(durationMs),
            [operation.phases[0]]: Math.round((firstPhaseEnd ?? endedAt) - startedAt),
            ...(firstPhaseEnd !== undefined && secondPhaseEnd !== undefined
              ? {
                  [operation.phases[1]]: Math.round(secondPhaseEnd - firstPhaseEnd),
                  [operation.phases[2]]: Math.round(endedAt - secondPhaseEnd),
                }
              : {}),
            ...Object.fromEntries(
              removalStages.flatMap(([stage, field]) => {
                const elapsed = removalDurations?.[stage];
                return elapsed === undefined ? [] : [[field, Math.round(elapsed)]];
              }),
            ),
            callbackEntered:
              (kind === "ref-mutation" ? secondPhaseEnd : firstPhaseEnd) !== undefined,
            outcome,
            ...(kind === "worktree-removal" && outcome === "threw"
              ? {
                  ...preparationFailure,
                  errorType: (error instanceof Error ? error.constructor.name : typeof error).slice(
                    0,
                    80,
                  ),
                  error: redactSupportDiagnosticLine(
                    formatErrorMessage(error),
                    { env: {}, stateDir: "", redactRelativePaths: true },
                    500,
                  ),
                }
              : {}),
            omittedObservations: state.omitted,
            ...details?.(),
            ...(kind === "worktree-removal"
              ? {
                  tracked: inventory?.tracked ?? null,
                  untracked: inventory?.untracked ?? null,
                  ...(recovery ? { recovery } : {}),
                }
              : {}),
          };
          runWithDiagnosticTraceContext(trace, () =>
            log.info(
              kind !== "ref-mutation"
                ? `${operation.message} ${JSON.stringify(fields)}`
                : operation.message,
              fields,
            ),
          );
          state.omitted = 0;
        } catch {}
      },
    };
  } catch {
    return undefined;
  }
}
