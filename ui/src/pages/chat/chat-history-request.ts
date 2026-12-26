import { DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS } from "@openclaw/gateway-client/browser";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { racePromiseWithAbortSignal } from "@openclaw/retry";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import {
  nativeHistoryMessageSourceId,
  oldestNativeHistoryMessage,
} from "../../lib/chat/history-message-identity.ts";
import {
  isVisibleChatHistoryMessage,
  visibleChatHistoryMessages,
} from "../../lib/chat/message-visibility.ts";
import {
  isUiSelectedGlobalSessionKey,
  resolveUiSelectedSessionAgentId,
} from "../../lib/sessions/session-key.ts";
import { subscribeToSharedRequest } from "../../lib/shared-request-subscription.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import type { OpeningRecovery } from "./chat-history-recovered-metadata.ts";
import { chatHistoryRequestParams, historyPages } from "./chat-history-request-params.ts";
import { CHAT_HISTORY_RETRY_WINDOW_MS, retryChatHistoryRead } from "./chat-history-retry.ts";
import {
  type ChatHistoryResult,
  type ChatHistoryObservation,
  type ObservedChatHistoryResponse,
  type ChatHistoryResponse,
  historySessionId,
  isHistoryCursor,
  attachHistoryActivity,
} from "./chat-history-snapshot.ts";
import {
  chatHistoryRequests,
  matchesChatHistoryTarget,
  type InitialChatHistoryReceipt,
} from "./chat-history-state.ts";
import { currentPendingInputRevision } from "./chat-pending-inputs.ts";
import type { ChatHistorySessions, ChatState } from "./chat-state-contract.ts";
import type { ChatHistoryState } from "./chat-transcript-metadata.ts";
import type { ChatHistoryRunObservation } from "./run-lifecycle.ts";
export { chatHistoryRequestParams } from "./chat-history-request-params.ts";

