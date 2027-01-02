import { sleepWithAbort as sleep } from "@openclaw/retry";
import type { ChatEvent } from "../../../../packages/gateway-protocol/src/schema/logs-chat.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { AgentsListResult } from "../../api/types.ts";
import {
  isUiSelectedGlobalSessionKey,
  normalizeAgentId,
  resolveUiSelectedSessionAgentId,
} from "../../lib/sessions/session-key.ts";
import { refreshChatBranches } from "./chat-history-branches.ts";
import { hydrateChatHistory, type RecoveredChatHistory } from "./chat-history-hydration.ts";
import type { ObservedChatHistoryResult } from "./chat-history-snapshot.ts";
import { historySessionId } from "./chat-history-snapshot.ts";
import {
  acceptsHistoryResult,
  chatHistoryRequests,
  getChatHistoryLoadState,
  localTurn,
  matchesChatHistoryTarget,
  matchesChatSendTarget,
  setChatHistoryLoad,
} from "./chat-history-state.ts";
import { projectedPrompts } from "./chat-history-stream.ts";
import { readChatInputRunIds } from "./chat-pending-inputs.ts";
import { pendingReconnectPaint } from "./chat-reconnect-reply.ts";
import type { ChatRunStartupPhase } from "./chat-run-startup.ts";
import type { ChatHistoryHost, ChatState } from "./chat-state-contract.ts";
import { pendingHistoryReads } from "./history-merge.ts";
import { readChatHistoryCursor, readChatHistoryState } from "./session-message-cache.ts";

type LoadChatHistoryOptions = {
  completedRun?: () => string | undefined;
  deferredRunId?: string;
  snapshot?: {
    quiet?: boolean;
    receipt?: string;
    busy?: true;
    bindTurn?: ReturnType<typeof localTurn>;
  };
  deferBranches?: boolean;
  supersedeInFlight?: boolean | "append";
  fresh?: boolean;
  startup?: boolean;
  reconcileBeforeSend?: boolean;
  recovered?: RecoveredChatHistory;
};

type ChatErrorDetail = Extract<ChatEvent, { state: "error" }>["errorDetail"];

function historyTarget(state: ChatHistoryHost) {
  const { client, sessions, connectionEpoch, sessionKey } = state;
  const requestAgentId = isUiSelectedGlobalSessionKey(state, sessionKey)
    ? resolveUiSelectedSessionAgentId(state)
    : undefined;
  return { client, sessions, connectionEpoch, sessionKey, requestAgentId };
}

