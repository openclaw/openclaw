import {
  normalizeSessionProjectionRunId,
  readAssistantStreamSegmentIdentity,
  readSessionMessageIdentity,
  readSessionMessageSequence,
} from "@openclaw/gateway-client/browser";
import { asNonArrayRecord } from "@openclaw/normalization-core/record-coerce";
import { readPluginNoticeView } from "../../../../src/shared/plugin-notice.js";
import { extractText } from "../../lib/chat/message-extract.ts";
import { normalizeRoleForGrouping } from "../../lib/chat/message-normalizer.ts";
import { resolveChatAgentId } from "./chat-agent-id.ts";
import { hasNestedAutomationCreationCall } from "./chat-automation-projection-loader.ts";
import type { ChatState } from "./chat-state-contract.ts";
import {
  type ChatHistoryDelta,
  createChatHistoryDelta,
  getChatRunProjection,
  getChatSessionProjection,
  readChatSessionProjectionScope,
  reduceChatSessionProjection,
  setActiveChatRun,
} from "./history-merge.ts";
import { persistedSteerTargetRunId } from "./stream-causal-boundary.ts";
import { prunePersistedAssistantStreamSegments } from "./stream-segment-pruning.ts";
import { buildToolStreamIdentity, extractToolMessageRefs } from "./tool-stream-identity.ts";
import { resetToolStreamRun } from "./tool-stream-state.ts";

type SessionMessageApplySource =
  | { kind: "history-delta"; delta?: ChatHistoryDelta }
  | { kind: "live"; activeRunId: string | null };

export function applyHistoryDeltaMessages(
  state: ChatState,
  payloads: readonly unknown[],
  runActive: boolean | undefined,
) {
  if (!payloads.length) {
    return getChatSessionProjection(state);
  }
  const scope = readChatSessionProjectionScope(state, { agentId: resolveChatAgentId(state) });
  const delta = createChatHistoryDelta(state, scope);
  const source = { kind: "history-delta", delta } as const;
  for (const payload of payloads) {
    applySessionMessagePayload(state, payload, runActive, source);
  }
  return delta.finish();
}

