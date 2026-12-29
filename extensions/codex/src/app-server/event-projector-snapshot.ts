import type { AgentMessage } from "openclaw/plugin-sdk/agent-harness-runtime";
import { projectAgentHarnessTranscriptMessageForDisplay } from "openclaw/plugin-sdk/agent-harness-runtime";
import type { AssistantMessage } from "openclaw/plugin-sdk/llm";
import { asDateTimestampMs } from "openclaw/plugin-sdk/number-runtime";
import type { CodexRunAttemptParams } from "./attempt-params.js";
import type { CodexAssistantProjection } from "./event-projector-assistant.js";
import { applyCodexTranscriptTaint } from "./transcript-mirror-attestation.js";
import { attachCodexMirrorIdentity } from "./upstream-prompt-provenance.js";
import { promptSnapshot } from "./user-prompt-message.js";

export function buildCodexMessagesSnapshot(params: {
  runParams: CodexRunAttemptParams;
  turnId: string;
  upstreamUserText: string | undefined;
  reasoningMessages: readonly AssistantMessage[];
  asyncMessages: ReadonlyArray<{ itemId: string; message: AssistantMessage }>;
  commentaryMessages: ReadonlyArray<{ itemId: string; message: AssistantMessage }>;
  assistantMessages?: ReadonlyArray<{ itemId: string; message: AssistantMessage }>;
  toolMessages: readonly AgentMessage[];
  steeringMessages?: readonly AgentMessage[];
  lastAssistant: AssistantMessage | undefined;
  turnTainted?: boolean;
}): AgentMessage[] {
  const messages = promptSnapshot(params.runParams, params.turnId, params.upstreamUserText);
  const commentaryMessages =
    params.runParams.config?.ui?.prefs?.chatPersistCommentary === false
      ? []
      : params.commentaryMessages.map(({ itemId, message }) =>
          attachCodexMirrorIdentity(message, `${params.turnId}:commentary:${itemId}`),
        );
  const asyncMessages = params.asyncMessages.map(({ itemId, message }) =>
    attachCodexMirrorIdentity(message, `${params.turnId}:async:${itemId}`),
  );
  const visibleWorkMessages = [
    ...params.reasoningMessages,
    ...commentaryMessages,
    ...asyncMessages,
    ...(params.assistantMessages ?? []).map(({ itemId, message }) =>
      attachCodexMirrorIdentity(message, `${params.turnId}:assistant:${itemId}`),
    ),
    ...params.toolMessages,
    ...(params.steeringMessages ?? []),
  ].toSorted(
    (left, right) =>
      (asDateTimestampMs(left.timestamp) ?? 0) - (asDateTimestampMs(right.timestamp) ?? 0),
  );
  messages.push(...visibleWorkMessages);
  if (params.lastAssistant) {
    const assistant = applyCodexTranscriptTaint(params.lastAssistant, {
      tainted: params.turnTainted === true,
    });
    messages.push(attachCodexMirrorIdentity(assistant, `${params.turnId}:assistant`));
  }
  const taint = { tainted: false };
  return messages.map((message) =>
    projectAgentHarnessTranscriptMessageForDisplay({
      hidden: params.runParams.privateCompletion === true || params.runParams.trigger === "memory",
      privateCompletion: params.runParams.privateCompletion,
      inputProvenance: params.runParams.inputProvenance,
      message: applyCodexTranscriptTaint(message, taint),
    }),
  );
}

export function buildCodexSteeringMessagesSnapshot(params: {
  steerId: string;
  runParams: CodexRunAttemptParams;
  turnId: string;
  upstreamUserText: string | undefined;
  completedItemIds: ReadonlySet<string>;
  reasoningMessages: readonly AssistantMessage[];
  assistantProjection: CodexAssistantProjection;
  toolMessages: readonly AgentMessage[];
}): AgentMessage[] {
  const asyncMessages = params.assistantProjection
    .collectAsyncMessages()
    .filter(({ itemId }) => params.completedItemIds.has(itemId));
  const commentaryMessages = params.assistantProjection
    .collectCommentaryMessages()
    .filter(({ itemId }) => params.completedItemIds.has(itemId));
  const assistantMessages = params.assistantProjection.collectSteeringAssistantMessages(
    params.completedItemIds,
    { tokenUsage: undefined, aborted: false, promptError: undefined },
    params.steerId,
  );
  return buildCodexMessagesSnapshot({
    runParams: params.runParams,
    turnId: params.turnId,
    upstreamUserText: params.upstreamUserText,
    reasoningMessages: params.reasoningMessages,
    asyncMessages,
    commentaryMessages,
    assistantMessages,
    toolMessages: params.toolMessages,
    lastAssistant: undefined,
  }).filter((message) => message.role !== "user");
}
