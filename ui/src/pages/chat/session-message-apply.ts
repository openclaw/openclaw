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
  getChatRunProjection,
  getChatSessionProjection,
  readChatSessionProjectionScope,
  reduceChatSessionProjection,
} from "./history-merge.ts";
import { persistedSteerTargetRunId } from "./stream-causal-boundary.ts";
import { prunePersistedAssistantStreamSegments } from "./stream-segment-pruning.ts";
import { buildToolStreamIdentity, extractToolMessageRefs } from "./tool-stream-identity.ts";
import { resetToolStreamRun } from "./tool-stream-state.ts";

type SessionMessageApplySource =
  | { kind: "history-delta" }
  | { kind: "live"; activeRunId: string | null };

/** Apply one durable session.message payload through the pane-owned transcript reducer. */
export function applySessionMessagePayload(
  state: ChatState,
  payload: unknown,
  runActive: boolean | undefined,
  source: SessionMessageApplySource,
): { runId: string; message: Record<string, unknown> } | undefined {
  const event = asNonArrayRecord(payload);
  const sourceMessage = event.message;
  const sourceRecord = asNonArrayRecord(sourceMessage);
  const sourceMetadata = asNonArrayRecord(sourceRecord["__openclaw"]);
  const incoming = readSessionMessageIdentity(sourceMessage, event);
  if (!incoming) {
    return undefined;
  }
  const isAssistant = incoming.role === "assistant";
  const scope = readChatSessionProjectionScope(state, { agentId: resolveChatAgentId(state) });
  // Producer ownership cannot come from a client correlation key or override a conflict.
  const producerRunId =
    incoming.runId === normalizeSessionProjectionRunId(event.runId ?? sourceMetadata.runId)
      ? incoming.runId
      : null;
  let assistantOwnerRunId: string | null = null;
  // A plugin notice is an independent transcript row, never the active turn's reply.
  const isLiveNotice = incoming.id && !incoming.isImported && readPluginNoticeView(sourceRecord);
  if (source.kind === "live" && incoming.role !== "user" && !isLiveNotice) {
    const isPreviousRunAssistant =
      isAssistant &&
      incoming.sequence !== null &&
      incoming.runId &&
      source.activeRunId &&
      incoming.runId !== source.activeRunId;
    if (!isPreviousRunAssistant) {
      const ownedMessage = incoming.id && !incoming.isImported;
      const ownedProducer = ownedMessage && incoming.sequence !== null && producerRunId;
      // Code Mode commits each creation result before emitting optional tool progress.
      // Apply that receipt now instead of waiting for the terminal history refresh.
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
        // Persisted replies can follow terminal delivery. Only an exact producer
        // or the matching legacy reply may reuse the pane's terminal tombstone.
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
        // Unadopted setup replies own display, never an unrelated assistant stream.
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
  // Partial import provenance cannot turn an envelope position into durable
  // transcript identity; only the persisted row can prove its source order.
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
  const projection = reduceChatSessionProjection(
    state,
    {
      type: "messagePersisted",
      message,
      envelope: assistantOwnerRunId ? { ...event, runId: assistantOwnerRunId } : event,
    },
    { scope, runActive },
  );
  if (isAssistant && projection.messages.includes(message)) {
    prunePersistedAssistantStreamSegments(state, message);
    // A native assistant tool-use row carries its own preamble before the Gateway
    // sends the empty replacement delta. A replay or another call must not take
    // a later tail just because it contains the same words.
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
    // Terminal rows replace the live tail; keyed commentary replaces only its segment.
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
    state.chatRunId = steerTargetRunId;
  }
  if (
    assistantOwnerRunId &&
    producerRunId === normalizeSessionProjectionRunId(event.runId) &&
    incoming.id &&
    incoming.sequence !== null &&
    !incoming.isImported &&
    !readAssistantStreamSegmentIdentity(message) &&
    projection.messages.includes(message)
  ) {
    return { runId: assistantOwnerRunId, message };
  }
  return undefined;
}
