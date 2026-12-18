import { DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS } from "@openclaw/gateway-client/browser";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import {
  nativeHistoryMessageSourceId,
  oldestNativeHistoryMessage,
} from "../../lib/chat/history-message-identity.ts";
import { visibleChatHistoryMessages } from "../../lib/chat/message-visibility.ts";
import {
  isUiSelectedGlobalSessionKey,
  resolveUiSelectedSessionAgentId,
} from "../../lib/sessions/session-key.ts";
import { subscribeToSharedRequest } from "../../lib/shared-request-subscription.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import {
  chatHistoryRequestParams,
  CHAT_HISTORY_COMPACT_LIMIT,
  CHAT_HISTORY_COMPACT_TOOL_RESULT_MAX_CHARS,
  CHAT_HISTORY_REQUEST_MAX_BYTES,
  CHAT_HISTORY_TOOL_RESULT_MAX_CHARS,
} from "./chat-history-request-params.ts";
import { retryChatHistoryRead } from "./chat-history-retry.ts";
import {
  type ChatHistoryResult,
  type ChatHistoryObservation,
  type ObservedChatHistoryResponse,
  type ChatHistoryResponse,
  isHistoryCursor,
  attachHistoryActivity,
} from "./chat-history-snapshot.ts";
import { matchesChatHistoryTarget, type InitialChatHistoryReceipt } from "./chat-history-state.ts";
import type { ChatHistorySessions, ChatState } from "./chat-state-contract.ts";
import type { ChatHistoryState } from "./chat-transcript-metadata.ts";
import type { ChatHistoryRunObservation } from "./run-lifecycle.ts";
import { resolveChatSnapshotKey } from "./session-snapshot-key.ts";
export { chatHistoryRequestParams } from "./chat-history-request-params.ts";

export function captureChatHistoryRun(
  state: ChatState,
  isCurrent: () => boolean,
): ChatHistoryRunObservation | undefined {
  const runId = state.chatRunId;
  const sessionId = state.currentSessionId;
  const generation = state.chatRunLifecycleGeneration ?? 0;
  return isCurrent() && runId && sessionId
    ? {
        runId,
        sessionId,
        isCurrent: () =>
          isCurrent() &&
          state.chatRunId === runId &&
          (state.chatRunLifecycleGeneration ?? 0) === generation &&
          state.currentSessionId === sessionId,
      }
    : undefined;
}

export const CHAT_HISTORY_OLDER_PAGE_LIMIT = 1000;
const CHAT_HISTORY_OLDER_PAGE_MAX_BYTES = 3 * 1024 * 1024;

type SharedChatHistoryResponse = ChatHistoryResponse & {
  observation?: Omit<ChatHistoryObservation, "run">;
  consumersAtIssue: WeakMap<SharedChatHistoryConsumer, ChatHistoryRunObservation | undefined>;
};

type SharedChatHistoryRequest = {
  controller: AbortController;
  consumers: Set<SharedChatHistoryConsumer>;
  promise: Promise<SharedChatHistoryResponse>;
  prefetch?: { requestId?: string; messages?: unknown[] };
};

type SharedChatHistoryConsumer = {
  owner: object;
  isCurrent: () => boolean;
  signal?: AbortSignal;
  captureRun?: () => ChatHistoryRunObservation | undefined;
  onRetry?: () => void;
  prefetchKey?: string;
};

const sharedChatHistoryRequests = new WeakMap<
  GatewayBrowserClient,
  WeakMap<object, Map<string, SharedChatHistoryRequest>>
>();

