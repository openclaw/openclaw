import type { AgentRuntimePlan } from "../../runtime-plan/types.js";
import { log } from "../logger.js";
import { outsideExecutionCapacity } from "./execution-capacity.js";

/** Reply-owned checkpoint context: the recovery and threshold paths both pass this shape. */
export type MemoryCheckpointContext = {
  sessionId: string;
  provider: string;
  model: string;
  authProfileId?: string;
  authProfileIdSource: "auto" | "user";
  contextTokenBudget: number;
};

/**
 * Binds the attempt's reply-owned checkpoint to the request boundary, carrying the exact
 * session, model and forwarded auth selection the attempt runs with.
 */
export function buildAttemptMemoryCheckpoint(
  attempt: {
    beforeRecoveryCompaction?: (context: MemoryCheckpointContext) => Promise<string>;
    sessionId: string;
    provider: string;
    modelId: string;
    runtimePlan?: Pick<AgentRuntimePlan, "auth">;
  },
  contextTokenBudget: number,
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
    });
}

/**
 * Runs the reply owner's memory checkpoint ahead of a compaction, then reports its outcome.
 * The detached flush takes its own capacity ticket while this source keeps custody; a failed
 * checkpoint never blocks a compaction that was already due.
 */
export async function runCompactionMemoryCheckpoint(params: {
  /** Reply-owned checkpoint; absent when this path has no flush owner. */
  checkpoint?: () => Promise<string>;
  /** Outcome logged when no checkpoint is wired; omit to stay silent. */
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
