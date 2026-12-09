import type { ChatEvent } from "../../../../packages/gateway-protocol/src/schema/logs-chat.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { AgentsListResult } from "../../api/types.ts";
import { t } from "../../i18n/index.ts";
import { nativeHistoryMessageSourceIdentity } from "../../lib/chat/history-message-identity.ts";
import {
  areUiSessionKeysEquivalent,
  isUiSelectedGlobalSessionKey,
  normalizeAgentId,
  resolveUiSelectedSessionAgentId,
} from "../../lib/sessions/session-key.ts";
import { resolveChatAgentId } from "./chat-agent-id.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import { loadChatBranches } from "./chat-history-branches.ts";
import { hydrateChatHistory } from "./chat-history-hydration.ts";
import type { ChatHistoryResult, ObservedChatHistoryResult } from "./chat-history-snapshot.ts";
import { clearHistoryCursor, historySessionId } from "./chat-history-snapshot.ts";
import {
  chatHistoryRequests,
  hasReconnectHistoryGap,
  getChatHistoryLoadState,
  getAcceptedChatHistorySession,
  matchesChatHistoryTarget,
  setChatHistoryLoad,
} from "./chat-history-state.ts";
import { readChatInputRunIds } from "./chat-pending-inputs.ts";
import type { ChatRunStartupPhase } from "./chat-run-startup.ts";
import type { ChatHistoryHost, ChatState } from "./chat-state-contract.ts";
import { readChatHistoryCursor, readChatHistoryState } from "./session-message-cache.ts";
import { isLiveTerminalForRun } from "./terminal-message-identity.ts";

type LoadChatHistoryOptions = {
  fullPage?: boolean;
  deferBranches?: boolean;
  /** `append`: a transcript append that the first publication may precede. */
  supersedeInFlight?: boolean | "append";
  startup?: boolean;
  eventRefresh?: boolean;
  terminal?: boolean;
  reconciledRunId?: string;
};

type ChatErrorDetail = Extract<ChatEvent, { state: "error" }>["errorDetail"];

export function requiresChatHistoryReload(
  result: ChatHistoryResult,
  sessionId: string,
  boundary?: string | null,
): boolean {
  return Boolean(
    result.windowReset ||
    (sessionId && historySessionId(result) !== sessionId) ||
    (boundary && nativeHistoryMessageSourceIdentity(result.messages?.[0]) !== boundary),
  );
}

export async function reloadChatHistoryWindow(state: ChatHistoryHost): Promise<void> {
  const ownsConnection = captureChatConnectionOwner(state);
  const sessionKey = state.sessionKey;
  const agentId = resolveChatAgentId(state);
  // Cursor reset is not an empty snapshot. Keep the observed reset until
  // authoritative hydration adopts history with pending and live custody.
  chatHistoryRequests(state).windowReset = {
    isCurrent: () =>
      ownsConnection() && state.sessionKey === sessionKey && resolveChatAgentId(state) === agentId,
  };
  clearHistoryCursor(state, sessionKey, agentId);
  if (!(await loadChatHistory(state, { supersedeInFlight: true, fullPage: true }))) {
    throw new Error(state.chatError ?? t("chat.thread.earlierInterrupted"));
  }
}

export function canSkipReconciledHistory(input: {
  healthy: boolean;
  recovery: boolean;
  pendingInputs: boolean;
  terminal: boolean;
}): boolean {
  return input.healthy && input.terminal && !input.recovery && !input.pendingInputs;
}

const EVENT_HISTORY_SETTLE_MS = 300;
const historyCooldown = new WeakMap<ChatHistoryHost, { current: () => boolean; until: number }>();
const scheduledEventHistory = new WeakMap<
  ChatHistoryHost,
  { current: () => boolean; options: LoadChatHistoryOptions; timer?: ReturnType<typeof setTimeout> }
>();

