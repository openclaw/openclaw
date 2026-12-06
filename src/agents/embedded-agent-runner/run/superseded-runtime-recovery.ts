import type { AssistantHistoryMessage } from "../../../llm/types.js";
import { isTerminalAssistantError } from "../../../llm/utils/retry.js";
import {
  projectAgentRunAttemptTerminal,
  type AgentRunAttemptTerminal,
} from "../../agent-run-terminal-outcome.js";
import { findCliTerminalStopError } from "../../failover-error.js";
import { captureAgentPluginRuntimeRefresh } from "../../plugin-runtime-refresh.js";
import {
  isPreparedModelRuntimePublicationSupersededAssistantError,
  isPreparedModelRuntimePublicationSupersededError,
} from "../../prepared-model-runtime.errors.js";
import {
  buildAttemptReplayMetadata,
  hasAsyncActivity,
  resolveCurrentAttemptAssistant,
} from "./attempt-terminal-evidence.js";
import { resolveSettledToolBatchEvidence } from "./incomplete-turn-recovery.js";
import { readSubscriptionCompletionEvidence } from "./subscription-completion-evidence.js";
import {
  isEmbeddedRunTerminalInterrupted,
  resolveEmbeddedRunAttemptTerminalState,
} from "./terminal-outcome.js";
import type { EmbeddedRunAttemptParams, EmbeddedRunAttemptResult } from "./types.js";

export const MAX_PREPARED_RUNTIME_SUPERSEDED_RETRIES = 2;

export function canRecoverSupersededPreparedRuntimeAttempt(input: {
  terminal: AgentRunAttemptTerminal;
  terminalInterrupted: boolean;
  signalOwnedInterruption: boolean;
  attemptAssistant: AssistantHistoryMessage | undefined;
  preflightRecovery?: EmbeddedRunAttemptResult["preflightRecovery"];
  currentAttemptReplaySafe: boolean;
  allToolsProvenSettled: boolean;
  toolsAllowContinuation: boolean;
  activeItemCount: number;
  pluginHarnessOwnsTransport: boolean;
  yieldDetected: boolean;
  hasClientToolCalls: boolean;
  hasCodexAppServerFailure: boolean;
  modelRun?: boolean;
  promptMode?: string;
  supersededRetries: number;
}): boolean {
  const {
    externalAbort,
    promptError,
    promptErrorSource,
    timedOutByRunBudget,
    timedOutDuringCompaction,
    timedOutDuringToolExecution,
  } = projectAgentRunAttemptTerminal(input.terminal);
  const boundaryMaintenance =
    promptErrorSource === "precheck" && input.preflightRecovery?.pressure === "maintenance";
  const supersededPreparedRuntime = promptError
    ? isPreparedModelRuntimePublicationSupersededError(promptError)
    : isPreparedModelRuntimePublicationSupersededAssistantError(input.attemptAssistant);

  return (
    supersededPreparedRuntime &&
    input.supersededRetries < MAX_PREPARED_RUNTIME_SUPERSEDED_RETRIES &&
    !boundaryMaintenance &&
    !externalAbort &&
    !input.signalOwnedInterruption &&
    !input.terminalInterrupted &&
    !timedOutByRunBudget &&
    !timedOutDuringCompaction &&
    !timedOutDuringToolExecution &&
    !input.pluginHarnessOwnsTransport &&
    !input.yieldDetected &&
    !input.hasClientToolCalls &&
    !input.hasCodexAppServerFailure &&
    !findCliTerminalStopError(promptError) &&
    (!promptError || promptErrorSource === "prompt" || promptErrorSource === "precheck") &&
    !isTerminalAssistantError(input.attemptAssistant) &&
    input.activeItemCount === 0 &&
    input.toolsAllowContinuation &&
    (input.currentAttemptReplaySafe ||
      (input.allToolsProvenSettled && input.modelRun !== true && input.promptMode !== "none"))
  );
}

/**
 * Mirrors attempt-recovery's supersession refresh predicate at attempt finalization
 * so `agent_end` and `llm_output` stay deferred until the final attempt of the logical turn.
 */
