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
  /** Saves notes again when this compaction only has notes from ahead of the limit. */
  refreshNotes?: true;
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
): ((refreshNotes?: boolean) => Promise<string>) | undefined {
  const checkpoint = attempt.beforeRecoveryCompaction;
  if (!checkpoint) {
    return undefined;
  }
  const forwardedAuthProfileId = attempt.runtimePlan?.auth.forwardedAuthProfileId;
  return async (refreshNotes) =>
    await checkpoint({
      sessionId: attempt.sessionId,
      provider: attempt.provider,
      model: attempt.modelId,
      ...(forwardedAuthProfileId ? { authProfileId: forwardedAuthProfileId } : {}),
      authProfileIdSource: attempt.runtimePlan?.auth.forwardedAuthProfileSource ?? "auto",
      contextTokenBudget,
      ...(refreshNotes ? { refreshNotes } : {}),
      ...((attemptSignal ?? attempt.abortSignal)
        ? { signal: attemptSignal ?? attempt.abortSignal }
        : {}),
    });
}

export async function runCompactionMemoryCheckpoint(params: {
  checkpoint: () => Promise<string>;
  assertActive: () => void;
}): Promise<string> {
  let outcome: string;
  try {
    params.assertActive();
    outcome = await outsideExecutionCapacity(params.checkpoint);
  } catch {
    params.assertActive();
    log.warn("Threshold memory checkpoint failed; continuing compaction");
    outcome = "failed";
  }
  params.assertActive();
  log.info(`[memory-flush] threshold checkpoint ${outcome}`);
  return outcome;
}
