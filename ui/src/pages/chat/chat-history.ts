import type { ChatEvent } from "../../../../packages/gateway-protocol/src/schema/logs-chat.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { AgentsListResult } from "../../api/types.ts";
import {
  isUiSelectedGlobalSessionKey,
  normalizeAgentId,
  resolveUiSelectedSessionAgentId,
} from "../../lib/sessions/session-key.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import { refreshChatBranches } from "./chat-history-branches.ts";
import { hydrateChatHistory } from "./chat-history-hydration.ts";
import type { ObservedChatHistoryResult } from "./chat-history-snapshot.ts";
import { historySessionId } from "./chat-history-snapshot.ts";
import {
  acceptsHistoryResult,
  chatHistoryRequests,
  getChatHistoryLoadState,
  matchesChatHistoryTarget,
  setChatHistoryLoad,
} from "./chat-history-state.ts";
import { readChatInputRunIds } from "./chat-pending-inputs.ts";
import { pendingReconnectPaint } from "./chat-reconnect-reply.ts";
import type { ChatRunStartupPhase } from "./chat-run-startup.ts";
import type { ChatHistoryHost, ChatState } from "./chat-state-contract.ts";
import { readChatHistoryCursor, readChatHistoryState } from "./session-message-cache.ts";

type LoadChatHistoryOptions = {
  deferBranches?: boolean;
  supersedeInFlight?: boolean | "append";
  fresh?: boolean;
  startup?: boolean;
  reconcileBeforeSend?: boolean;
};

type ChatErrorDetail = Extract<ChatEvent, { state: "error" }>["errorDetail"];

export async function refreshChatHistoryAfterRetry(
  state: ChatHistoryHost,
  sessionId: string,
  runId: string,
  ownsRetry: () => boolean,
): Promise<void> {
  const { client, sessions, connectionEpoch, sessionKey } = state;
  if (!client) {
    return;
  }
  const requests = chatHistoryRequests(state);
  const opening = getChatHistoryLoadState(state);
  const ownership = {
    version: requests.historyVersion,
    client,
    sessions,
    connectionEpoch,
    sessionKey,
    agentId: isUiSelectedGlobalSessionKey(state, sessionKey)
      ? resolveUiSelectedSessionAgentId(state)
      : undefined,
  };
  if (
    opening.phase === "in-flight" &&
    opening.startup &&
    !opening.refresh &&
    !requests.windowReset?.isCurrent()
  ) {
    await opening.request;
  }
  const paint = pendingReconnectPaint(state, runId);
  if (
    (!paint || (await paint)) &&
    acceptsHistoryResult(state, ownership) &&
    state.currentSessionId === sessionId &&
    ownsRetry()
  ) {
    await loadChatHistory(state, { fresh: true });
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
  const startup =
    opts.startup === true ||
    ((previous.phase === "pending-presentation" || previous.phase === "pending-connection") &&
      previous.startup);
  const creationPending =
    state.chatSubmissions?.creation?.sessionKey === sessionKey ||
    state.hasPendingInitialTurn?.(sessionKey);
  const requests = chatHistoryRequests(state);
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
  const inputRunIds = readChatInputRunIds(state);
  const historyKey = (
    cursor: string | undefined,
    history: ReturnType<typeof readChatHistoryState>,
    runIds = inputRunIds,
  ) =>
    JSON.stringify([
      connectionEpoch,
      method,
      sessionKey,
      requestAgentId,
      runIds,
      cursor,
      history?.stateRevision,
    ]);
  const requestKey = historyKey(deltaCursor, readChatHistoryState(state, deltaCursor));
  if (
    opts.reconcileBeforeSend ||
    startup ||
    opts.fresh ||
    creationPending ||
    inputRunIds.length ||
    requests.windowReset?.isCurrent() ||
    previous.phase === "failed" ||
    previous.phase === "pending-connection" ||
    previous.phase === "pending-presentation"
  ) {
    delete requests.sendTarget;
  }
  if (previous.phase === "in-flight") {
    const inFlight = previous;
    if (inFlight.refresh) {
      inFlight.refresh.startup ||= startup;
      inFlight.refresh.deferBranches &&= opts.deferBranches === true;
      inFlight.refresh.fresh ||= opts.fresh === true;
      if (opts.supersedeInFlight === true) {
        inFlight.refresh.version = ++requests.historyVersion;
      }
      return inFlight.refresh.promise;
    }
    if (!opts.supersedeInFlight && !opts.fresh && inFlight.key === requestKey) {
      return inFlight.promise;
    }
    if (opts.supersedeInFlight !== "append" || requests.acceptedHistory) {
      requests.historyVersion++;
    }
    const refresh = {
      startup: startup || inFlight.startup,
      reconcileBeforeSend: !requests.sendTarget,
      deferBranches: opts.deferBranches === true,
      fresh: opts.fresh === true,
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
      const pending = loadChatHistory(state, refresh);
      const next = requests.historyLoad;
      if (
        requests.sendTarget &&
        next.phase === "in-flight" &&
        inFlight.idleAppendSequence !== undefined
      ) {
        next.idleAppendSequence = inFlight.idleAppendSequence;
      }
      return pending;
    });
    inFlight.refresh = refresh;
    return refresh.promise;
  }
  const promise = hydrateChatHistory(
    state,
    client,
    connectionEpoch,
    sessions,
    sessionKey,
    requestAgentId,
    method,
    inputRunIds,
    historyKey,
    opts.fresh === true,
  ).then((result) => {
    const current = requests.historyLoad;
    if (current.phase === "in-flight" && current.request === promise) {
      if (result) {
        if (opts.deferBranches !== true) {
          void refreshChatBranches(state, { ifStale: true });
        }
        const snapshot = result.inFlightRun;
        setChatHistoryLoad(state, {
          phase: "committed",
          inFlightStart:
            snapshot?.startedAt != null &&
            snapshot.startedAt > 0 &&
            snapshot.startedAt <= Date.now()
              ? { runId: snapshot.runId, startedAt: snapshot.startedAt }
              : undefined,
          sessions,
          client,
          connectionEpoch,
          sessionKey,
          requestAgentId,
          sessionInfo: result.sessionInfo,
          deltaCursor: result.deltaCursor,
          sessionId: historySessionId(result) ?? (creationPending ? undefined : null),
        });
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
    request: promise,
    promise,
    sessionKey,
    requestAgentId,
    startup,
  };
  load.promise = promise.then((result) => load.refresh?.promise ?? result);
  setChatHistoryLoad(state, load);
  return load.promise;
}

export function resumePendingChatHistoryLoad(
  state: ChatHistoryHost,
  startup = false,
): Promise<ObservedChatHistoryResult | undefined> | undefined {
  const load = getChatHistoryLoadState(state);
  if (
    load.phase === "pending-connection" ||
    load.phase === "pending-presentation" ||
    (load.phase === "failed" && load.retryable)
  ) {
    return loadChatHistory(state, { startup: startup || load.startup, deferBranches: true });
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
