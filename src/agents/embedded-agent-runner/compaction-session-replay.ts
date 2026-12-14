import { isOpenAIResponsesApi } from "@openclaw/ai/transports";
import { floorPositiveFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { isRealConversationMessage } from "../compaction-real-conversation.js";
import { sanitizeToolUseResultPairingForModel } from "../session-transcript-repair.js";
import type { AgentSession } from "../sessions/agent-session.js";
import { estimateTokens } from "../sessions/compaction/compaction.js";
import type { SessionManager } from "../sessions/session-manager.js";
import type { TranscriptPolicy } from "../transcript-policy.types.js";
import { buildBeforeCompactionHookMetrics } from "./compaction-hook-metrics.js";
import { getHistoryLimitFromSessionKey, limitHistoryTurns } from "./history.js";
import type { PreparedCompactionRuntime } from "./prepared-compaction-runtime.js";
import { sanitizeSessionHistory, validateReplayTurns } from "./replay-history.js";

export async function prepareCompactionSessionReplay({
  runtime,
  session,
  sessionManager,
  policy: transcriptPolicy,
}: {
  runtime: PreparedCompactionRuntime;
  session: AgentSession;
  sessionManager: SessionManager;
  policy: TranscriptPolicy;
}) {
  const { params, effectiveModel, modelId, provider, effectiveWorkspace, allowedToolNames } =
    runtime;
  const responsesApi = isOpenAIResponsesApi(effectiveModel.api);
  const replayContext = () => ({
    modelApi: effectiveModel.api,
    modelId,
    provider,
    config: params.config,
    workspaceDir: effectiveWorkspace,
    env: process.env,
    model: effectiveModel,
    sessionId: params.sessionId,
    policy: transcriptPolicy,
  });
  const prior = await sanitizeSessionHistory({
    ...replayContext(),
    messages: session.messages,
    allowedToolNames,
    sessionManager,
    preserveLatestAssistantThinking: false,
  });
  const validated = await validateReplayTurns({
    ...replayContext(),
    messages: prior,
  });
  session.agent.state.messages = validated;
  const originalMessages = session.messages;
  const truncated = limitHistoryTurns(
    session.messages,
    getHistoryLimitFromSessionKey(params.sessionKey, params.config, {
      accountId: params.agentAccountId,
      peerId: params.conversationRoutePeerId,
      chatType: params.chatType,
    }),
  );
  const limited = transcriptPolicy.repairToolUseResultPairing
    ? sanitizeToolUseResultPairingForModel(truncated, responsesApi)
    : truncated;
  if (limited.length > 0) {
    session.agent.state.messages = limited;
  }
  const hasRealConversation = session.messages.some((message, index, allMessages) =>
    isRealConversationMessage(message, allMessages, index),
  );
  const beforeHookMetrics = buildBeforeCompactionHookMetrics({
    originalMessages,
    currentMessages: session.messages,
    observedTokenCount: floorPositiveFiniteNumber(params.currentTokenCount),
    estimateTokensFn: estimateTokens,
  });

  return { hasRealConversation, beforeHookMetrics };
}
