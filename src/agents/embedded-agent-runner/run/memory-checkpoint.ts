import type { AgentRuntimePlan } from "../../runtime-plan/types.js";
import { log } from "../logger.js";
import { outsideExecutionCapacity } from "./execution-capacity.js";

export type MemoryCheckpointContext = {
  sessionId: string;
  provider: string;
  model: string;
  authProfileId?: string;
  authProfileIdSource: "auto" | "user";
  contextTokenBudget: number;
  signal?: AbortSignal;
};

export function combineMemoryCheckpointSignal(
  turnSignal: AbortSignal | undefined,
  attemptSignal: AbortSignal | undefined,
): AbortSignal | undefined {
  if (turnSignal && attemptSignal) {
    return AbortSignal.any([turnSignal, attemptSignal]);
  }
  return attemptSignal ?? turnSignal;
}

export function buildAttemptMemoryCheckpoint(
  attempt: {
    beforeRecoveryCompaction?: (context: MemoryCheckpointContext) => Promise<string>;
    sessionId: string;
    provider: string;
    modelId: string;
    abortSignal?: AbortSignal;
    runtimePlan?: Pick<AgentRuntimePlan, "auth">;
  },
  contextTokenBudget: number,
  attemptSignal?: AbortSignal,
): (() => Promise<string>) | undefined {
  const checkpoint = attempt.beforeRecoveryCompaction;
  if (!checkpoint) {
    return undefined;
  }
  const forwardedAuthProfileId = attempt.runtimePlan?.auth.forwardedAuthProfileId;
  return async () =>
    await checkpoint({
      sessionId: attempt.sessionId,
      provider: attempt.provider,
      model: attempt.modelId,
      ...(forwardedAuthProfileId ? { authProfileId: forwardedAuthProfileId } : {}),
      authProfileIdSource: attempt.runtimePlan?.auth.forwardedAuthProfileSource ?? "auto",
      contextTokenBudget,
      ...((attemptSignal ?? attempt.abortSignal)
        ? { signal: attemptSignal ?? attempt.abortSignal }
        : {}),
    });
}

export async function runCompactionMemoryCheckpoint(params: {
  checkpoint?: () => Promise<string>;
  skipped?: string;
  label: "overflow" | "threshold";
  assertActive: () => void;
}): Promise<string | undefined> {
  const checkpoint = params.checkpoint;
  if (!checkpoint) {
    if (params.skipped !== undefined) {
      log.info(`[memory-flush] ${params.label} checkpoint ${params.skipped}`);
      return params.skipped;
    }
    return undefined;
  }
  let outcome: string;
  try {
    params.assertActive();
    outcome = await outsideExecutionCapacity(() => checkpoint());
  } catch {
    params.assertActive();
    log.warn(
      `${params.label === "overflow" ? "Overflow" : "Threshold"} memory checkpoint failed; continuing compaction`,
    );
    outcome = "failed";
  }
  params.assertActive();
  log.info(`[memory-flush] ${params.label} checkpoint ${outcome}`);
  return outcome;
}