export function joinOpeningPrefetch(state: ChatState, signal: AbortSignal) {
  const client = state.client;
  if (!client) {
    return undefined;
  }
  const pending = sharedChatHistoryRequests
    .get(client)
    ?.get(client)
    ?.get(resolveChatSnapshotKey(state, { sessionKey: state.sessionKey }));
  const prefetch = pending?.prefetch;
  const requestId = prefetch?.requestId;
  if (
    !pending ||
    !prefetch ||
    !requestId ||
    pending.controller.signal.aborted ||
    ![...pending.consumers].some((entry) => entry.isCurrent())
  ) {
    return undefined;
  }
  const release = new AbortController();
  void subscribeToSharedRequest(
    { controller: pending.controller, promise: pending.promise, subscribers: pending.consumers },
    { owner: state, isCurrent: () => false },
    AbortSignal.any([signal, release.signal, pending.controller.signal]),
  ).catch(() => undefined);
  return {
    requestId,
    release: () => release.abort(),
    messages: () => (prefetch.requestId === requestId ? prefetch.messages : undefined),
  };
}

type SharedChatHistoryArgs = [
  client: GatewayBrowserClient,
  requestKey: string,
  method: "chat.history" | "chat.startup",
  sessionKey: string,
  requestAgentId: string | undefined,
  consumerOwner: object,
  consumerObservation: Pick<
    SharedChatHistoryConsumer,
    "isCurrent" | "signal" | "captureRun" | "onRetry" | "prefetchKey"
  >,
  cursor?: string,
  inputRunIds?: string[],
  historyState?: ChatHistoryState,
  initialHistory?: InitialChatHistoryReceipt,
  compactOpening?: boolean,
];

