import { readSessionProjectionFinalMessageIdentity } from "@openclaw/gateway-client/browser";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { parseGitHubLinkTarget } from "../../components/github-link-target.ts";
import {
  resolveUiConversationIdentity,
  type UiSessionDefaultsHost,
} from "../../lib/sessions/session-key.ts";
import { normalizeFinalAssistantMessage } from "./terminal-message-identity.ts";

const GITHUB_URL_CANDIDATE = /https:\/\/github\.com\/[^\s<>()\]}'"`]+/giu;
const PR_REFRESH_RECEIPT_LIMIT = 200;
const PR_REFRESH_RECEIPT_MAX_CHARS = 4_096;
const STREAM_PR_LINK_TAIL_CHARS = 256;

export type PullRequestRefreshHost = UiSessionDefaultsHost & {
  client: GatewayBrowserClient | null;
  connectionEpoch: number;
  sessionKey: string;
  refreshSessionPullRequests?: (options?: {
    refresh?: boolean;
    automatic?: boolean;
  }) => boolean | Promise<boolean>;
};

type RefreshOwner = {
  client: PullRequestRefreshHost["client"];
  connectionEpoch: number;
  conversation: string;
  refreshes: Map<string, true | Promise<boolean>>;
  tail?: { runId: string; text: string };
};

const refreshOwners = new WeakMap<object, RefreshOwner>();

export function pullRequestLinksIn(text: unknown): string[] {
  if (typeof text !== "string" || !text.includes("github.com")) {
    return [];
  }
  const links: string[] = [];
  for (const match of text.matchAll(GITHUB_URL_CANDIDATE)) {
    const href = match[0].replace(/[.,;:!?]+$/u, "");
    if (parseGitHubLinkTarget(href)?.kind === "pull") {
      links.push(href);
    }
  }
  return links;
}

function refreshOwner(state: PullRequestRefreshHost): RefreshOwner {
  const conversation = JSON.stringify(resolveUiConversationIdentity(state, state.sessionKey));
  let owner = refreshOwners.get(state);
  if (
    !owner ||
    owner.client !== state.client ||
    owner.connectionEpoch !== state.connectionEpoch ||
    owner.conversation !== conversation
  ) {
    owner = {
      client: state.client,
      connectionEpoch: state.connectionEpoch,
      conversation,
      refreshes: new Map(),
    };
    refreshOwners.set(state, owner);
  }
  return owner;
}

function requestRefresh(
  state: PullRequestRefreshHost,
  owner: RefreshOwner,
  key: string | null,
): void {
  const remember = key !== null && key.length <= PR_REFRESH_RECEIPT_MAX_CHARS;
  if (remember && owner.refreshes.has(key)) {
    return;
  }
  const admission = state.refreshSessionPullRequests?.({ refresh: true, automatic: true });
  if (!remember || !admission) {
    return;
  }
  const { refreshes } = owner;
  refreshes.set(key, admission);
  if (refreshes.size > PR_REFRESH_RECEIPT_LIMIT) {
    const oldest = refreshes.keys().next().value;
    if (oldest !== undefined) {
      refreshes.delete(oldest);
    }
  }
  if (admission !== true) {
    const settle = (admitted: boolean) => {
      if (refreshes.get(key) !== admission) {
        return;
      }
      if (admitted && refreshOwners.get(state) === owner) {
        refreshes.set(key, true);
      } else {
        refreshes.delete(key);
      }
    };
    void admission.then(settle, () => settle(false));
  }
}

export function retirePullRequestRefreshes(state: object): void {
  refreshOwners.delete(state);
}

export function refreshPullRequestsForStreamedLinks(
  state: PullRequestRefreshHost,
  runId: string | undefined,
  deltaText: string,
): void {
  const owner = refreshOwner(state);
  const runKey = runId ?? "";
  const key = JSON.stringify(["stream", runKey]);
  if (owner.refreshes.has(key)) {
    return;
  }
  const joined = (owner.tail?.runId === runKey ? owner.tail.text : "") + deltaText;
  owner.tail = { runId: runKey, text: joined.slice(-STREAM_PR_LINK_TAIL_CHARS) };
  if (pullRequestLinksIn(joined).length > 0) {
    requestRefresh(state, owner, key);
  }
}

export function refreshPullRequestsForFinalReply(
  state: PullRequestRefreshHost,
  runId: string | undefined,
  message: unknown,
): void {
  const identity = readSessionProjectionFinalMessageIdentity(
    normalizeFinalAssistantMessage(message),
  );
  requestRefresh(
    state,
    refreshOwner(state),
    runId && identity ? JSON.stringify(["final", runId, identity]) : null,
  );
}
