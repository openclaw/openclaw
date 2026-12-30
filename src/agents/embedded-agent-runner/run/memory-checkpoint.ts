import type { UserTurnTranscriptAdmissionReceipt } from "../../../sessions/user-turn-transcript.types.js";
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
  /** The notes read the chat up to this message, without it. */
  preflightAdmission?: UserTurnTranscriptAdmissionReceipt;
  /** The notes run on this model and account or not at all. */
  onlyRoute?: boolean;
  signal?: AbortSignal;
};

/** The model that writes the notes when it is not the one the attempt runs on. */
export type MemoryCheckpointRoute = { provider: string; model: string; authProfileId?: string };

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
    userTurnTranscriptRecorder?: {
      getAdmissionReceipt: () => UserTurnTranscriptAdmissionReceipt | undefined;
    };
  },
  contextTokenBudget: number,
  attemptSignal?: AbortSignal,
): ((route?: MemoryCheckpointRoute) => Promise<string>) | undefined {
  const checkpoint = attempt.beforeRecoveryCompaction;
  if (!checkpoint) {
    return undefined;
  }
  const forwardedAuthProfileId = attempt.runtimePlan?.auth.forwardedAuthProfileId;
  return async (route) =>
    await checkpoint({
      sessionId: attempt.sessionId,
      ...(route
        ? {
            provider: route.provider,
            model: route.model,
            authProfileId: route.authProfileId,
            authProfileIdSource: route.authProfileId ? "user" : "auto",
            contextTokenBudget: Number.POSITIVE_INFINITY,
            preflightAdmission: attempt.userTurnTranscriptRecorder?.getAdmissionReceipt(),
            onlyRoute: true,
          }
        : {
            provider: attempt.provider,
            model: attempt.modelId,
            ...(forwardedAuthProfileId ? { authProfileId: forwardedAuthProfileId } : {}),
            authProfileIdSource: attempt.runtimePlan?.auth.forwardedAuthProfileSource ?? "auto",
            contextTokenBudget,
          }),
      ...((attemptSignal ?? attempt.abortSignal)
        ? { signal: attemptSignal ?? attempt.abortSignal }
        : {}),
    });
}

export async function runCompactionMemoryCheckpoint(params: {
  checkpoint?: () => Promise<string>;
  assertActive: () => void;
}): Promise<void> {
  const checkpoint = params.checkpoint;
  if (!checkpoint) {
    return;
  }
  let outcome: string;
  try {
    params.assertActive();
    outcome = await outsideExecutionCapacity(() => checkpoint());
  } catch {
    params.assertActive();
    log.warn("Threshold memory checkpoint failed; continuing compaction");
    outcome = "failed";
  }
  params.assertActive();
  log.info(`[memory-flush] threshold checkpoint ${outcome}`);
}