export function requestSharedHistory(
  sessions: ChatHistorySessions,
  ...args: SharedChatHistoryArgs
): Promise<ObservedChatHistoryResponse>;
export function requestSharedHistory(
  sessions: null,
  ...args: SharedChatHistoryArgs
): Promise<ChatHistoryResponse>;
export function requestSharedHistory(
  sessions: ChatHistorySessions | null,
  ...[
    client,
    baseRequestKey,
    method,
    sessionKey,
    requestAgentId,
    consumerOwner,
    consumerObservation,
    cursor,
    inputRunIds = [],
    historyState,
    initialHistory,
    compactOpening,
  ]: SharedChatHistoryArgs
): Promise<ChatHistoryResponse & { observation?: ChatHistoryObservation }> {
  consumerObservation.signal?.throwIfAborted();
  const params = chatHistoryRequestParams(
    method,
    sessionKey,
    requestAgentId,
    cursor,
    inputRunIds,
    historyState,
    compactOpening,
  );
  let prepared =
    method === "chat.startup" &&
    initialHistory?.isCurrent() &&
    initialHistory.paramsKey === JSON.stringify(params)
      ? initialHistory
      : undefined;
  let opening = prepared?.result.ok
    ? (prepared.result.payload as ChatHistoryResponse & { prefetchedMessages?: number }) // SAFETY: canonical chat.startup payload.
    : undefined;
  if (opening && !isHistoryCursor(opening) && opening.prefetchedMessages !== undefined) {
    const messages = prepared?.prefetchedMessages;
    if (messages?.length && messages.length === opening.prefetchedMessages) {
      opening = { ...opening, messages };
    } else {
      if (opening.stateRevision?.commands && opening.metadata?.commands) {
        params.knownState.commands = opening.stateRevision.commands;
        historyState = {
          stateRevision: opening.stateRevision,
          commands: opening.metadata.commands,
        };
      }
      prepared = undefined;
      opening = undefined;
    }
  }
  const requestKey =
    consumerObservation.prefetchKey ??
    baseRequestKey + JSON.stringify([params.limit, params.knownState]);
  let owners = sharedChatHistoryRequests.get(client);
  if (!owners) {
    owners = new WeakMap();
    sharedChatHistoryRequests.set(client, owners);
  }
  const owner = sessions ?? client;
  const requests = owners.get(owner) ?? new Map<string, SharedChatHistoryRequest>();
  owners.set(owner, requests);
  let shared = requests.get(requestKey);
  const existingOwner =
    shared && [...shared.consumers].some((entry) => entry.owner === consumerOwner);
  const consumer: SharedChatHistoryConsumer = { owner: consumerOwner, ...consumerObservation };
  if (!shared || shared.controller.signal.aborted || existingOwner) {
    const controller = new AbortController();
    const consumers = new Set([consumer]);
    const prefetch: SharedChatHistoryRequest["prefetch"] = consumer.prefetchKey ? {} : undefined;
    const attempt = async () => {
      const initial = prepared;
      prepared = undefined;
      const consumersAtIssue = new WeakMap(
        [...consumers].map(
          (entry) =>
            [entry, initial?.owner === entry.owner ? initial.run : entry.captureRun?.()] as const,
        ),
      );
      const observation =
        initial?.observation ??
        (sessions ? { owner: sessions, reconcile: sessions.captureReconcile() } : undefined);
      if (initial && !initial.result.ok) {
        throw new GatewayRequestError(initial.result.error);
      }
      const raw =
        initial && opening
          ? opening
          : await client.request<ChatHistoryResponse>(
              method,
              prefetch ? { ...params, prefetchTail: CHAT_HISTORY_COMPACT_LIMIT } : params,
              {
                ...(prefetch
                  ? {
                      onSent: (id: string) => {
                        prefetch.requestId = id;
                      },
                    }
                  : {}),
                signal: controller.signal,
                timeoutMs: DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS,
              },
            );
      if (prefetch && !isHistoryCursor(raw)) {
        prefetch.messages = raw.messages?.slice(-CHAT_HISTORY_COMPACT_LIMIT);
      }
      const response = attachHistoryActivity(raw);
      if (!(isHistoryCursor(response) && response.kind === "reset") && historyState) {
        if (
          response.metadata &&
          response.stateRevision?.commands &&
          response.stateRevision.commands === historyState.stateRevision.commands
        ) {
          response.metadata.commands ??= historyState.commands;
        }
        if (
          response.stateRevision?.pendingInputs &&
          response.stateRevision.pendingInputs === historyState.stateRevision.pendingInputs
        ) {
          response.pendingInputs ??= historyState.pendingInputs;
        }
        if (
          response.stateRevision?.sessionInfo &&
          response.stateRevision.sessionInfo === historyState.stateRevision.sessionInfo &&
          !response.sessionInfo &&
          historyState.sessionInfo
        ) {
          response.sessionInfo = {
            ...historyState.sessionInfo,
            snapshotAt: response.sessionInfoSnapshotAt,
          };
        }
      }
      return { ...response, observation, consumersAtIssue };
    };
    const promise = retryChatHistoryRead({
      method,
      controller,
      isCurrent: () => [...consumers].some((entry) => entry.isCurrent()),
      request: attempt,
      onRetry: () => {
        for (const entry of consumers) {
          if (entry.isCurrent()) {
            entry.onRetry?.();
          }
        }
      },
    }).finally(() => {
      if (requests?.get(requestKey)?.promise === promise) {
        requests.delete(requestKey);
      }
    });
    shared = { controller, consumers, promise, prefetch };
    requests.set(requestKey, shared);
  } else {
    shared.consumers.add(consumer);
  }
  const pending = shared;
  return subscribeToSharedRequest(
    { controller: pending.controller, promise: pending.promise, subscribers: pending.consumers },
    consumer,
    consumer.signal
      ? AbortSignal.any([consumer.signal, pending.controller.signal])
      : pending.controller.signal,
    () => {
      if (pending.consumers.size === 0 && requests.get(requestKey) === pending) {
        requests.delete(requestKey);
      }
    },
  ).then(({ consumersAtIssue, observation, ...response }) =>
    observation
      ? {
          ...response,
          observation: {
            ...observation,
            run: consumersAtIssue.get(consumer),
          },
        }
      : response,
  );
}

type OlderHistorySelector = { cursor: string } | { messageId: string; sessionId: string };

export function chatHistoryOlderSelector(state: ChatState): OlderHistorySelector | null {
  const pagination = state.chatHistoryPagination;
  if (!pagination.hasMore) {
    return null;
  }
  if (pagination.olderCursor) {
    return { cursor: pagination.olderCursor };
  }
  return chatHistoryBoundarySelector(state);
}

export function chatHistoryBoundarySelector(state: ChatState) {
  const sessionId = state.currentSessionId?.trim();
  const messageId = nativeHistoryMessageSourceId(oldestNativeHistoryMessage(state.chatMessages));
  return messageId && sessionId ? { messageId, sessionId } : null;
}