export function shouldDeferHooksForSupersededPreparedRuntime(input: {
  attempt: Pick<EmbeddedRunAttemptParams, "abortSignal" | "modelRun" | "promptMode">;
  terminal: AgentRunAttemptTerminal;
  currentAttemptAssistant: EmbeddedRunAttemptResult["currentAttemptAssistant"];
  currentAttemptCompletedAssistant: EmbeddedRunAttemptResult["currentAttemptCompletedAssistant"];
  messagesSnapshot: EmbeddedRunAttemptResult["messagesSnapshot"];
  preflightRecovery?: EmbeddedRunAttemptResult["preflightRecovery"];
  subscription: Parameters<typeof readSubscriptionCompletionEvidence>[0] & {
    getItemLifecycle(): EmbeddedRunAttemptResult["itemLifecycle"];
    didSendDeterministicApprovalPrompt(): boolean;
  };
  yieldDetected: boolean;
  hasClientToolCalls: boolean;
}): boolean {
  const refresh = captureAgentPluginRuntimeRefresh();
  if (!refresh.isOwned()) {
    return false;
  }
  const supersededRetries = refresh.supersededRuntimeRetries();
  if (supersededRetries === undefined) {
    return false;
  }
  const attemptAssistant = resolveCurrentAttemptAssistant({
    currentAttemptAssistant: input.currentAttemptAssistant,
    currentAttemptCompletedAssistant: input.currentAttemptCompletedAssistant,
  });
  const terminalState = resolveEmbeddedRunAttemptTerminalState({
    attempt: { terminal: input.terminal, promptTimeoutOutcome: undefined },
    assistant: attemptAssistant,
    abortSignal: input.attempt.abortSignal,
  });
  const evidence = readSubscriptionCompletionEvidence(input.subscription);
  const currentReplay = buildAttemptReplayMetadata(evidence);
  const itemLifecycle = input.subscription.getItemLifecycle();
  const { promptErrorSource } = projectAgentRunAttemptTerminal(input.terminal);
  const midTurnPrecheck =
    promptErrorSource === "precheck" && input.preflightRecovery?.source === "mid-turn";
  const settledEvidence = resolveSettledToolBatchEvidence(
    {
      terminal: input.terminal,
      assistantTexts: [],
      messagesSnapshot: input.messagesSnapshot,
      toolMetas: evidence.toolMetas,
      itemLifecycle,
      didSendViaMessagingTool: evidence.didSendViaMessagingTool,
      messagingToolSentTexts: evidence.messagingToolSentTexts,
      messagingToolSentMediaUrls: evidence.messagingToolSentMediaUrls,
      messagingToolSentTargets: evidence.messagingToolSentTargets,
      didDeliverSourceReplyViaMessageTool: false,
      didSendDeterministicApprovalPrompt: input.subscription.didSendDeterministicApprovalPrompt(),
      replayMetadata: currentReplay,
    },
    { midTurn: midTurnPrecheck },
  );
  const toolsAllowContinuation =
    !settledEvidence.intentionalTermination &&
    !hasAsyncActivity(evidence.toolMetas) &&
    !input.subscription.didSendDeterministicApprovalPrompt();

  return canRecoverSupersededPreparedRuntimeAttempt({
    terminal: input.terminal,
    terminalInterrupted: isEmbeddedRunTerminalInterrupted(terminalState.outcome),
    signalOwnedInterruption: terminalState.signalOwnedInterruption,
    attemptAssistant,
    preflightRecovery: input.preflightRecovery,
    currentAttemptReplaySafe: currentReplay.replaySafe && !currentReplay.hadPotentialSideEffects,
    allToolsProvenSettled: settledEvidence.allToolsProvenSettled,
    toolsAllowContinuation,
    activeItemCount: itemLifecycle.activeCount,
    pluginHarnessOwnsTransport: false,
    yieldDetected: input.yieldDetected,
    hasClientToolCalls: input.hasClientToolCalls,
    hasCodexAppServerFailure: false,
    modelRun: input.attempt.modelRun,
    promptMode: input.attempt.promptMode,
    supersededRetries,
  });
}