export function scheduleChatEventHistory(
  state: ChatHistoryHost,
  options: LoadChatHistoryOptions,
): void {
  // Fence an in-flight snapshot immediately; its owner already has one trailing slot.
  if (getChatHistoryLoadState(state).phase === "in-flight") {
    void loadChatHistory(state, { ...options, eventRefresh: true });
    return;
  }
  const scheduled = scheduledEventHistory.get(state);
  if (scheduled?.current()) {
    scheduled.options.deferBranches &&= options.deferBranches === true;
    if (options.supersedeInFlight === true || !scheduled.options.supersedeInFlight) {
      scheduled.options.supersedeInFlight = options.supersedeInFlight;
    }
    if (options.terminal) {
      clearTimeout(scheduled.timer);
      void loadChatHistory(state, { ...scheduled.options, terminal: true, eventRefresh: true });
    }
    return;
  }
  const ownsConnection = captureChatConnectionOwner(state);
  const { sessionKey, currentSessionId } = state;
  const agentId = resolveChatAgentId(state);
  const batch: NonNullable<ReturnType<typeof scheduledEventHistory.get>> = {
    current: () =>
      ownsConnection() &&
      state.sessionKey === sessionKey &&
      state.currentSessionId === currentSessionId &&
      resolveChatAgentId(state) === agentId,
    options: { ...options },
  };
  scheduledEventHistory.set(state, batch);
  const publish = () => {
    if (scheduledEventHistory.get(state) !== batch) {
      return;
    }
    scheduledEventHistory.delete(state);
    if (batch.current()) {
      void loadChatHistory(state, { ...batch.options, eventRefresh: true });
    }
  };
  if (options.terminal) {
    publish();
  } else {
    const cooldown = historyCooldown.get(state);
    batch.timer = setTimeout(
      publish,
      Math.max(
        EVENT_HISTORY_SETTLE_MS,
        cooldown?.current() ? cooldown.until - performance.now() : 0,
      ),
    );
  }
}

