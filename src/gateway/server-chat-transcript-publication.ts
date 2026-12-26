import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { isIntermediateAssistantTranscriptMessage } from "../agents/embedded-agent-runner/message-visibility.js";
import {
  emitAgentEventForOwner,
  emitAgentEventForRunContext,
  readAgentAssistantSource,
  type AgentEventRuntimePayload,
} from "../infra/agent-events.js";
import { getAgentRunContext } from "../infra/agent-run-registry.js";
import { formatErrorMessage } from "../infra/errors.js";
import { logError } from "../logger.js";
import {
  readSessionTranscriptRunId,
  resolveTerminalAssistantTranscriptRunId,
  type InternalSessionTranscriptUpdate,
} from "../sessions/transcript-events.js";
import { ASSISTANT_DISPLAY_CONTENT_FIELD } from "../shared/assistant-display-content.js";
import {
  extractAssistantPhaseText,
  extractAssistantTranscriptSourceText,
  isSilentAssistantTranscriptMessage,
} from "../shared/chat-message-content.js";
import {
  hasAssistantDisplayableNonTextContent,
  hasTranscriptMediaFacts,
} from "./chat-display-projection.helpers.js";
import { isSupersededSource, replyDigest } from "./server-chat-buffer.js";
import { isChatAbortMarkerCurrent, type ChatRunState } from "./server-chat-state.js";
import { readTranscriptMessageIdempotencyKey } from "./session-transcript-entry-message.js";

type PendingPublication = {
  pending: number;
  isCurrent: () => boolean;
  delta?: () => void;
  terminal?: () => void;
};

