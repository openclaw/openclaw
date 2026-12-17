import {
  matrixDmThreadEventId,
  normalizeSessionKeyPreservingOpaquePeerIds,
} from "@openclaw/session-url-contract/session-key-normalization";
import type { SessionBranch } from "../../api/types.ts";
import { formatUiError } from "../../lib/format-error.ts";
import {
  scopedAgentParamsForSession,
  visibleSessionMatches,
} from "../../lib/sessions/navigation.ts";
import {
  resolveUiConversationIdentity,
  resolveUiDefaultAgentId,
} from "../../lib/sessions/session-key.ts";
import { chatHistoryRequests, type ChatBranchesQueryState } from "./chat-history-state.ts";
import type { ChatState } from "./chat-state-contract.ts";
import {
  resolveChatSnapshotScopeKey,
  resolveChatSnapshotSourceId,
} from "./session-snapshot-key.ts";

export function chatBranchConversationIdentity(state: ChatState, sessionKey = state.sessionKey) {
  const identity = resolveUiConversationIdentity(state, sessionKey);
  // Bare keys omit a canonical agent; bind their advertised default owner so
  // same-epoch changes retire reads and presentation, independent of the picker.
  return {
    ...identity,
    // DM thread event IDs are opaque even when their routing prefix is not.
    sessionKey: matrixDmThreadEventId(sessionKey)
      ? normalizeSessionKeyPreservingOpaquePeerIds(sessionKey)
      : identity.sessionKey,
    agentId: identity.agentId ?? resolveUiDefaultAgentId(state),
  };
}

function branchDataScope(state: ChatState): string | undefined {
  if (!state.client) {
    return undefined;
  }
  // Share account provenance with snapshots, but keep per-sender global and
  // main conversations distinct through their canonical live identity.
  return JSON.stringify([
    resolveChatSnapshotSourceId(state),
    resolveChatSnapshotScopeKey(state),
    chatBranchConversationIdentity(state),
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
}

export function displayedChatSessionBranches(state: ChatState): SessionBranch[] {
  return state.client && chatHistoryRequests(state).branchDataScope === branchDataScope(state)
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
  return requestChatBranches(state, !options.retry);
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
  return requestChatBranches(state, options.ifStale);
}

async function requestChatBranches(state: ChatState, reuseSettled = false): Promise<void> {
  // Reopening and passive hydration share a settled receipt. Mutations and
  // explicit Retry own re-enumeration, including retrying errors.
  const query = getChatBranchesQueryState(state);
  if (reuseSettled && (query.status === "ready" || query.status === "error")) {
    return;
  }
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
    matches: isCurrent,
    promise,
  });
  return promise;
}
