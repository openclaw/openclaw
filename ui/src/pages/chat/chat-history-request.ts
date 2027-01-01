import { DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS, ErrorCodes } from "@openclaw/gateway-client/browser";
import { racePromiseWithAbortSignal } from "@openclaw/retry";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { t } from "../../i18n/index.ts";
import { chatMetadataCache } from "../../lib/chat/chat-metadata-cache.ts";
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
  CHAT_HISTORY_COMPACT_TOOL_RESULT_MAX_CHARS,
  CHAT_HISTORY_REQUEST_MAX_BYTES,
  CHAT_HISTORY_TOOL_RESULT_MAX_CHARS,
} from "./chat-history-request-params.ts";
import { CHAT_HISTORY_RETRY_WINDOW_MS, retryChatHistoryRead } from "./chat-history-retry.ts";
import {
  type ChatHistoryResult,
  type ChatHistoryObservation,
  type ObservedChatHistoryResponse,
  type ChatHistoryResponse,
  isHistoryCursor,
  attachHistoryActivity,
} from "./chat-history-snapshot.ts";
import { matchesChatHistoryTarget, type InitialChatHistoryReceipt } from "./chat-history-state.ts";
import { currentPendingInputRevision } from "./chat-pending-inputs.ts";
import type { ChatHistorySessions, ChatState } from "./chat-state-contract.ts";
import type { ChatHistoryState } from "./chat-transcript-metadata.ts";
import type { ChatHistoryRunObservation } from "./run-lifecycle.ts";
export { chatHistoryRequestParams } from "./chat-history-request-params.ts";

export function startupCommandScope(state: ChatState) {
  const { client, hello, selfUser } = state;
  const auth = hello?.auth;
  if (!state.connected || !client || client.offlineRecoveryRetired || !auth) {
    return undefined;
  }
  return JSON.stringify([
    client.connectionGeneration,
    state.connectionEpoch,
    auth.recoveryScope,
    selfUser?.id,
    auth.profileActivityViewerId,
    auth.role,
    auth.scopes?.toSorted(),
    auth.sessionCap,
    hello.features?.capabilities,
    resolveUiSelectedSessionAgentId(state),
  ]);
}

export function readStartupCommands(state: ChatState) {
  const receipt = state.client && chatMetadataCache.get(state.client)?.startupCommands;
  return receipt && receipt.scope === startupCommandScope(state) ? receipt : undefined;
}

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
const CHAT_HISTORY_FIRST_OLDER_PAGE_LIMIT = 200;
const CHAT_HISTORY_FIRST_OLDER_PAGE_LOADED_THRESHOLD = 100;
const CHAT_HISTORY_OLDER_PAGE_MAX_BYTES = 3 * 1024 * 1024;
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

const sharedChatHistoryRequests = new WeakMap<
  GatewayBrowserClient,
  WeakMap<object, Map<string, SharedChatHistoryRequest>>
>();

