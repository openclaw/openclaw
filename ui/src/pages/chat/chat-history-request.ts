import {
  DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS,
  GatewayProtocolRequestTimeoutError,
  type SessionProjectionEntry,
} from "@openclaw/gateway-client/browser";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { GatewaySessionRow } from "../../api/types.ts";
import {
  detachedHistoryPrefix,
  historyRowForRevision,
  nativeHistoryMessageSourceId,
  nativeHistoryMessageIdentity,
  nativeHistoryMessageSourceIdentity,
  oldestNativeHistoryMessage,
} from "../../lib/chat/history-message-identity.ts";
import { visibleChatHistoryMessages } from "../../lib/chat/message-visibility.ts";
import { isGatewayAccessDeniedError } from "../../lib/gateway-errors.ts";
import {
  isUiSelectedGlobalSessionKey,
  resolveUiSelectedSessionAgentId,
} from "../../lib/sessions/session-key.ts";
import { subscribeToSharedRequest } from "../../lib/shared-request-subscription.ts";
import {
  chatHistoryRequestParams,
  CHAT_HISTORY_TOOL_RESULT_MAX_CHARS,
} from "./chat-history-request-params.ts";
import { retryChatHistoryRead } from "./chat-history-retry.ts";
import {
  type ChatHistoryResult,
  type ChatHistoryObservation,
  type ObservedChatHistoryResponse,
  type ChatHistoryDeltaResult,
  type ChatHistoryResetResult,
  type ChatHistoryResponse,
  isHistoryCursor,
  resolveChatHistoryPagination,
  historySessionId,
  historyPosition,
  isNativeHistoryRow,
  hasMutableChannelDisplay,
} from "./chat-history-snapshot.ts";
import {
  chatHistoryRequests,
  beginHistoryRequest,
  acceptsHistoryResult,
  type InitialChatHistoryReceipt,
} from "./chat-history-state.ts";
import type { ChatHistorySessions, ChatState } from "./chat-state-contract.ts";
import type { ChatHistoryState } from "./chat-transcript-metadata.ts";
import type { ChatHistoryRunObservation } from "./run-lifecycle.ts";
import {
  projectChatTranscriptMetadata,
  type ChatSessionSnapshot,
} from "./session-message-cache.ts";
export {
  CHAT_HISTORY_REQUEST_LIMIT,
  chatHistoryRequestParams,
} from "./chat-history-request-params.ts";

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

// Keep startup small, then amortize older-history reads and prepend work across
// larger pages. The Gateway owns the response byte and single-message limits.
export const CHAT_HISTORY_OLDER_PAGE_LIMIT = 1000;
const CHAT_HISTORY_OLDER_PAGE_MAX_BYTES = 3 * 1024 * 1024;

export function attachHistoryActivity<Result extends ChatHistoryResponse>(result: Result): Result {
  if (isHistoryCursor(result) && result.kind === "reset") {
    return result;
  }
  if (!result.activity || !result.messages) {
    return result;
  }
  const byId = new Map(result.activity.map((entry) => [entry.messageId, entry.items]));
  const withActivity = (message: unknown) => {
    const record = asOptionalRecord(message);
    const id = record?.messageId ?? asOptionalRecord(record?.["__openclaw"])?.id;
    const activity = typeof id === "string" ? byId.get(id) : undefined;
    return record && activity ? { ...record, activity } : message;
  };
  return {
    ...result,
    messages: result.messages.map((entry) => {
      if (!isHistoryCursor(result)) {
        return withActivity(entry);
      }
      const envelope = asOptionalRecord(entry);
      return envelope ? { ...envelope, message: withActivity(envelope.message) } : entry;
    }),
  };
}

type SharedChatHistoryResponse = ChatHistoryResponse & {
  observation?: Omit<ChatHistoryObservation, "run">;
  consumersAtIssue: WeakMap<SharedChatHistoryConsumer, ChatHistoryRunObservation | undefined>;
};

type SharedChatHistoryRequest = {
  controller: AbortController;
  consumers: Set<SharedChatHistoryConsumer>;
  promise: Promise<SharedChatHistoryResponse>;
};

type SharedChatHistoryConsumer = {
  owner: object;
  isCurrent: () => boolean;
  signal?: AbortSignal;
  captureRun?: () => ChatHistoryRunObservation | undefined;
  onRetry?: () => void;
};