export function createChatTranscriptPublication(params: {
  chatRunState: ChatRunState;
  agentRunSeq: Map<string, number>;
  flush: (
    sessionKey: string,
    agentId: string | undefined,
    clientRunId: string,
    sourceRunId: string,
    seq: number,
    options: { controlUiVisible?: boolean },
  ) => void;
}) {
  const { chatRunState, agentRunSeq } = params;
  const publications = new Set<Promise<void>>();
  const pendingByRun = new Map<string, PendingPublication>();
  const currentPublication = (runId: string): PendingPublication | undefined => {
    const pending = pendingByRun.get(runId);
    if (pending && !pending.isCurrent()) {
      pendingByRun.delete(runId);
      return undefined;
    }
    return pending;
  };
  return {
    holdDelta: (runId: string, publish: () => void): boolean => {
      const pending = currentPublication(runId);
      if (!pending) {
        return false;
      }
      const run = chatRunState.runs.get(runId);
      pending.delta = () => {
        if (chatRunState.runs.get(runId) === run && run?.bufferIsCurrent?.() !== false) {
          publish();
        }
      };
      return true;
    },
    holdTerminal: (runId: string, publish: () => void): boolean => {
      const pending = currentPublication(runId);
      if (!pending) {
        return false;
      }
      pending.terminal = publish;
      return true;
    },
    drain: async () => {
      await Promise.allSettled(publications);
    },
    observeAgentEvent: (
      event: AgentEventRuntimePayload,
      clientRunId: string,
      isCurrent: () => boolean,
    ) => {
      if (chatRunState.runs.get(clientRunId)?.bufferIsCurrent?.() === false) {
        chatRunState.clearRun(clientRunId);
        agentRunSeq.delete(event.runId);
      }
      const { itemId, text } = event.data;
      if (event.stream !== "thinking" || typeof itemId !== "string" || typeof text !== "string") {
        return;
      }
      const context = getAgentRunContext(event.runId);
      if (!context) {
        return;
      }
      const items = (chatRunState.getOrCreate(clientRunId).assistantItems ??= new Map());
      const item = items.get(itemId) ?? {};
      const { runId, contextClaimId, lifecycleGeneration } = event;
      const { sessionKey, sessionId } = context;
      item.publishThinkingReceipt ??= (
        messageId: string,
        targetSessionKey?: string,
        targetSessionId?: string,
      ) => {
        if (
          targetSessionKey !== sessionKey ||
          (sessionId && targetSessionId !== sessionId) ||
          !isCurrent() ||
          getAgentRunContext(runId) !== context
        ) {
          return;
        }
        const receipt = {
          runId,
          lifecycleGeneration,
          stream: "thinking",
          data: { phase: "persisted", itemId, messageId, messageRunId: runId },
        };
        if (contextClaimId) {
          emitAgentEventForOwner(receipt, contextClaimId);
        } else {
          emitAgentEventForRunContext(receipt, context);
        }
      };
      items.set(itemId, item);
    },
    retireTranscript: (event: InternalSessionTranscriptUpdate, publication?: Promise<boolean>) => {
      const sourceRunId = readSessionTranscriptRunId(event.message);
      const message = asNullableRecord(event.message);
      if (!sourceRunId || message?.role !== "assistant") {
        return;
      }
      const link = chatRunState.registry.peek(sourceRunId);
      const clientRunId = link?.clientRunId ?? sourceRunId;
      const context = getAgentRunContext(sourceRunId);
      const sessionKey = link?.sessionKey ?? context?.sessionKey;
      const source = readAgentAssistantSource(event.message);
      const mirrorKey = readTranscriptMessageIdempotencyKey(event.message);
      const itemIds = [...(event.assistantItemIds ?? []), ...(mirrorKey ? [mirrorKey] : [])];
      const content = message.content;
      if (
        event.messageId !== undefined &&
        Array.isArray(content) &&
        content.some((block) => asNullableRecord(block)?.type === "thinking")
      ) {
        for (const itemId of source?.itemId ? [source.itemId] : (event.assistantItemIds ?? [])) {
          const publish =
            chatRunState.runs.get(sourceRunId)?.assistantItems?.get(itemId)
              ?.publishThinkingReceipt ??
            chatRunState.runs.get(clientRunId)?.assistantItems?.get(itemId)?.publishThinkingReceipt;
          publish?.(event.messageId, event.sessionKey, event.sessionId);
        }
      }
      if (
        (!source && itemIds.length === 0) ||
        !sessionKey ||
        sessionKey !== event.sessionKey ||
        (context?.sessionId && context.sessionId !== event.sessionId)
      ) {
        return;
      }
      const run = chatRunState.getOrCreate(clientRunId);
      if (run.bufferIsCurrent?.() === false || isChatAbortMarkerCurrent(run.abortMarker, link)) {
        return;
      }
      const occurrence = run.assistantOccurrenceId;
      const current = occurrence ? run.assistantItems?.get(occurrence) : undefined;
      const targetsCurrent =
        occurrence && (source ? source.itemId === occurrence : itemIds.includes(occurrence));
      const display = message[ASSISTANT_DISPLAY_CONTENT_FIELD];
      const committedSeq = event.anchor ? event.anchor.activeMessagePosition + 1 : event.messageSeq;
      const committedSource =
        source &&
        source.committedMessageSeq !== undefined &&
        !isSupersededSource(run, source) &&
        (event.messageId === undefined || event.messageId === source.committedMessageId) &&
        (committedSeq === undefined || committedSeq === source.committedMessageSeq)
          ? source
          : undefined;
      const displayed = Array.isArray(display)
        ? { phase: message.phase, content: display }
        : message;
      const text =
        targetsCurrent || committedSource ? extractAssistantPhaseText(displayed) : undefined;
      const matches =
        targetsCurrent &&
        text &&
        current?.start !== undefined &&
        !run.rawOffset &&
        current.end === run.rawBuffer?.length &&
        text === run.rawBuffer?.slice(current.start);
      const previousRevision =
        targetsCurrent &&
        current?.revision === "replacement" &&
        (source && current.source
          ? current.source !== committedSource
          : (source || mirrorKey !== occurrence) &&
            !matches &&
            Boolean(text || extractAssistantTranscriptSourceText(message)));
      const ids = previousRevision ? itemIds.filter((id) => id !== occurrence) : itemIds;
      const changed = source
        ? !previousRevision && chatRunState.retireSource(clientRunId, source)
        : chatRunState.retireBuffer(clientRunId, ids);
      const publicationIds = source?.itemId ? (previousRevision ? [] : [source.itemId]) : ids;
      const items = run.assistantItems;
      const retired = publicationIds.map((id) => items?.get(id));
      for (const item of retired) {
        if (item?.committed) {
          item.receiptKey = mirrorKey;
          item.receiptId = event.messageId ?? committedSource?.committedMessageId;
        }
      }
      const eligibleText =
        message.display !== false &&
        message.endTurn !== false &&
        (message.stopReason === undefined ||
          message.stopReason === "stop" ||
          message.stopReason === "end_turn") &&
        resolveTerminalAssistantTranscriptRunId(message, sourceRunId) &&
        !isIntermediateAssistantTranscriptMessage(message) &&
        !isSilentAssistantTranscriptMessage(message) &&
        !hasAssistantDisplayableNonTextContent(displayed) &&
        !hasTranscriptMediaFacts(message)
          ? text
          : undefined;
      if (committedSource?.itemId && !previousRevision) {
        const owner = items?.get(committedSource.itemId);
        if (owner?.committed && (!owner.source || owner.source === committedSource)) {
          owner.source = committedSource;
          owner.lastCommit = {
            receipt: committedSource,
            messageId: committedSource.committedMessageId,
            messageSeq: committedSource.committedMessageSeq,
          };
          owner.deferredReply =
            owner.end === undefined && eligibleText
              ? {
                  length: eligibleText.length,
                  digest: replyDigest(eligibleText),
                  idempotencyKey: mirrorKey,
                }
              : undefined;
        }
      }
      if (
        mirrorKey &&
        (previousRevision ||
          retired.some(
            (item) =>
              item?.revision === "pre-tool" ||
              (!targetsCurrent &&
                typeof item?.end === "number" &&
                current?.start !== undefined &&
                item.end <= current.start),
          ))
      ) {
        (run.supersededReceipts ??= new Set()).add(mirrorKey);
      }
      if (publication) {
        const pending: PendingPublication = currentPublication(clientRunId) ?? {
          pending: 0,
          isCurrent: () => {
            const currentContext = getAgentRunContext(sourceRunId);
            const currentLink = chatRunState.registry.peek(sourceRunId);
            const queuedSuccessor =
              currentLink !== undefined &&
              currentLink.clientRunId !== clientRunId &&
              currentLink.sessionKey === sessionKey &&
              (currentLink.agentId ?? currentContext?.agentId ?? event.agentId) === event.agentId;
            return (
              (!currentContext ||
                currentContext === context ||
                (queuedSuccessor &&
                  event.sessionId !== undefined &&
                  currentContext.sessionId === event.sessionId)) &&
              (!currentLink || currentLink === link || queuedSuccessor)
            );
          },
        };
        pending.pending += 1;
        pendingByRun.set(clientRunId, pending);
        const release = (published: boolean) => {
          for (const item of retired) {
            if (item) {
              item.published = published || item.published === true;
            }
          }
          if (run.assistantItems === items) {
            if (run.display) {
              run.display.reset = true;
            }
            if (!published && retired.some((item) => item?.published === false)) {
              run.liveTextEpoch = { ...run.liveTextEpoch, transcriptHandoff: undefined };
            }
          }
          pending.pending -= 1;
          if (pending.pending > 0 || pendingByRun.get(clientRunId) !== pending) {
            return;
          }
          pendingByRun.delete(clientRunId);
          if (!pending.isCurrent()) {
            return;
          }
          if (pending.terminal) {
            pending.terminal();
          } else {
            pending.delta?.();
          }
        };
        const settled = publication
          .then(release, () => release(false))
          .catch((error: unknown) => {
            logError(`gateway: deferred chat publication failed: ${formatErrorMessage(error)}`);
          });
        publications.add(settled);
        void settled.then(() => publications.delete(settled));
      }
      if (
        !changed &&
        !matches &&
        !(publication && retired.some((item) => item?.published === false))
      ) {
        return;
      }
      run.liveTextEpoch = { ...run.liveTextEpoch, transcriptHandoff: true };
      const item = occurrence ? items?.get(occurrence) : undefined;
      if (occurrence && item?.committed && retired.includes(item)) {
        delete run.liveTextEpoch.terminalReply;
        if (matches && item.revision !== "pre-tool" && eligibleText) {
          run.liveTextEpoch.terminalReply = { occurrence, idempotencyKey: mirrorKey };
        }
      }
      params.flush(
        sessionKey,
        link?.agentId ?? context?.agentId,
        clientRunId,
        sourceRunId,
        agentRunSeq.get(sourceRunId) ?? 0,
        { controlUiVisible: context?.isControlUiVisible },
      );
    },
  };
}