const receivedHistoryRows = new WeakMap<
  object,
  { client: GatewayBrowserClient; target: string; digests: string[]; messages: unknown[] }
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
  commandRevision?: string,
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
    commandRevision,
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
    commandRevision,
  );
  const receipt = initialHistory?.result;
  const bounded = receipt?.ok === false && "boundedTail" in receipt && receipt.boundedTail === true;
  const requestKey = baseRequestKey + JSON.stringify([params.limit, params.knownState]);
  let owners = sharedChatHistoryRequests.get(client);
  if (!owners) {
    owners = new WeakMap();
    sharedChatHistoryRequests.set(client, owners);
  }
  const owner = bounded ? {} : (sessions ?? client);
  const requests = owners.get(owner) ?? new Map<string, SharedChatHistoryRequest>();
  owners.set(owner, requests);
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
    const retryTail = bounded && prepared && cursor === undefined;
    const wire = retryTail ? { ...params, retryInitialHistory: true } : params;
    const attempt = async (signal: AbortSignal, afterTimeout: boolean) => {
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
      const target = JSON.stringify([client.connectionGeneration, sessionKey, requestAgentId]);
      const prior = cursor === undefined && !initial && receivedHistoryRows.get(consumerOwner);
      const held = prior && prior.client === client && prior.target === target ? prior : undefined;
      let received = initial?.result.ok
        ? (initial.result.payload as ChatHistoryResponse) // SAFETY: canonical chat.startup payload.
        : await client.request<ChatHistoryResponse>(
            method,
            held ? { ...wire, knownState: { ...wire.knownState, messages: held.digests } } : wire,
            {
              signal: retain ? controller.signal : signal,
              timeoutMs: retain ? CHAT_HISTORY_RETRY_WINDOW_MS : DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS,
            },
          );
      if (!isHistoryCursor(received) && received.stateRevision?.messages && received.messages) {
        const { messages: digests, ...stateRevision } = received.stateRevision;
        const messages = received.messages.map((row) =>
          typeof row === "number" ? held?.messages[row] : row,
        );
        if (messages.includes(undefined)) {
          receivedHistoryRows.delete(consumerOwner);
          throw new GatewayRequestError({
            code: ErrorCodes.UNAVAILABLE,
            message: t("chat.historyUnavailableBody"),
            retryable: true,
          });
        }
        received = { ...received, messages, stateRevision };
        for (const entry of subscribers) {
          receivedHistoryRows.set(entry.owner, { client, target, digests, messages });
        }
      }
      const response = attachHistoryActivity(received);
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
      return { ...response, observation };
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
  }).then((response) => {
    const payload =
      historyState?.pendingInputs &&
      !(isHistoryCursor(response) && response.kind === "reset") &&
      !response.pendingInputs &&
      response.stateRevision?.pendingInputs &&
      response.stateRevision.pendingInputs === historyState.stateRevision.pendingInputs &&
      consumerObservation.canReusePendingInputs?.() !== false
        ? { ...response, pendingInputs: historyState.pendingInputs }
        : response;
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
export type OlderHistoryRead = "compact" | "reader-first" | "reader" | "bulk";

export function readerOlderHistoryRead(state: ChatState): "reader-first" | "reader" {
  const pagination = state.chatHistoryPagination;
  const loaded = Math.max(
    state.chatMessages.length,
    pagination.hasMore ? (pagination.nextOffset ?? 0) : 0,
  );
  return loaded < CHAT_HISTORY_FIRST_OLDER_PAGE_LOADED_THRESHOLD ? "reader-first" : "reader";
}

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
  read: OlderHistoryRead = "bulk",
): Promise<ChatHistoryResult> {
  const compactFill = read === "compact";
  const cursor = "cursor" in selector;
  const result = attachHistoryActivity(
    await retryChatHistoryRead({
      method: "chat.history",
      controller: new AbortController(),
      signal,
      timeoutMs: compactFill ? COMPACT_FILL_TIMEOUT_MS : undefined,
      isCurrent: "limit" in selector ? () => false : isCurrent,
      request: (readSignal) =>
        client.request<ChatHistoryResult>(
          "chat.history",
          {
            sessionKey,
            toolResultMaxChars:
              compactFill || (cursor && read !== "bulk")
                ? CHAT_HISTORY_COMPACT_TOOL_RESULT_MAX_CHARS
                : CHAT_HISTORY_TOOL_RESULT_MAX_CHARS,
            ...(requestAgentId ? { agentId: requestAgentId } : {}),
            limit: !cursor
              ? 1
              : compactFill
                ? 16
                : read === "reader-first"
                  ? CHAT_HISTORY_FIRST_OLDER_PAGE_LIMIT
                  : CHAT_HISTORY_OLDER_PAGE_LIMIT,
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

export async function readOlderHistoryWindow(
  window: ReturnType<typeof captureOlderHistoryWindow>,
  signal?: AbortSignal,
  read: OlderHistoryRead = "bulk",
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
    read,
  );
  return isCurrent() ? { isCurrent, result } : undefined;
}

export type OlderHistoryPage = NonNullable<Awaited<ReturnType<typeof readOlderHistoryWindow>>>;

export type StagedOlderHistory = {
  controller: AbortController;
  page: OlderHistoryPage | null;
  failed?: ReturnType<typeof captureOlderHistoryWindow>;
  load: Promise<void> | null;
};

export function stageNextOlderPage(
  state: ChatState,
  staged: StagedOlderHistory,
  read: OlderHistoryRead = "bulk",
) {
  const pagination = state.chatHistoryPagination;
  if (
    staged.page ||
    staged.load ||
    staged.failed?.isCurrent() ||
    !pagination.hasMore ||
    !pagination.olderCursor
  ) {
    return;
  }
  const window = captureOlderHistoryWindow(state, { cursor: pagination.olderCursor });
  staged.failed = undefined;
  staged.load = (async () => {
    try {
      const page = await readOlderHistoryWindow(window, staged.controller.signal, read);
      if (page && !staged.controller.signal.aborted) {
        staged.page = page;
      }
    } catch {
      staged.failed = window;
    } finally {
      staged.load = null;
    }
  })();
}