export async function loadChatHistory(
  state: ChatHistoryHost,
  opts: LoadChatHistoryOptions = {},
): Promise<ObservedChatHistoryResult | undefined> {
  const sessionKey = state.sessionKey;
  const requestAgentId = isUiSelectedGlobalSessionKey(state, sessionKey)
    ? resolveUiSelectedSessionAgentId(state)
    : undefined;
  const previous = getChatHistoryLoadState(state);
  // Hidden custody refreshes may consume paused startup, but cannot downgrade
  // the first authoritative admission or open its send gate prematurely.
  const startup =
    opts.startup === true ||
    ((previous.phase === "pending-presentation" || previous.phase === "pending-connection") &&
      previous.startup);
  const creationPending =
    state.chatSubmissions?.creation?.sessionKey === sessionKey ||
    state.hasPendingInitialTurn?.(sessionKey);
  const requests = chatHistoryRequests(state);
  const subscription = state.chatSessionMessageSubscription;
  const reconciledRunId = opts.reconciledRunId;
  // Only elide reconciliation with a current transcript, matching live subscription
  // and a delivered terminal. Missing replies, custody and gap recovery still read.
  if (
    reconciledRunId &&
    canSkipReconciledHistory({
      healthy: Boolean(
        subscription &&
        areUiSessionKeysEquivalent(subscription.key, sessionKey) &&
        (!requestAgentId || subscription.agentId === requestAgentId) &&
        getAcceptedChatHistorySession(state) &&
        !requests.subscriptionError &&
        !requests.subscriptionRetry,
      ),
      recovery: startup || Boolean(opts.supersedeInFlight),
      pendingInputs: readChatInputRunIds(state).length > 0,
      terminal: state.chatMessages.some((message) =>
        isLiveTerminalForRun(message, reconciledRunId),
      ),
    })
  ) {
    return undefined;
  }
  scheduledEventHistory.delete(state);
  if (!state.client || !state.connected) {
    setChatHistoryLoad(state, { phase: "pending-connection", sessionKey, requestAgentId, startup });
    state.chatLoading = true;
    return undefined;
  }
  const method = startup ? "chat.startup" : "chat.history";
  const client = state.client;
  const sessions = state.sessions;
  const connectionEpoch = state.connectionEpoch;
  const ownsConnection = captureChatConnectionOwner(state);
  const connectionIsCurrent = () => ownsConnection() && state.sessions === sessions;
  const targetIsCurrent = () => matchesChatHistoryTarget(state, sessionKey, requestAgentId);
  const deltaCursor = readChatHistoryCursor(state);
  const compactTail = Boolean(
    !startup &&
    !opts.fullPage &&
    deltaCursor === undefined &&
    !requests.windowReset?.isCurrent() &&
    state.chatMessages.length &&
    (getAcceptedChatHistorySession(state) || hasReconnectHistoryGap(state)),
  );
  const requestModeKey = deltaCursor === undefined ? "page" : `cursor:${deltaCursor}`;
  const inputRunIds = readChatInputRunIds(state);
  const requestKeyPrefix = JSON.stringify([
    connectionEpoch,
    method,
    sessionKey,
    requestAgentId ?? "",
    inputRunIds,
    compactTail,
  ]);
  const requestKey = `${requestKeyPrefix}${requestModeKey}${JSON.stringify(readChatHistoryState(state, deltaCursor)?.stateRevision ?? null)}`;
  const inFlight = requests.historyLoad;
  // Retire stale publication immediately, but let its raw read settle before
  // issuing one fresh snapshot for all changes observed while it was pending.
  if (
    inFlight.phase === "in-flight" &&
    inFlight.sessionKey === sessionKey &&
    inFlight.requestAgentId === requestAgentId &&
    inFlight.client === client &&
    inFlight.sessions === sessions &&
    inFlight.connectionEpoch === connectionEpoch
  ) {
    if (inFlight.refresh) {
      inFlight.refresh.eventRefresh &&= opts.eventRefresh === true;
      inFlight.refresh.terminal ||= opts.terminal === true;
      inFlight.refresh.startup ||= startup;
      inFlight.refresh.fullPage ||= opts.fullPage === true;
      inFlight.refresh.deferBranches &&= opts.deferBranches === true;
      // A queued append refresh may have kept the read; stronger changes retire it.
      if (opts.supersedeInFlight === true) {
        inFlight.refresh.version = ++requests.historyVersion;
      }
      return inFlight.refresh.promise;
    }
    if (!opts.supersedeInFlight && inFlight.key === requestKey) {
      return inFlight.promise;
    }
    // An append cannot be erased before any transcript is shown, and the refresh
    // still follows. Retiring the first read anyway lets a busy run's appends keep
    // the chat loading forever.
    if (opts.supersedeInFlight !== "append" || requests.acceptedHistory) {
      requests.historyVersion++;
    }
    const refresh = {
      eventRefresh: opts.eventRefresh === true,
      terminal: opts.terminal === true,
      startup: startup || inFlight.startup,
      fullPage: opts.fullPage === true || inFlight.fullPage === true,
      deferBranches: opts.deferBranches === true,
      version: requests.historyVersion,
      promise: Promise.resolve<ObservedChatHistoryResult | undefined>(undefined),
    };
    refresh.promise = inFlight.request.then(() => {
      if (
        requests.historyVersion !== refresh.version ||
        !connectionIsCurrent() ||
        !targetIsCurrent()
      ) {
        return undefined;
      }
      if (refresh.eventRefresh && !refresh.startup && !refresh.fullPage) {
        scheduleChatEventHistory(state, refresh);
        return undefined;
      }
      return loadChatHistory(state, refresh);
    });
    inFlight.refresh = refresh;
    return refresh.promise;
  }
  const started = performance.now();
  const promise = hydrateChatHistory(
    state,
    client,
    connectionEpoch,
    sessions,
    sessionKey,
    requestAgentId,
    method,
    inputRunIds,
    requestKeyPrefix,
    compactTail,
  ).then((result) => {
    const current = requests.historyLoad;
    if (current.phase === "in-flight" && current.request === promise) {
      const completed = performance.now();
      historyCooldown.set(state, {
        current: () => connectionIsCurrent() && targetIsCurrent(),
        until: completed + Math.max(2000, completed - started),
      });
      if (result) {
        // Appends can invalidate branch tips while this coalesced history read is pending.
        // Check freshness on settlement so that invalidation is not lost to its early return.
        if (
          opts.deferBranches !== true &&
          (!areUiSessionKeysEquivalent(state.chatBranchesSessionKey, sessionKey) ||
            state.chatBranchesConnectionEpoch !== connectionEpoch)
        ) {
          void loadChatBranches(state);
        }
        setChatHistoryLoad(state, {
          phase: "committed",
          sessions,
          client,
          connectionEpoch,
          sessionKey,
          requestAgentId,
          sessionInfo: result.sessionInfo,
          // A read begun during creation cannot prove that its provisional key expired.
          sessionId: historySessionId(result) ?? (creationPending ? undefined : null),
        });
        const held = requests.heldLive;
        delete requests.heldLive;
        if (held?.current()) {
          for (const publish of held.publish) {
            if (held.current()) publish();
          }
        }
      } else if (targetIsCurrent() && !connectionIsCurrent()) {
        setChatHistoryLoad(state, {
          phase: "pending-connection",
          sessionKey,
          requestAgentId,
          startup,
        });
        state.chatLoading = true;
      } else {
        setChatHistoryLoad(state, { phase: "idle" });
        state.chatLoading = false;
      }
    }
    return result;
  });
  const load: Extract<ReturnType<typeof getChatHistoryLoadState>, { phase: "in-flight" }> = {
    phase: "in-flight",
    sessions,
    client,
    connectionEpoch,
    key: requestKey,
    fullPage: opts.fullPage,
    request: promise,
    promise,
    sessionKey,
    requestAgentId,
    startup,
  };
  // Consumers await the current snapshot, including replacements admitted while
  // this read is pending. Refresh scheduling waits only for the raw request.
  load.promise = promise.then((result) => load.refresh?.promise ?? result);
  setChatHistoryLoad(state, load);
  return load.promise;
}

