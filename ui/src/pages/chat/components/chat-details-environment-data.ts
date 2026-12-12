import { publicationPending } from "../../../lib/sessions/session-github-publication.ts";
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
  const published = publication?.result?.status === "published" ? publication.result : undefined;
  // A live PR replaces the branch unless an unresolved publication still needs attention.
  // A new branch, or a closed or merged PR, offers the next publication.
  if (
    !candidate ||
    (published &&
      (!candidate.branch || candidate.branch.branch === published.branch) &&
      !candidate.pullRequests.some(
        (pr) => pr.url === published.url && pr.state !== "open" && pr.state !== "draft",
      )) ||
    (!candidate.branch &&
      !publicationPending(publication?.result) &&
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
