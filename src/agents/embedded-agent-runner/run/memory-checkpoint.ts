import type { UserTurnTranscriptAdmissionReceipt } from "../../../sessions/user-turn-transcript.types.js";
import type { ServedAccount, ServedRoute } from "../../prompt-cache-keep-warm-candidates.js";
import type { AgentRuntimePlan } from "../../runtime-plan/types.js";
import { log } from "../logger.js";
import { outsideExecutionCapacity } from "./execution-capacity.js";
import type { EmbeddedRunFastModeParam } from "./types.js";

export type MemoryCheckpointContext = {
  sessionId: string;
  provider: string;
  model: string;
  authProfileId?: string;
  authProfileIdSource: "auto" | "user";
  contextTokenBudget: number;
  preflightAdmission?: UserTurnTranscriptAdmissionReceipt;
  onlyAccount?: ServedAccount;
  reuseChatPrompt?: boolean;
  fastMode?: ServedRoute["fastMode"];
  fastModeOverride?: true;
  signal?: AbortSignal;
};

export function readAttemptFastMode(
  fastMode: EmbeddedRunFastModeParam | undefined,
): ServedRoute["fastMode"] {
  return typeof fastMode === "function" ? fastMode() : fastMode;
}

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
    fastMode?: EmbeddedRunFastModeParam;
    runtimePlan?: Pick<AgentRuntimePlan, "auth">;
    userTurnTranscriptRecorder?: {
      getAdmissionReceipt: () => UserTurnTranscriptAdmissionReceipt | undefined;
    };
  },
  contextTokenBudget: number,
  attemptSignal?: AbortSignal,
): ((route?: ServedRoute, reuseChatPrompt?: boolean) => Promise<string>) | undefined {
  const checkpoint = attempt.beforeRecoveryCompaction;
  if (!checkpoint) {
    return undefined;
  }
  const forwardedAuthProfileId = attempt.runtimePlan?.auth.forwardedAuthProfileId;
  return async (route, reuseChatPrompt) => {
    const fastMode = route ? route.fastMode : readAttemptFastMode(attempt.fastMode);
    return await checkpoint({
      sessionId: attempt.sessionId,
      ...(fastMode === undefined ? {} : { fastMode, fastModeOverride: true as const }),
      ...(reuseChatPrompt ? { reuseChatPrompt } : {}),
      ...(route
        ? {
            provider: route.provider,
            model: route.model,
            authProfileId: route.authProfileId,
            authProfileIdSource: route.authProfileId ? "user" : "auto",
            contextTokenBudget: Number.POSITIVE_INFINITY,
            preflightAdmission: attempt.userTurnTranscriptRecorder?.getAdmissionReceipt(),
            onlyAccount: { authProfileId: route.authProfileId, keyHash: route.keyHash },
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
  };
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