// The capability owns roster observations; a shared socket alone cannot transfer them.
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
    "isCurrent" | "signal" | "captureRun" | "onRetry"
  >,
  cursor?: string,
  inputRunIds?: string[],
  historyState?: ChatHistoryState,
  initialHistory?: InitialChatHistoryReceipt,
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
  );
  const requestKey = baseRequestKey + JSON.stringify(params.knownState);
  let owners = sharedChatHistoryRequests.get(client);
  if (!owners) {
    owners = new WeakMap();
    sharedChatHistoryRequests.set(client, owners);
  }
  // Snapshot-only readers share transport work without acquiring roster observations.
  const owner = sessions ?? client;
  const requests = owners.get(owner) ?? new Map<string, SharedChatHistoryRequest>();
  owners.set(owner, requests);
  let shared = requests.get(requestKey);
  const existingOwner =
    shared && [...shared.consumers].some((entry) => entry.owner === consumerOwner);
  const consumer: SharedChatHistoryConsumer = { owner: consumerOwner, ...consumerObservation };
  // Last-consumer abort is synchronous; its promise cleanup may still be queued.
  // A returning pane must never inherit that retired producer's rejection.
  if (!shared || shared.controller.signal.aborted || existingOwner) {
    let prepared =
      method === "chat.startup" &&
      initialHistory?.isCurrent() &&
      initialHistory.paramsKey === JSON.stringify(params)
        ? initialHistory
        : undefined;
    const controller = new AbortController();
    const consumers = new Set([consumer]);
    const attempt = async () => {
      const initial = prepared;
      prepared = undefined;
      // Each attempt observes only its present consumers and their current runs.
      // A late join acquires custody on a retry, never from an earlier read.
      // Released panes must not stay alive through a joined reader's response.
      // Weak keys preserve issue-time run custody only for live consumers.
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
      const response = attachHistoryActivity(
        initial?.result.ok
          ? (initial.result.payload as ChatHistoryResponse) // SAFETY: canonical chat.startup payload.
          : await client.request<ChatHistoryResponse>(method, params, {
              signal: controller.signal,
              timeoutMs: DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS,
            }),
      );
      if (!(isHistoryCursor(response) && response.kind === "reset") && historyState) {
        // Resolve omissions against this request's exact payload, never a later cache write.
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
    shared = { controller, consumers, promise };
    requests.set(requestKey, shared);
  } else {
    shared.consumers.add(consumer);
  }
  // The client owns this bounded in-flight map, while every pane remains responsible
  // for applying the shared payload under its own session/version ownership checks.
  // A pane returning while an older request is displaced may join the latest read;
  // its ordinary history owner still decides whether that payload can be applied.
  const pending = shared;
  return subscribeToSharedRequest(
    { controller: pending.controller, promise: pending.promise, subscribers: pending.consumers },
    consumer,
    // Keep the producer's typed deadline reason while retiring each pane independently.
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

type ChatSessionSnapshotRequestResult =
  | { kind: "snapshot"; snapshot: ChatSessionSnapshot }
  | (ChatHistoryDeltaResult & { sessionInfo: GatewaySessionRow })
  | ChatHistoryResetResult;

export async function requestChatSessionSnapshot(
  client: GatewayBrowserClient,
  sessionKey: string,
  consumerOwner: object,
  isCurrentConsumer: () => boolean,
  cursor?: string,
  signal?: AbortSignal,
): Promise<ChatSessionSnapshotRequestResult> {
  const method = "chat.history";
  const requestModeKey = cursor === undefined ? "page" : `cursor:${cursor}`;
  const requestKey = `prefetch\u0000${method}\u0000${sessionKey}\u0000${requestModeKey}`;
  const result = await requestSharedHistory(
    null,
    client,
    requestKey,
    method,
    sessionKey,
    undefined,
    consumerOwner,
    { isCurrent: isCurrentConsumer, signal },
    cursor,
  );
  if (isHistoryCursor(result)) {
    if (result.kind === "reset") {
      return result;
    }
    if (!result.sessionInfo) {
      throw new Error("chat history delta omitted uncached session metadata");
    }
    return { ...result, sessionInfo: result.sessionInfo };
  }
  const sessionInfo = result.sessionInfo;
  return {
    kind: "snapshot",
    snapshot: {
      ...(result.deltaCursor !== undefined ? { deltaCursor: result.deltaCursor } : {}),
      ...(Object.hasOwn(sessionInfo ?? {}, "activeLeafEntryId")
        ? { displayedLeafEntryId: sessionInfo?.activeLeafEntryId?.trim() || null }
        : {}),
      transcriptMetadata: sessionInfo ? projectChatTranscriptMetadata(sessionInfo) : undefined,
      messages: visibleChatHistoryMessages(result.messages),
      pagination: resolveChatHistoryPagination(result),
      sessionId: historySessionId(result),
      historyState: result.stateRevision
        ? {
            stateRevision: result.stateRevision,
            pendingInputs: result.pendingInputs,
            sessionInfo,
          }
        : undefined,
    },
  };
}

/** A probe is only evidence for carrying old rows. Denials and unexpected errors remain terminal. */
export function optionalHistoryProbe(error: unknown): undefined {
  if (isGatewayAccessDeniedError(error)) {
    throw error;
  }
  if (
    error instanceof GatewayProtocolRequestTimeoutError ||
    (error instanceof Error &&
      error.name === "AbortError" &&
      error.cause instanceof GatewayProtocolRequestTimeoutError) ||
    (error instanceof GatewayRequestError && error.gatewayCode === "UNAVAILABLE")
  ) {
    return undefined;
  }
  throw error;
}

// Missing evidence can prevent reuse. Only an explicit contradiction invalidates
// the candidate tail. Directional pages normally omit the active leaf.
export function checkHistoryProbe(
  page: ChatHistoryResult | undefined,
  sessionId: string | null,
  revision: string | undefined,
  leaf: string | null | undefined,
): boolean | null {
  if (!page) {
    return false;
  }
  const session = historySessionId(page);
  const selected = page.sessionInfo?.activeLeafEntryId;
  if (
    page.windowReset ||
    (session && sessionId && session !== sessionId) ||
    (page.displayRevision && revision && page.displayRevision !== revision) ||
    (selected !== undefined && leaf !== undefined && selected !== leaf)
  ) {
    return null;
  }
  return sessionId !== null && session === sessionId && page.displayRevision === revision;
}

// The server selects the active path. A live row is not a witness to the old
// generation, and the CLI merge's ordinals do not locate the native head.
export async function readHistoryAdvance(options: {
  previousLeaf: string;
  nextLeaf: string;
  sessionId: string;
  messagesAtRequest: unknown[];
  tail: ChatHistoryResult;
  acceptedSource?: string;
  sameWindow?: boolean;
  previousRevision?: string;
  currentEntries: () => readonly SessionProjectionEntry[];
  readAnchor: (id: string, limit?: number) => Promise<ChatHistoryResult>;
  isCurrent: () => boolean;
}): Promise<{ carry: boolean; selectedRows?: unknown[] } | null> {
  const { previousLeaf, nextLeaf, sessionId, tail, acceptedSource, sameWindow } = options;
  const matches = (id: string) => (row: unknown) =>
    nativeHistoryMessageSourceIdentity(row) === "id:" + id;
  const prior = matches(previousLeaf);
  const selected = matches(nextLeaf);
  const previous = historyPosition(options.messagesAtRequest.findLast(prior));
  const current = historyPosition(tail.messages?.find(prior));
  const first = tail.messages?.find(isNativeHistoryRow);
  const source = historyPosition(first)?.source;
  const sameSource = source && (acceptedSource ?? previous?.source) === source;
  const sameRow = (position: ReturnType<typeof historyPosition>) =>
    Boolean(
      previous &&
      position &&
      previous.source === position.source &&
      previous.rawSeq === position.rawSeq &&
      (!acceptedSource || position.source === acceptedSource),
    );
  const check = (page?: ChatHistoryResult) =>
    checkHistoryProbe(page, sessionId, tail.displayRevision, nextLeaf);
  let carry = sameRow(current);
  let selectedRows: unknown[] = [];
  if (
    !current &&
    (sameWindow || sameSource || (previous && !first)) &&
    (!previous || resolveChatHistoryPagination(tail).hasMore)
  ) {
    const anchor = await options.readAnchor(previousLeaf);
    const verified = check(anchor);
    if (!options.isCurrent() || verified === null) {
      return null;
    }
    // A hidden anchor issues a continuation only on a hit. Archive and closed
    // interval hits cannot attest to the currently selected leaf.
    carry =
      verified &&
      anchor.sessionInfo?.activeLeafEntryId === nextLeaf &&
      (previous
        ? sameRow(historyPosition(anchor.messages?.find(prior)))
        : Boolean(anchor.newerCursor));
    if (carry && !first) {
      selectedRows = anchor.messages?.filter(prior) ?? [];
    }
  }
  const present = new Set(
    [...(tail.messages ?? []), ...selectedRows].map(nativeHistoryMessageSourceIdentity),
  );
  // Membership proves the detached prefix even when a native append has
  // entered the import tail. The contiguous page owns all overlapping rows.
  const held = options.messagesAtRequest;
  if (carry && tail.displayRevision && tail.displayRevision === options.previousRevision) {
    const retained = held
      .slice(0, detachedHistoryPrefix(held))
      .filter((row) => !present.has(nativeHistoryMessageSourceIdentity(row)))
      .map((row) => historyRowForRevision(row, tail.displayRevision));
    selectedRows = retained.concat(selectedRows);
    for (const row of retained) {
      present.add(nativeHistoryMessageSourceIdentity(row));
    }
  }
  // A cursorless refresh can start after live delivery. Native deltas also
  // mark backscroll live, so keep their existing in-flight boundary.
  const entries = options.currentEntries();
  const priorDelta = first && tail.deltaCursor ? new Set(held) : undefined;
  const missing = new Set<string>();
  for (const { message, live } of entries) {
    if (first && (!live || priorDelta?.has(message))) {
      continue;
    }
    if (!prior(message) && historyPosition(message)) {
      const id = nativeHistoryMessageSourceId(message);
      if (id && !present.has("id:" + id)) {
        missing.add(id);
      }
    }
  }
  const candidate =
    !tail.messages?.some(selected) && entries.some(({ message }) => selected(message))
      ? nextLeaf
      : [...missing].at(-1);
  if (candidate) {
    missing.add(candidate);
    // An exact ID centers a merged page, not a run of visible deliveries.
    // Imports and hidden rows consume slots. Never chase beyond one page.
    const limit = missing.size > 1 ? CHAT_HISTORY_OLDER_PAGE_LIMIT : 1;
    const page = await options.readAnchor(candidate, limit).catch(optionalHistoryProbe);
    const verified = check(page);
    if (!options.isCurrent() || verified === null) {
      return null;
    }
    if (verified && page?.sessionInfo?.activeLeafEntryId === nextLeaf) {
      const rows = page.messages?.filter(
        (row) => isNativeHistoryRow(row) && missing.has(nativeHistoryMessageSourceId(row) ?? ""),
      );
      if (rows?.length) {
        // Positions order already verified native rows, never prove ancestry.
        // Stable ties preserve all projections of the same source message.
        selectedRows = selectedRows.concat(rows).toSorted((a, b) => {
          const left = historyPosition(a);
          const right = historyPosition(b);
          return left && right && left.source === right.source ? left.rawSeq - right.rawSeq : 0;
        });
      }
    }
  }
  return { carry, selectedRows };
}

type OlderHistorySelector =
  | { cursor: string }
  | { messageId: string; sessionId?: string; limit?: number };

/** A global display invalidation need not collapse unaffected backscroll. One
 * bounded head read must cover every held sender/quote; never chase older pages. */
export async function revalidateHeldDisplay(
  state: ChatState,
  revision: string | undefined,
  isCurrent: () => boolean,
  signal: AbortSignal,
): Promise<boolean | null> {
  const { client, currentSessionId, chatDisplayedLeafEntryId, chatMessages } = state;
  if (!client || !currentSessionId || !chatDisplayedLeafEntryId || !revision) {
    return false;
  }
  const held = chatMessages.filter(hasMutableChannelDisplay);
  if (
    !held.length ||
    held.length > CHAT_HISTORY_OLDER_PAGE_LIMIT ||
    held.some((row) => !historyPosition(row))
  ) {
    return false;
  }
  const check = await requestOlderChatHistoryPage(
    client,
    state.sessionKey,
    isUiSelectedGlobalSessionKey(state, state.sessionKey)
      ? resolveUiSelectedSessionAgentId(state)
      : undefined,
    { offset: 0 },
    isCurrent,
    signal,
  ).catch(optionalHistoryProbe);
  const verified = checkHistoryProbe(check, currentSessionId, revision, chatDisplayedLeafEntryId);
  if (!verified) {
    return verified;
  }
  if (
    !check ||
    !isCurrent() ||
    check.sessionInfo?.activeLeafEntryId !== chatDisplayedLeafEntryId ||
    state.chatMessages !== chatMessages
  ) {
    return false;
  }
  const displayed = new Set(
    check.messages?.filter(hasMutableChannelDisplay).map(nativeHistoryMessageIdentity),
  );
  return held.every((row) => {
    const key = nativeHistoryMessageIdentity(row);
    return key !== null && displayed.has(key);
  });
}

export function chatHistoryOlderSelector(state: ChatState): OlderHistorySelector | null {
  const pagination = state.chatHistoryPagination;
  if (!pagination.hasMore) {
    return null;
  }
  if (pagination.olderCursor) {
    return { cursor: pagination.olderCursor };
  }
  const sessionId = state.currentSessionId?.trim();
  const messageId = nativeHistoryMessageSourceId(oldestNativeHistoryMessage(state.chatMessages));
  return messageId && sessionId ? { messageId, sessionId } : null;
}

export async function requestOlderChatHistoryPage(
  client: GatewayBrowserClient,
  sessionKey: string,
  requestAgentId: string | undefined,
  selector: OlderHistorySelector | { offset: 0 },
  isCurrent: () => boolean,
  signal?: AbortSignal,
): Promise<ChatHistoryResult> {
  const result = attachHistoryActivity(
    await retryChatHistoryRead({
      method: "chat.history",
      controller: new AbortController(),
      signal,
      isCurrent,
      request: (readSignal) =>
        client.request<ChatHistoryResult>(
          "chat.history",
          {
            sessionKey,
            toolResultMaxChars: CHAT_HISTORY_TOOL_RESULT_MAX_CHARS,
            ...(requestAgentId ? { agentId: requestAgentId } : {}),
            ...selector,
            limit: "messageId" in selector ? (selector.limit ?? 1) : CHAT_HISTORY_OLDER_PAGE_LIMIT,
            maxBytes: CHAT_HISTORY_OLDER_PAGE_MAX_BYTES,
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

export async function loadOlderChatHistoryPage(
  state: ChatState,
  selector: OlderHistorySelector,
  signal?: AbortSignal,
): Promise<ChatHistoryResult | undefined> {
  if (!state.client || !state.connected) {
    return undefined;
  }
  const client = state.client;
  const sessionKey = state.sessionKey;
  const requestAgentId = isUiSelectedGlobalSessionKey(state, sessionKey)
    ? resolveUiSelectedSessionAgentId(state)
    : undefined;
  const ownership = beginHistoryRequest(
    state,
    client,
    state.connectionEpoch,
    sessionKey,
    requestAgentId,
  );
  const result = await requestOlderChatHistoryPage(
    client,
    sessionKey,
    requestAgentId,
    selector,
    () => acceptsHistoryResult(state, ownership),
    signal,
  );
  if (signal?.aborted || !acceptsHistoryResult(state, ownership)) {
    return undefined;
  }
  return result;
}

export type StagedOlderHistoryPage = NonNullable<
  Awaited<ReturnType<typeof fetchStagedOlderHistoryPage>>
>;

// The staged prefetch deliberately skips beginHistoryRequest: request
// ownership is last-writer-wins, so a background fetch bumping the version
// could invalidate a concurrent tail load's apply. The claim below carries the
// same facts and the pane validates it at consume time instead.
export async function fetchStagedOlderHistoryPage(
  state: ChatState,
  cursor: string,
  signal?: AbortSignal,
) {
  if (!state.client || !state.connected) {
    return undefined;
  }
  const client = state.client;
  const connectionEpoch = state.connectionEpoch;
  const sessionKey = state.sessionKey;
  const version = chatHistoryRequests(state).historyVersion;
  const requestAgentId = isUiSelectedGlobalSessionKey(state, sessionKey)
    ? resolveUiSelectedSessionAgentId(state)
    : undefined;
  const claim = {
    client,
    connectionEpoch,
    sessionKey,
    sessions: state.sessions,
    version,
    agentId: requestAgentId,
  };
  const result = await requestOlderChatHistoryPage(
    client,
    sessionKey,
    requestAgentId,
    { cursor },
    () => acceptsHistoryResult(state, claim),
    signal,
  );
  return { claim, requestedCursor: cursor, result };
}

/** A staged page is valid only for the exact connection, session, and the
 * pagination cursor it was fetched at; any drift means the reactive path must
 * refetch (tail reloads may replace the window, resets reuse session keys). */
export function isStagedOlderHistoryPageCurrent(
  state: ChatState,
  staged: StagedOlderHistoryPage,
): boolean {
  const claim = staged.claim;
  const pagination = state.chatHistoryPagination;
  return (
    acceptsHistoryResult(state, claim) &&
    pagination.hasMore &&
    pagination.olderCursor === staged.requestedCursor
  );
}
