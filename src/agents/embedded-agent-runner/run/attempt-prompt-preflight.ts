import type { AssembleResult } from "../../../context-engine/types.js";
import type { AgentRunAttemptFailureSource } from "../../agent-run-terminal-outcome.js";
import type { AgentMessage } from "../../runtime/index.js";
import type { FixedRequestTokenPressure } from "../../sessions/context-token-pressure.js";
import { log } from "../logger.js";
import { normalizeMessagesForLlmBoundary } from "./attempt-llm-boundary.js";
import {
  buildPrePromptContextBudgetStatus,
  shouldPreemptivelyCompactBeforePrompt,
} from "./preemptive-compaction.js";
import type { EmbeddedRunAttemptParams, EmbeddedRunAttemptResult } from "./types.js";

type AttemptPromptPreflightParams = Pick<
  EmbeddedRunAttemptParams,
  "config" | "modelId" | "provider" | "sessionFile" | "sessionId" | "sessionKey"
> &
  Partial<Pick<EmbeddedRunAttemptParams, "runId">>;

type AttemptPromptPreflightState = {
  contextBudgetStatus: EmbeddedRunAttemptResult["contextBudgetStatus"];
  promptError: unknown;
  promptErrorSource: AgentRunAttemptFailureSource | null;
  skipPromptSubmission: boolean;
};

/**
 * Prices the prompt before submission for the context budget status. Diagnostic only:
 * compaction belongs to the request boundary and provider-overflow recovery.
 */
export async function prepareEmbeddedAttemptPromptPreflight(input: {
  appendOnlyRuntimeContext?: boolean;
  attempt: AttemptPromptPreflightParams;
  contextEnginePromptAuthority: NonNullable<AssembleResult["promptAuthority"]>;
  contextTokenBudget: number;
  hookMessagesForCurrentPrompt: AgentMessage[];
  includeBoundaryTimestamp: boolean;
  promptForPrecheck: string;
  fixedTokenPressure?: FixedRequestTokenPressure;
  reserveTokens: number;
  sessionMessageCount: number;
  state: AttemptPromptPreflightState;
  systemPrompt: string;
  timezone?: string;
  toolResultMaxChars: number;
  toolSchemaTokens?: number;
  unwindowedContextEngineMessagesForPrecheck?: AgentMessage[];
}): Promise<AttemptPromptPreflightState> {
  const { attempt } = input;
  const boundaryOptions = {
    appendOnlyRuntimeContext: input.appendOnlyRuntimeContext,
    ...(input.timezone ? { timezone: input.timezone } : {}),
    ...(input.includeBoundaryTimestamp ? {} : { includeTimestamp: false }),
  };
  const unwindowedMessages =
    input.contextEnginePromptAuthority === "preassembly_may_overflow"
      ? input.unwindowedContextEngineMessagesForPrecheck
      : undefined;
  const unwindowedLlmBoundaryMessagesForPrecheck = unwindowedMessages
    ? normalizeMessagesForLlmBoundary(unwindowedMessages, boundaryOptions)
    : undefined;
  if (input.state.skipPromptSubmission) {
    return { ...input.state };
  }
  const preemptiveCompaction = shouldPreemptivelyCompactBeforePrompt({
    messages: input.hookMessagesForCurrentPrompt,
    unwindowedMessages: unwindowedLlmBoundaryMessagesForPrecheck,
    systemPrompt: input.systemPrompt,
    fixedTokenPressure: input.fixedTokenPressure,
    prompt: input.promptForPrecheck,
    contextTokenBudget: input.contextTokenBudget,
    reserveTokens: input.reserveTokens,
    toolResultMaxChars: input.toolResultMaxChars,
    ...(typeof input.toolSchemaTokens === "number"
      ? { toolSchemaTokens: input.toolSchemaTokens }
      : {}),
  });
  const precheckSummary = {
    result: preemptiveCompaction,
    provider: attempt.provider,
    modelId: attempt.modelId,
    messageCount: input.sessionMessageCount,
    contextTokenBudget: input.contextTokenBudget,
    reserveTokens: input.reserveTokens,
    ...(attempt.sessionId ? { sessionId: attempt.sessionId } : {}),
    ...(unwindowedMessages ? { unwindowedMessageCount: unwindowedMessages.length } : {}),
  };
  const contextBudgetStatus = buildPrePromptContextBudgetStatus(precheckSummary);
  if (preemptiveCompaction.route !== "fits") {
    // This pressure estimate never compacts or discards history.
    log.info(
      `[context-pressure-diagnostic] admitted provider attempt for ` +
        `${attempt.provider}/${attempt.modelId} route=${preemptiveCompaction.route} ` +
        `estimatedPromptTokens=${preemptiveCompaction.estimatedPromptTokens} ` +
        `promptBudgetBeforeReserve=${preemptiveCompaction.promptBudgetBeforeReserve}`,
    );
  }
  return { ...input.state, contextBudgetStatus };
}