export function captureChatHistoryRun(
  state: ChatState,
  isCurrent: () => boolean,
  completedRunId?: string,
): ChatHistoryRunObservation | undefined {
  const runId = state.chatRunId ?? completedRunId;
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
const COMPACT_FILL_TIMEOUT_MS = 18_000;

export type ChatHistoryRecovery = Promise<
  ChatHistoryResponse & { observation?: ChatHistoryObservation }
>;

type SharedChatHistoryResponse = ChatHistoryResponse & {
  observation?: Omit<ChatHistoryObservation, "run">;
};

type SharedChatHistoryRequest = {
  controller: AbortController;
  deadline: AbortController;
  retry?: "pending" | "retained";
  subscribers: Set<SharedChatHistoryConsumer>;
  promise: Promise<SharedChatHistoryResponse>;
};

type SharedChatHistoryConsumer = {
  owner: object;
  isCurrent: () => boolean;
  signal?: AbortSignal;
  run?: ChatHistoryRunObservation;
  onDispatch?: () => void;
  captureRun?: (afterTimeout: boolean) => ChatHistoryRunObservation | undefined;
  onRetry?: () => void;
};

export function isOversizedHistoryRow(message: unknown) {
  return asOptionalRecord(asOptionalRecord(message)?.["__openclaw"])?.reason === "oversized";
}

function openingHistoryStart(page: ChatHistoryResult | undefined) {
  const rows = page?.messages;
  if (!page || !rows?.length) {
    return 0;
  }
  const start = rows.findIndex((row) => !isOversizedHistoryRow(row));
  if (start < 0) {
    return page.inFlightRun && historySessionId(page) && rows.every(nativeHistoryMessageSourceId)
      ? 0
      : "recovered";
  }
  if (
    !start ||
    page.olderCursor ||
    !isVisibleChatHistoryMessage(rows[start]) ||
    rows.findLastIndex(isOversizedHistoryRow) >= start
  ) {
    return 0;
  }
  const source = page.inFlightRun?.textFromMessage;
  if (
    source !== undefined &&
    (Array.isArray(source) ? source.some((i) => i < start) : source < start)
  ) {
    return 0;
  }
  return nativeHistoryMessageSourceId(rows[start]) && historySessionId(page) ? start : 0;
}

const sharedChatHistoryRequests = new WeakMap<
  GatewayBrowserClient,
  WeakMap<object, Map<string, SharedChatHistoryRequest>>
>();

type SharedChatHistoryArgs = [
  client: GatewayBrowserClient,
  requestKey: string,
  method: "chat.history" | "chat.startup",
  sessionKey: string,
  requestAgentId: string | undefined,
  consumerOwner: object,
  consumerObservation: Pick<
    SharedChatHistoryConsumer,
    "isCurrent" | "signal" | "onRetry" | "onDispatch"
  > & {
    captureRun?: (recovery?: ChatHistoryRecovery) => ChatHistoryRunObservation | undefined;
    canReusePendingInputs?: () => boolean;
  },
  cursor?: string,
  inputRunIds?: string[],
  historyState?: ChatHistoryState,
  initialHistory?: InitialChatHistoryReceipt,
  compactOpening?: boolean,
  fresh?: boolean,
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
    fresh = false,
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
  const requestKey = baseRequestKey + JSON.stringify([params.limit, params.knownState]);
  let owners = sharedChatHistoryRequests.get(client);
  if (!owners) {
    owners = new WeakMap();
    sharedChatHistoryRequests.set(client, owners);
  }
  const owner = sessions ?? client;
  const requests = owners.get(owner) ?? new Map<string, SharedChatHistoryRequest>();
  owners.set(owner, requests);
  let recovery: OpeningRecovery | undefined;
  let shared = requests.get(requestKey);
  const release = () => {
    if (requests.get(requestKey) === shared) {
      requests.delete(requestKey);
    }
  };
  const consumer: SharedChatHistoryConsumer = {
    owner: consumerOwner,
    ...consumerObservation,
    captureRun: (retry) => consumerObservation.captureRun?.(retry ? result : undefined),
  };
  if (
    fresh ||
    !shared ||
    shared.deadline.signal.aborted ||
    shared.controller.signal.aborted ||
    [...shared.subscribers].some((entry) => entry.owner === consumerOwner)
  ) {
    let prepared =
      !fresh &&
      method === "chat.startup" &&
      initialHistory?.isCurrent() &&
      initialHistory.paramsKey === JSON.stringify(params)
        ? initialHistory
        : undefined;
    const controller = new AbortController();
    const deadline = new AbortController();
    const subscribers = new Set([consumer]);
    const attempt = async (
      signal: AbortSignal,
      afterTimeout: boolean,
    ): Promise<SharedChatHistoryResponse> => {
      const initial = prepared;
      prepared = undefined;
      let retain = false;
      const retry = afterTimeout && method === "chat.history";
      for (const entry of subscribers) {
        if (!initial) {
          entry.onDispatch?.();
        }
        entry.run = initial?.owner === entry.owner ? initial.run : entry.captureRun?.(retry);
        retain ||= retry && Boolean(entry.run);
      }
      if (retain && shared) {
        shared.retry = "retained";
      }
      const observation =
        initial?.observation ??
        (sessions
          ? {
              owner: sessions,
              reconcile: sessions.captureReconcile(),
              pendingInputRevision: currentPendingInputRevision(),
            }
          : undefined);
      if (initial && !initial.result.ok) {
        throw new GatewayRequestError(initial.result.error);
      }
      let opening: ChatHistoryResponse | undefined = initial?.result.ok
        ? asOptionalRecord(initial.result.payload)
        : undefined;
      const page = opening && !isHistoryCursor(opening) ? opening : undefined;
      const subscriptionStart = initial ? openingHistoryStart(page) : undefined;
      const recover = subscriptionStart === "recovered";
      recovery = undefined;
      if (recover && page?.metadata) {
        const auth = client.auth;
        recovery = {
          opening: page,
          client,
          auth,
          authSnapshot: auth
            ? JSON.stringify([auth.role, auth.scopes, auth.sessionCap, auth.recoveryScope])
            : undefined,
          initialHistory,
          consumer,
          sessions,
        };
      }
      if (page && subscriptionStart && !recover) {
        opening = {
          ...page,
          hasMore: true,
          nextOffset: undefined,
          completeSnapshot: false,
        };
      }
      const response = attachHistoryActivity(
        opening && !recover
          ? opening
          : await client.request<ChatHistoryResponse>(
              recover ? "chat.history" : method,
              recover ? { ...params, limit: 1 } : params,
              {
                signal: retain ? controller.signal : signal,
                timeoutMs: retain
                  ? CHAT_HISTORY_RETRY_WINDOW_MS
                  : DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS,
              },
            ),
      );
      if (!(isHistoryCursor(response) && response.kind === "reset") && historyState) {
        const unchanged = (key: keyof ChatHistoryState["stateRevision"]) =>
          response.stateRevision?.[key] &&
          response.stateRevision[key] === historyState.stateRevision[key];
        if (response.metadata && unchanged("commands")) {
          response.metadata.commands ??= historyState.commands;
        }
        if (unchanged("sessionInfo") && !response.sessionInfo && historyState.sessionInfo) {
          response.sessionInfo = {
            ...historyState.sessionInfo,
            snapshotAt: response.sessionInfoSnapshotAt,
          };
        }
      }
      return {
        ...response,
        observation: observation && {
          ...observation,
          subscriptionStart,
        },
      };
    };
    const promise = retryChatHistoryRead({
      method,
      controller: deadline,
      signal: controller.signal,
      isCurrent: () => [...subscribers].some((entry) => entry.isCurrent()),
      request: attempt,
      onRetry: () => {
        if (shared) {
          shared.retry = "pending";
        }
        for (const entry of subscribers) {
          entry.onRetry?.();
        }
      },
    }).finally(release);
    shared = { controller, deadline, subscribers, promise };
    requests.set(requestKey, shared);
  }
  const pending = shared;
  const result = subscribeToSharedRequest(pending, consumer, consumer.signal, () => {
    if (pending.subscribers.size === 0) {
      release();
    }
  }).then(async (response) => {
    let payload = response;
    if (recovery) {
      const { recoverOpeningMetadata } = await import("./chat-history-recovered-metadata.ts").catch(
        () => ({ recoverOpeningMetadata: undefined }),
      );
      payload = recoverOpeningMetadata?.(response, recovery) ?? response;
    }
    if (
      historyState?.pendingInputs &&
      !(isHistoryCursor(response) && response.kind === "reset") &&
      !response.pendingInputs &&
      response.stateRevision?.pendingInputs &&
      response.stateRevision.pendingInputs === historyState.stateRevision.pendingInputs &&
      consumerObservation.canReusePendingInputs?.() !== false
    ) {
      payload = { ...payload, pendingInputs: historyState.pendingInputs };
    }
    return payload.observation
      ? { ...payload, observation: { ...payload.observation, run: consumer.run } }
      : payload;
  });
  if (pending.retry === "retained") {
    consumer.run = consumer.captureRun?.(true);
  }
  if (pending.retry) {
    consumer.onRetry?.();
  }
  return racePromiseWithAbortSignal(result, pending.deadline.signal, (signal) => signal.reason);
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
  compactFill: boolean | "oversized" = false,
): Promise<ChatHistoryResult> {
  const { toolResultMaxChars, maxBytes } = compactFill ? historyPages.compact : historyPages.older;
  const result = attachHistoryActivity(
    await retryChatHistoryRead({
      method: "chat.history",
      controller: new AbortController(),
      signal,
      timeoutMs: compactFill ? COMPACT_FILL_TIMEOUT_MS : undefined,
      isCurrent,
      request: (readSignal) =>
        client.request<ChatHistoryResult>(
          "chat.history",
          {
            sessionKey,
            toolResultMaxChars,
            ...(requestAgentId ? { agentId: requestAgentId } : {}),
            limit:
              "messageId" in selector || compactFill === "oversized"
                ? 1
                : compactFill
                  ? 16
                  : CHAT_HISTORY_OLDER_PAGE_LIMIT,
            maxBytes,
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
    oversizedEdge:
      edge && "cursor" in edge && edge.cursor === chatHistoryRequests(state).oversizedOpeningCursor,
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
    compactFill && window.oversizedEdge ? "oversized" : compactFill,
  );
  return isCurrent() ? { isCurrent, result } : undefined;
}

export type OlderHistoryPage = NonNullable<Awaited<ReturnType<typeof loadOlderChatHistoryPage>>>;