export async function requestOlderChatHistoryPage(
  client: GatewayBrowserClient,
  sessionKey: string,
  requestAgentId: string | undefined,
  selector: OlderHistorySelector,
  isCurrent: () => boolean,
  signal?: AbortSignal,
  compactFill = false,
): Promise<ChatHistoryResult> {
  const result = attachHistoryActivity(
    await retryChatHistoryRead({
      method: "chat.history",
      controller: new AbortController(),
      signal,
      timeoutMs: compactFill ? 2_000 : undefined,
      isCurrent,
      request: (readSignal) =>
        client.request<ChatHistoryResult>(
          "chat.history",
          {
            sessionKey,
            toolResultMaxChars: compactFill
              ? CHAT_HISTORY_COMPACT_TOOL_RESULT_MAX_CHARS
              : CHAT_HISTORY_TOOL_RESULT_MAX_CHARS,
            ...(requestAgentId ? { agentId: requestAgentId } : {}),
            limit: "messageId" in selector ? 1 : compactFill ? 16 : CHAT_HISTORY_OLDER_PAGE_LIMIT,
            maxBytes: compactFill
              ? CHAT_HISTORY_REQUEST_MAX_BYTES
              : CHAT_HISTORY_OLDER_PAGE_MAX_BYTES,
            ...selector,
          },
          { signal: readSignal },
        ),
    }),
  );
  return {
    ...result,
    messages: visibleChatHistoryMessages(result.messages),
  };
}

// A recent-window refresh may replace the pagination object without replacing
// the older edge. Both the viewport and composer bind to that edge at admission.
export function captureOlderHistoryWindow(
  state: ChatState,
  edge = chatHistoryOlderSelector(state),
) {
  const { client, connected, sessions, sessionKey, currentSessionId, chatHistoryPagination } =
    state;
  const ownsConnection = captureChatConnectionOwner(state, connected);
  const agentId = isUiSelectedGlobalSessionKey(state, sessionKey)
    ? resolveUiSelectedSessionAgentId(state)
    : undefined;
  const ownsChat = () =>
    ownsConnection() &&
    state.connected === connected &&
    state.sessions === sessions &&
    matchesChatHistoryTarget(state, sessionKey, agentId) &&
    state.currentSessionId === currentSessionId;
  return {
    sessionKey,
    agentId,
    client: connected ? client : null,
    selector: connected && client ? edge : null,
    ownsChat,
    isCurrent(checkBoundary = false) {
      return (
        ownsChat() &&
        (!checkBoundary ||
          !this.selector ||
          !("messageId" in this.selector) ||
          this.selector.messageId === chatHistoryBoundarySelector(state)?.messageId) &&
        (state.chatHistoryPagination === chatHistoryPagination ||
          (edge !== null &&
            ("cursor" in edge
              ? state.chatHistoryPagination.hasMore &&
                state.chatHistoryPagination.olderCursor === edge.cursor
              : chatHistoryBoundarySelector(state)?.messageId === edge.messageId)))
      );
    },
  };
}

export function loadOlderChatHistoryPage(
  state: ChatState,
  selector: OlderHistorySelector,
  signal?: AbortSignal,
  compactFill = false,
) {
  return readOlderHistoryWindow(captureOlderHistoryWindow(state, selector), signal, compactFill);
}

export async function readOlderHistoryWindow(
  window: ReturnType<typeof captureOlderHistoryWindow>,
  signal?: AbortSignal,
  compactFill = false,
) {
  const { client, selector } = window;
  if (!client || !selector) {
    return undefined;
  }
  const isCurrent = () => !signal?.aborted && window.isCurrent();
  const result = await requestOlderChatHistoryPage(
    client,
    window.sessionKey,
    window.agentId,
    selector,
    isCurrent,
    signal,
    compactFill,
  );
  return isCurrent() ? { isCurrent, result } : undefined;
}

export type OlderHistoryPage = NonNullable<Awaited<ReturnType<typeof loadOlderChatHistoryPage>>>;
