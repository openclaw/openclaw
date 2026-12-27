import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type {
  ControlUiSessionBranch,
  ControlUiSessionPullRequest,
} from "../../../../../src/gateway/control-ui-contract.js";
import { parseGitHubItemPath } from "../../../components/github-link-target.ts";
import type { GitHubPublicationView } from "../../../lib/sessions/github-publication-owner.ts";
import { getSafeLocalStorage } from "../../../local-storage.ts";
import type { ChatPullRequestsProps } from "./chat-pull-request-shared.tsx";

const DISMISSED_STORAGE_KEY = "openclaw.chat.dismissedPullRequests";
const DISMISSED_SESSION_LIMIT = 20;

export function chatPullRequestId(
  pullRequest: Pick<ControlUiSessionPullRequest, "owner" | "repo" | "number">,
): string {
  return `${pullRequest.owner}/${pullRequest.repo}#${pullRequest.number}`.toLowerCase();
}

export function chatBranchId(branch: ControlUiSessionBranch): string {
  return `${branch.owner}/${branch.repo}`.toLowerCase() + `@${branch.branch}`;
}

export function retainedPublication(publication: GitHubPublicationView | undefined) {
  return (
    publication?.result ||
    publication?.locked ||
    (publication?.error && !publication.optionsUnavailable)
  );
}

export function publicationPullRequestTarget(publication: GitHubPublicationView | undefined) {
  const result = publication?.result;
  const url = result?.status === "published" ? URL.parse(result.url) : null;
  const target = url ? parseGitHubItemPath(url) : null;
  return target?.kind === "pull" ? target : undefined;
}

export function publicationPullRequest(
  publication: GitHubPublicationView | undefined,
  pullRequests: readonly ControlUiSessionPullRequest[],
): ControlUiSessionPullRequest | undefined {
  const target = publication?.error ? undefined : publicationPullRequestTarget(publication);
  const id = target && chatPullRequestId(target);
  return id ? pullRequests.find((pr) => chatPullRequestId(pr) === id) : undefined;
}

export function showWorkRow(
  props: Pick<ChatPullRequestsProps, "branch" | "branchDismissed" | "publication" | "pullRequests">,
): boolean {
  return Boolean(
    (!props.branchDismissed && props.branch) ||
    (!props.pullRequests.length &&
      (retainedPublication(props.publication) ||
        (!props.branchDismissed &&
          (props.publication?.choosingNewPublication ||
            (props.publication?.canPublishShared &&
              !props.publication.canPublishPersonal &&
              props.publication.options?.shared))))),
  );
}

export function hasChatPullRequests(
  props: Pick<
    ChatPullRequestsProps,
    "branch" | "branchDismissed" | "publication" | "pullRequests" | "publishedOnly"
  >,
): boolean {
  return (
    props.pullRequests.length > 0 ||
    (props.publishedOnly ? props.publication?.result?.status === "published" : showWorkRow(props))
  );
}

function readDismissedStore(storage: Storage): Record<string, string[]> {
  try {
    const parsed: unknown = JSON.parse(storage.getItem(DISMISSED_STORAGE_KEY) ?? "{}");
    if (!isRecord(parsed)) {
      return {};
    }
    const store: Record<string, string[]> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (Array.isArray(value)) {
        store[key] = value.filter((id): id is string => typeof id === "string");
      }
    }
    return store;
  } catch {
    return {};
  }
}

export function listDismissedChatPullRequests(sessionKey: string): ReadonlySet<string> {
  const storage = getSafeLocalStorage();
  if (!storage || !sessionKey) {
    return new Set();
  }
  return new Set(readDismissedStore(storage)[sessionKey] ?? []);
}

export function dismissChatPullRequest(sessionKey: string, id: string): ReadonlySet<string> {
  const storage = getSafeLocalStorage();
  if (!storage || !sessionKey) {
    return new Set([id]);
  }
  const store = readDismissedStore(storage);
  const ids = new Set(store[sessionKey] ?? []);
  ids.add(id);
  delete store[sessionKey];
  store[sessionKey] = [...ids];
  const staleSessions = Object.keys(store).slice(0, -DISMISSED_SESSION_LIMIT);
  for (const staleKey of staleSessions) {
    delete store[staleKey];
  }
  try {
    storage.setItem(DISMISSED_STORAGE_KEY, JSON.stringify(store));
  } catch {}
  return ids;
}
