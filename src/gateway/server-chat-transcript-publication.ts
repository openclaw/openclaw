import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { getTranscriptMessageRole } from "../agents/embedded-agent-runner/message-visibility.js";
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
  type InternalSessionTranscriptUpdate,
} from "../sessions/transcript-events.js";
import { isChatAbortMarkerCurrent, type ChatRunState } from "./server-chat-state.js";
import { readTranscriptMessageIdempotencyKey } from "./session-transcript-entry-message.js";

type PendingPublication = {
  pending: number;
  isCurrent: () => boolean;
  delta?: () => void;
  terminal?: () => void;
};

export function readSavedAssistantItemIds(event: InternalSessionTranscriptUpdate): string[] {
  if (getTranscriptMessageRole(event.message) !== "assistant") {
    return [];
  }
  const mirrorKey = readTranscriptMessageIdempotencyKey(event.message);
  return [...(event.assistantItemIds ?? []), ...(mirrorKey ? [mirrorKey] : [])];
}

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
      const message = asNullableRecord(event.message);
      const metadata = asNullableRecord(message?.["__openclaw"]);
      const steerTargetRunId =
        getTranscriptMessageRole(event.message) === "user" &&
        typeof metadata?.steerTargetRunId === "string"
          ? metadata.steerTargetRunId
          : undefined;
      if (steerTargetRunId && publication) {
        const link = chatRunState.registry.peek(steerTargetRunId);
        const context = getAgentRunContext(steerTargetRunId);
        const clientRunId = link?.clientRunId ?? steerTargetRunId;
        const sessionKey = link?.sessionKey ?? context?.sessionKey;
        const run = chatRunState.runs.get(clientRunId);
        if (
          !run ||
          !sessionKey ||
          sessionKey !== event.sessionKey ||
          (context?.sessionId && context.sessionId !== event.sessionId) ||
          run.bufferIsCurrent?.() === false ||
          isChatAbortMarkerCurrent(run.abortMarker, link)
        ) {
          return;
        }
        const pending: PendingPublication = currentPublication(clientRunId) ?? {
          pending: 0,
          isCurrent: () => {
            const currentLink = chatRunState.registry.peek(steerTargetRunId);
            const currentContext = getAgentRunContext(steerTargetRunId);
            return (
              chatRunState.runs.get(clientRunId) === run &&
              (!currentLink || currentLink === link) &&
              (!currentContext || currentContext === context)
            );
          },
        };
        pending.pending += 1;
        pendingByRun.set(clientRunId, pending);
        const release = () => {
          pending.pending -= 1;
          if (pending.pending > 0 || pendingByRun.get(clientRunId) !== pending) {
            return;
          }
          pendingByRun.delete(clientRunId);
          if (pending.isCurrent()) {
            if (pending.terminal) {
              pending.terminal();
            } else {
              pending.delta?.();
            }
          }
        };
        const settled = publication.then(release, release).catch((error: unknown) => {
          logError(`gateway: deferred chat publication failed: ${formatErrorMessage(error)}`);
        });
        publications.add(settled);
        void settled.then(() => publications.delete(settled));
        return;
      }
      const sourceRunId = readSessionTranscriptRunId(event.message);
      if (!sourceRunId || getTranscriptMessageRole(event.message) !== "assistant") {
        return;
      }
      const link = chatRunState.registry.peek(sourceRunId);
      const clientRunId = link?.clientRunId ?? sourceRunId;
      const context = getAgentRunContext(sourceRunId);
      const sessionKey = link?.sessionKey ?? context?.sessionKey;
      const source = readAgentAssistantSource(event.message);
      const itemIds = readSavedAssistantItemIds(event);
      const content = asNullableRecord(event.message)?.content;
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
      const changed = source
        ? chatRunState.retireSource(clientRunId, source)
        : chatRunState.retireBuffer(clientRunId, itemIds);
      const publicationIds = source?.itemId ? [source.itemId] : itemIds;
      if (publication) {
        const items = run.assistantItems;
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
          for (const id of publicationIds) {
            const item = items?.get(id);
            if (item) {
              item.published = published || item.published === true;
            }
          }
          if (run.assistantItems === items && run.display) {
            run.display.reset = true;
            if (!published && publicationIds.some((id) => items?.get(id)?.published === false)) {
              run.liveTextEpoch = {};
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
        !(
          publication &&
          publicationIds.some((id) => run.assistantItems?.get(id)?.published === false)
        )
      ) {
        return;
      }
      run.liveTextEpoch = { transcriptHandoff: true };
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
