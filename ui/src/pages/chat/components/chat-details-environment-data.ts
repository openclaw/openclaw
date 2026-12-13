import { hasDesktopDetailsMachine } from "./chat-details-content-presence.ts";
import type { ChatDetailsProps } from "./chat-details-types.ts";
import type { ChatPullRequestsProps } from "./chat-pull-request-shared.tsx";
import { retainedPublication, showWorkRow } from "./chat-pull-requests.ts";

export function hasEnvironmentTextChanges(result?: { additions?: number; deletions?: number }) {
  return (result?.additions ?? 0) > 0 || (result?.deletions ?? 0) > 0;
}

export function detailsEnvironmentWorkInput(chat: ChatDetailsProps) {
  return {
    branch: chat.pullRequestsBranch,
    branchDismissed: chat.pullRequestsBranchDismissed,
    publication: chat.githubPublication,
    pullRequests: chat.pullRequests ?? [],
  };
}

export function detailsEnvironmentWork<
  Work extends Pick<
    ChatPullRequestsProps,
    "branch" | "branchDismissed" | "publication" | "pullRequests"
  >,
>(candidate: Work | undefined): Work | undefined {
  const publication = candidate?.publication;
  const published = publication?.result?.status === "published";
  // A live PR replaces the branch unless a pending, failed or uncertain publication needs attention.
  // The pane's presentation already retired a receipt whose PR closed, merged or was hidden, or
  // whose branch moved, so a published receipt here is live.
  if (
    !candidate ||
    published ||
    (!candidate.branch &&
      !retainedPublication(publication) &&
      candidate.pullRequests.some((pr) => pr.state === "open" || pr.state === "draft"))
  ) {
    return undefined;
  }
  return showWorkRow(candidate) || retainedPublication(publication) ? candidate : undefined;
}

export function detailsEnvironmentLive(chat: ChatDetailsProps, workBranch: string | undefined) {
  return {
    branch: chat.detailsWorkspace?.branch ?? workBranch,
    worktree: Boolean(chat.selectedSession?.worktree),
  };
}

export function detailsEnvironmentChanges(
  result: NonNullable<ChatDetailsProps["environment"]>["uncommitted"],
) {
  return result && !result.unavailableReason && hasEnvironmentTextChanges(result)
    ? result
    : undefined;
}

export function hasDesktopEnvironment(chat: ChatDetailsProps) {
  const work = detailsEnvironmentWork(detailsEnvironmentWorkInput(chat));
  const facts =
    (!chat.sessionFactsReady && chat.cachedDetails?.environment) ||
    detailsEnvironmentLive(chat, work?.branch?.branch);
  return Boolean(
    hasDesktopDetailsMachine(chat) ||
    facts.branch ||
    facts.worktree ||
    work ||
    detailsEnvironmentChanges(chat.environment?.uncommitted),
  );
}
