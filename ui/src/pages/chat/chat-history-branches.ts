import type { SessionBranch } from "../../api/types.ts";
import { formatUiError } from "../../lib/format-error.ts";
import {
  scopedAgentParamsForSession,
  visibleSessionMatches,
} from "../../lib/sessions/navigation.ts";
import { areUiSessionKeysEquivalent } from "../../lib/sessions/session-key.ts";
import { chatHistoryRequests, type ChatBranchesQueryState } from "./chat-history-state.ts";
import type { ChatState } from "./chat-state-contract.ts";
import { resolveChatSnapshotKey } from "./session-snapshot-key.ts";

const branchClients = new WeakMap<object, number>();
let nextBranchClient = 0;

function branchDataScope(state: ChatState): string | undefined {
  if (!state.client) {
    return undefined;
  }
  let clientId = branchClients.get(state.client);
  if (clientId === undefined) {
    clientId = ++nextBranchClient;
    branchClients.set(state.client, clientId);
  }
  return JSON.stringify([
    clientId,
    resolveChatSnapshotKey(state, { sessionKey: state.sessionKey }),
  ]);
}

export function chatBranchesScopeKey(state: ChatState): string | undefined {
  const dataScope = branchDataScope(state);
  return dataScope && JSON.stringify([state.connectionEpoch, dataScope]);
}

const pendingBranchLoads = new WeakMap<
  ChatState,
  { matches: () => boolean; promise: Promise<void> }
>();

export function retireChatBranchRequests(state: ChatState): void {
  const requests = chatHistoryRequests(state);
  requests.branchVersion += 1;
  if (requests.branchQuery?.query.status === "loading") {
    requests.branchQuery = undefined;
  }
  pendingBranchLoads.delete(state);
}

export function invalidateChatBranches(state: ChatState): void {
  retireChatBranchRequests(state);
  chatHistoryRequests(state).branchQuery = undefined;
  state.chatBranchesConnectionEpoch = null;
}

export function displayedChatSessionBranches(state: ChatState): SessionBranch[] {
  return state.client &&
    chatHistoryRequests(state).branchDataScope === branchDataScope(state) &&
    areUiSessionKeysEquivalent(state.chatBranchesSessionKey, state.sessionKey)
    ? (state.chatBranches ?? [])
    : [];
}

export function getChatBranchesQueryState(state: ChatState): ChatBranchesQueryState {
  const receipt = chatHistoryRequests(state).branchQuery;
  return receipt && receipt.scopeKey === chatBranchesScopeKey(state)
    ? receipt.query
    : { status: "idle" };
}

export function canLoadChatBranches(state: ChatState): boolean {
  return Boolean(state.sessions?.listBranches && state.client && state.connected);
}

export function loadChatBranches(
  state: ChatState,
  options: { retry?: boolean } = {},
): Promise<void> {
  const requests = chatHistoryRequests(state);
  const scopeKey = chatBranchesScopeKey(state);
  if (scopeKey) {
    requests.branchInterest = scopeKey;
  }
  const query = getChatBranchesQueryState(state);
  if (!options.retry && (query.status === "ready" || query.status === "error")) {
    return Promise.resolve();
  }
  return requestChatBranches(state);
}

export function refreshChatBranches(
  state: ChatState,
  options: { ifStale?: boolean } = {},
): Promise<void> {
  // Hidden-pane retirement and invalidation keep interest, but a new connection
  // or conversation must earn its own demand before enumerating the full tree.
  const scopeKey = chatBranchesScopeKey(state);
  if (!scopeKey || chatHistoryRequests(state).branchInterest !== scopeKey) {
    return Promise.resolve();
  }
  // Passive hydration reuses a settled receipt. Mutations and explicit Retry
  // own re-enumeration of a current conversation, including retrying errors.
  const query = getChatBranchesQueryState(state);
  if (options.ifStale && (query.status === "ready" || query.status === "error")) {
    return Promise.resolve();
  }
  return requestChatBranches(state);
}

async function requestChatBranches(state: ChatState): Promise<void> {
  const { sessions, client, sessionKey, connectionEpoch } = state;
  const listBranches = sessions?.listBranches;
  if (!listBranches || !canLoadChatBranches(state)) {
    return;
  }
  const pending = pendingBranchLoads.get(state);
  if (pending?.matches()) {
    return pending.promise;
  }
  const requests = chatHistoryRequests(state);
  const scopeKey = chatBranchesScopeKey(state)!;
  const version = ++requests.branchVersion;
  const agentParams = scopedAgentParamsForSession(state, sessionKey);
  const isScopeCurrent = () =>
    state.client === client &&
    state.connected &&
    state.connectionEpoch === connectionEpoch &&
    chatBranchesScopeKey(state) === scopeKey &&
    visibleSessionMatches(state, sessionKey, agentParams.agentId);
  const isCurrent = () => requests.branchVersion === version && isScopeCurrent();
  requests.branchQuery = { scopeKey, query: { status: "loading" } };
  const promise = (async () => {
    try {
      const branches = await listBranches.call(sessions, sessionKey, agentParams);
      if (isCurrent()) {
        if (JSON.stringify(state.chatBranches ?? []) !== JSON.stringify(branches)) {
          state.chatBranches = branches;
        }
        state.chatBranchesSessionKey = sessionKey;
        state.chatBranchesConnectionEpoch = connectionEpoch;
        // Retained rows survive a transient disconnect without retaining the old
        // client. Account/agent replacement cannot display another scope's rows.
        requests.branchDataScope = branchDataScope(state);
        requests.branchQuery = { scopeKey, query: { status: "ready" } };
      }
    } catch (error) {
      if (isCurrent()) {
        requests.branchQuery = {
          scopeKey,
          query: { status: "error", message: formatUiError(error) },
        };
      }
    }
  })().finally(() => {
    if (requests.branchVersion === version) {
      pendingBranchLoads.delete(state);
    }
  });
  pendingBranchLoads.set(state, {
    matches: () =>
      isCurrent() &&
      state.sessionKey === sessionKey &&
      scopedAgentParamsForSession(state, sessionKey).agentId === agentParams.agentId,
    promise,
  });
  return promise;
}