export function resumePendingChatHistoryLoad(
  state: ChatHistoryHost,
): Promise<ObservedChatHistoryResult | undefined> | undefined {
  const load = getChatHistoryLoadState(state);
  if (
    load.phase === "pending-connection" ||
    load.phase === "pending-presentation" ||
    (load.phase === "failed" && load.retryable)
  ) {
    return loadChatHistory(state, { startup: load.startup, deferBranches: true });
  }
  return undefined;
}

export function applyChatAgentsList(
  state: ChatState,
  agentsList: AgentsListResult | undefined,
  client: GatewayBrowserClient,
) {
  if (!agentsList || state.client !== client || !state.connected) {
    return;
  }
  state.agentsList = agentsList;
  state.agentsError = null;
  const selectedId =
    typeof state.agentsSelectedId === "string" && state.agentsSelectedId.trim()
      ? normalizeAgentId(state.agentsSelectedId)
      : undefined;
  if (selectedId && agentsList.agents.some((entry) => normalizeAgentId(entry.id) === selectedId)) {
    return;
  }
  state.agentsSelectedId =
    typeof agentsList.defaultId === "string" && agentsList.defaultId.trim()
      ? agentsList.defaultId
      : (agentsList.agents[0]?.id ?? null);
}

export type ChatEventPayload = {
  runId?: string;
  seq?: number;
  sessionKey: string;
  agentId?: string;
  state: "status" | "delta" | "final" | "aborted" | "error";
  phase?: ChatRunStartupPhase;
  waitReason?: "response" | "slot";
  retry?: NonNullable<Extract<ChatEvent, { state: "status" }>["retry"]>;
  message?: unknown;
  deltaText?: string;
  replace?: boolean;
  errorMessage?: string;
  suppressErrorNotice?: boolean;
  errorKind?: Extract<ChatEvent, { state: "error" }>["errorKind"];
  errorDetail?: ChatErrorDetail;
  stopReason?: string;
  localModelMayStillBeFinishing?: boolean;
  yielded?: true;
};