export async function refreshChatHistoryAfterRetry(
  state: ChatHistoryHost,
  sessionId: string,
  runId: string,
  ownsRetry: () => boolean,
): Promise<void> {
  const { requestAgentId, client, ...target } = historyTarget(state);
  if (!client) {
    return;
  }
  const requests = chatHistoryRequests(state);
  const opening = getChatHistoryLoadState(state);
  const ownership = {
    version: requests.historyVersion,
    ...target,
    client,
    agentId: requestAgentId,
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
  const { client, ...target } = historyTarget(state);
  const { sessions, connectionEpoch, sessionKey, requestAgentId } = target;
  let previous = getChatHistoryLoadState(state);
  const startup =
    opts.startup === true ||
    ((previous.phase === "pending-presentation" || previous.phase === "pending-connection") &&
      previous.startup);
  const creationPending =
    state.chatSubmissions?.creation?.sessionKey === sessionKey ||
    state.hasPendingInitialTurn?.(sessionKey);
  const requests = chatHistoryRequests(state);
  if (!client || !state.connected) {
    setChatHistoryLoad(state, { phase: "pending-connection", sessionKey, requestAgentId, startup });
    state.chatLoading = true;
    return undefined;
  }
  const method = startup ? "chat.startup" : "chat.history";
  const connection = { ...target, client };
  const { snapshot: full, deferredRunId: local } = opts;
  const deltaCursor = full ? undefined : readChatHistoryCursor(state);
  const ids = opts.recovered?.inputRunIds ?? readChatInputRunIds(state);
  const inputRunIds = full?.receipt && !ids.includes(full.receipt) ? [full.receipt] : ids;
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
      full && [state.currentSessionId, requests.subscriptionGeneration],
      runIds,
      cursor,
      history?.stateRevision,
    ]);
  const requestKey = historyKey(deltaCursor, readChatHistoryState(state, deltaCursor));
  const run = opts.supersedeInFlight && (local ?? projectedPrompts.get(previous)?.item.sendRunId);
  const defer = run && !requests.historyRead && opts.completedRun?.() === run;
  if (defer) {
    const end = (): undefined => void pendingHistoryReads.delete(state);
    const request = sleep(64, (requests.historyRead = new AbortController()).signal).then(end, end);
    previous = { ...connection, phase: "in-flight", key: run, startup, request, promise: request };
  }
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
    if (full && (full.bindTurn || inFlight.refresh || inFlight.key !== requestKey)) {
      const page = requests.acceptedHistory;
      await (inFlight.refresh?.promise ?? inFlight.promise);
      const current = full.bindTurn
        ? localTurn(state) === full.bindTurn && !full.bindTurn.sessionId
        : page && matchesChatSendTarget(state, page);
      return current ? loadChatHistory(state, opts) : undefined;
    }
    if (inFlight.refresh) {
      inFlight.refresh.startup ||= startup;
      inFlight.refresh.deferBranches &&= opts.deferBranches === true;
      inFlight.refresh.fresh ||= opts.fresh === true;
      if (opts.completedRun || opts.supersedeInFlight) {
        inFlight.refresh.completedRun = opts.completedRun;
      }
      if (opts.supersedeInFlight === true) {
        inFlight.refresh.version = ++requests.historyVersion;
      }
      return inFlight.refresh.promise;
    }
    if (!opts.supersedeInFlight && !opts.fresh && inFlight.key === requestKey) {
      return inFlight.promise;
    }
    const receipt = inFlight.snapshot?.receipt;
    if (
      (opts.supersedeInFlight || !receipt) &&
      (opts.supersedeInFlight !== "append" || requests.acceptedHistory)
    ) {
      requests.historyVersion++;
    }
    const refresh = {
      snapshot: full ?? (receipt ? undefined : inFlight.snapshot),
      completedRun: opts.completedRun,
      startup: startup || inFlight.startup,
      reconcileBeforeSend: !requests.sendTarget,
      deferBranches: opts.deferBranches === true,
      fresh: opts.fresh === true,
      version: requests.historyVersion,
      promise: Promise.resolve<ObservedChatHistoryResult | undefined>(undefined),
    };
    const admit = () => {
      if (
        !acceptsHistoryResult(state, {
          ...connection,
          agentId: requestAgentId,
          version: refresh.version,
        })
      ) {
        return undefined;
      }
      if (defer) {
        refresh.completedRun =
          refresh.fresh || requests.recallInvalidated ? undefined : refresh.completedRun;
        setChatHistoryLoad(state, { phase: "idle" });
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
    };
    let started: ReturnType<typeof admit>;
    refresh.promise = inFlight.request.then(() => started ?? admit());
    inFlight.refresh = refresh;
    if (defer) {
      pendingHistoryReads.set(state, () => (started ??= admit()));
      state.chatLoading = true;
      setChatHistoryLoad(state, Object.assign(inFlight, { promise: refresh.promise }));
    }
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
    (recovered) => void loadChatHistory(state, { deferBranches: true, recovered }),
    opts.recovered,
    opts.completedRun?.(),
    full,
  ).then((result) => {
    const current = requests.historyLoad;
    if (current.phase === "in-flight" && current.request === promise) {
      if (result) {
        if (opts.deferBranches !== true) {
          void refreshChatBranches(state, { ifStale: true });
        }
        setChatHistoryLoad(state, {
          phase: "committed",
          ...connection,
          sessionInfo: result.sessionInfo,
          deltaCursor: result.deltaCursor,
          sessionId: historySessionId(result) ?? (creationPending ? undefined : null),
        });
      } else if (
        !matchesChatHistoryTarget(state, sessionKey, requestAgentId) ||
        getChatHistoryLoadState(state).phase !== "pending-connection"
      ) {
        setChatHistoryLoad(state, { phase: "idle" });
        state.chatLoading = false;
      }
    }
    return result;
  });
  const load: Extract<ReturnType<typeof getChatHistoryLoadState>, { phase: "in-flight" }> = {
    phase: "in-flight",
    ...connection,
    startup,
    key: requestKey,
    quietTurn: full?.quiet ? localTurn(state) : undefined,
    request: promise,
    promise,
  };
  if (!full?.busy) {
    load.snapshot = full && { receipt: full.receipt };
    load.promise = promise.then((result) => load.refresh?.promise ?? result);
  }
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