export function applySessionMessagePayload(
  state: ChatState,
  payload: unknown,
  runActive: boolean | undefined,
  source: SessionMessageApplySource,
): void {
  const delta = source.kind === "history-delta" ? source.delta : undefined;
  const event = asNonArrayRecord(payload);
  const sourceMessage = event.message;
  const sourceRecord = asNonArrayRecord(sourceMessage);
  const sourceMetadata = asNonArrayRecord(sourceRecord["__openclaw"]);
  const incoming = readSessionMessageIdentity(sourceMessage, event);
  if (!incoming) {
    return;
  }
  const isAssistant = incoming.role === "assistant";
  const scope =
    delta?.scope ?? readChatSessionProjectionScope(state, { agentId: resolveChatAgentId(state) });
  const producerRunId =
    incoming.runId === normalizeSessionProjectionRunId(event.runId ?? sourceMetadata.runId)
      ? incoming.runId
      : null;
  let assistantOwnerRunId: string | null = null;
  if (
    source.kind === "live" &&
    incoming.role !== "user" &&
    !(incoming.id && !incoming.isImported && readPluginNoticeView(sourceRecord))
  ) {
    const isPreviousRunAssistant =
      isAssistant &&
      incoming.sequence !== null &&
      incoming.runId &&
      source.activeRunId &&
      incoming.runId !== source.activeRunId;
    if (!isPreviousRunAssistant) {
      const ownedMessage = incoming.id && !incoming.isImported;
      const ownedProducer = ownedMessage && incoming.sequence !== null && producerRunId;
      const nestedAutomationCreation =
        ownedProducer &&
        incoming.role === "custom" &&
        hasNestedAutomationCreationCall(sourceRecord);
      let ownerRunId: string | null = null;
      if (
        ownedMessage &&
        (isAssistant
          ? producerRunId || (!incoming.runId && runActive !== true)
          : nestedAutomationCreation ||
            (ownedProducer && normalizeRoleForGrouping(incoming.role) === "tool"))
      ) {
        const recent = state.lastLocalTerminalReconcile;
        ownerRunId =
          source.activeRunId || (recent?.sessionKey === state.sessionKey ? recent.runId : null);
        if (producerRunId) {
          if (producerRunId !== ownerRunId) {
            ownerRunId = null;
          }
        } else if (ownerRunId && !source.activeRunId) {
          const projectedText = extractText(
            getChatSessionProjection(state, scope).runs[ownerRunId]?.message,
          )?.trim();
          if (!projectedText || projectedText !== extractText(sourceMessage)?.trim()) {
            ownerRunId = null;
          }
        }
      }
      assistantOwnerRunId = isAssistant ? ownerRunId : null;
      if (!ownerRunId) {
        const deliveryMirror = asNonArrayRecord(sourceRecord.openclawDeliveryMirror);
        if (
          !isAssistant ||
          source.activeRunId ||
          !ownedProducer ||
          deliveryMirror.kind !== "message-tool-source-reply" ||
          deliveryMirror.final !== false
        ) {
          return;
        }
      }
    }
  }
  if (
    incoming.isImported &&
    !incoming.externalSource &&
    readSessionMessageSequence(sourceMessage) === null
  ) {
    return;
  }
  if (!incoming.id && !incoming.idempotencyKey && incoming.sequence === null) {
    return;
  }
  const message = {
    ...sourceRecord,
    __openclaw: {
      ...sourceMetadata,
      ...(incoming.id ? { id: incoming.id } : {}),
      ...(incoming.idempotencyKey ? { idempotencyKey: incoming.idempotencyKey } : {}),
      ...(incoming.sequence !== null ? { seq: incoming.sequence } : {}),
      ...(producerRunId ? { runId: producerRunId } : {}),
    },
  };
  const envelope = assistantOwnerRunId ? { ...event, runId: assistantOwnerRunId } : event;
  let accepted: boolean;
  if (delta) {
    accepted = delta.apply(message, envelope);
  } else {
    const projection = reduceChatSessionProjection(
      state,
      { type: "messagePersisted", message, envelope },
      { scope, runActive },
    );
    accepted = isAssistant && projection.messages.includes(message);
  }
  if (isAssistant && accepted) {
    prunePersistedAssistantStreamSegments(state, message);
    const committedPreamble =
      assistantOwnerRunId &&
      state.chatStream &&
      sourceRecord.stopReason === "toolUse" &&
      incoming.sequence !== null &&
      extractText(message) === state.chatStream &&
      extractToolMessageRefs(message).some(({ id }) => {
        const call = state.toolStreamById.get(buildToolStreamIdentity(assistantOwnerRunId, id));
        if (!call) {
          return false;
        }
        const sequence = getChatRunProjection(state, assistantOwnerRunId)?.seq;
        if (call.widgetLeadingTextSeq !== undefined && call.widgetLeadingTextSeq !== sequence) {
          return false;
        }
        const bound = state.chatStreamSegments.findIndex(
          (part) =>
            !part.itemId &&
            part.runId === assistantOwnerRunId &&
            part.toolCallId === id &&
            part.text === state.chatStream,
        );
        if (bound >= 0) {
          state.chatStreamSegments = state.chatStreamSegments.toSpliced(bound, 1);
        }
        return bound >= 0 || !call.resultReceived;
      });
    if (
      assistantOwnerRunId &&
      (runActive === false ||
        committedPreamble ||
        ((normalizeSessionProjectionRunId(event.runId) === assistantOwnerRunId ||
          incoming.idempotencyKey === `cli-assistant:${assistantOwnerRunId}`) &&
          !readAssistantStreamSegmentIdentity(message)))
    ) {
      state.chatStream = null;
      state.chatStreamStartedAt = null;
      if (runActive === false) {
        resetToolStreamRun(state, assistantOwnerRunId, { preserveInlineViews: true });
      }
    }
  }
  const steerTargetRunId = persistedSteerTargetRunId(message);
  const currentRunId = state.chatRunId;
  if (
    incoming.role === "user" &&
    (runActive === true || (runActive === undefined && currentRunId === steerTargetRunId)) &&
    incoming.runId &&
    steerTargetRunId &&
    (!currentRunId || currentRunId === steerTargetRunId || currentRunId === incoming.runId)
  ) {
    setActiveChatRun(state, steerTargetRunId);
  }
}
