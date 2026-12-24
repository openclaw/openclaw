import type { SessionToolOverrides } from "../../../config/sessions/session-tool-overrides.js";
import { readToolGrant, type ToolGrantOptions } from "../../../shared/tool-grant.js";
import type { AgentRuntimePlan } from "../../runtime-plan/types.js";
import { isRuntimeToolAllowed } from "../../tool-policy-match.js";
import { log } from "../logger.js";
import { outsideExecutionCapacity } from "./execution-capacity.js";

export type MemoryCheckpointContext = {
  sessionId: string;
  provider: string;
  model: string;
  authProfileId?: string;
  authProfileIdSource: "auto" | "user";
  contextTokenBudget: number;
  sessionUserProfileId?: string;
  toolOverrides?: SessionToolOverrides;
  reusePrompt?: boolean;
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
  attempt: ToolGrantOptions & {
    beforeRecoveryCompaction?: (context: MemoryCheckpointContext) => Promise<string>;
    sessionId: string;
    provider: string;
    modelId: string;
    sessionUserProfileId?: string;
    toolOverrides?: SessionToolOverrides;
    abortSignal?: AbortSignal;
    runtimePlan?: Pick<AgentRuntimePlan, "auth">;
  },
  contextTokenBudget: number,
  attemptSignal?: AbortSignal,
): ((reusePrompt?: boolean) => Promise<string>) | undefined {
  const checkpoint = attempt.beforeRecoveryCompaction;
  if (!checkpoint) {
    return undefined;
  }
  const forwardedAuthProfileId = attempt.runtimePlan?.auth.forwardedAuthProfileId;
  const webSearchOff =
    attempt.toolOverrides?.webSearch === false ||
    !isRuntimeToolAllowed("web_search", readToolGrant(attempt));
  return async (reusePrompt) =>
    await checkpoint({
      sessionId: attempt.sessionId,
      provider: attempt.provider,
      model: attempt.modelId,
      ...(forwardedAuthProfileId ? { authProfileId: forwardedAuthProfileId } : {}),
      authProfileIdSource: attempt.runtimePlan?.auth.forwardedAuthProfileSource ?? "auto",
      contextTokenBudget,
      ...(attempt.sessionUserProfileId
        ? { sessionUserProfileId: attempt.sessionUserProfileId }
        : {}),
      ...(webSearchOff ? { toolOverrides: { ...attempt.toolOverrides, webSearch: false } } : {}),
      ...(reusePrompt ? { reusePrompt } : {}),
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
