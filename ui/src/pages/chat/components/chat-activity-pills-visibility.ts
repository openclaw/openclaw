import type { GitHubPublicationView } from "../../../lib/sessions/github-publication-owner.ts";
import { isDetailsSubagentWorking } from "../chat-details-snapshot.ts";
import type { ChatActivityPillsProps } from "./chat-activity-pills-types.ts";
import { publicationPullRequest } from "./chat-pull-requests.ts";

export function publicationOutsidePills(
  pills: ChatActivityPillsProps | undefined,
  publication: GitHubPublicationView | undefined,
): GitHubPublicationView | undefined {
  return pills?.publication ||
    (pills?.pullRequests && publicationPullRequest(publication, pills.pullRequests.items))
    ? undefined
    : publication;
}

export function visibleChatActivityPills(
  props: ChatActivityPillsProps | undefined,
): ChatActivityPillsProps | undefined {
  return props?.goal ||
    (!props?.approvalPending &&
      (props?.subagents?.activities.some(isDetailsSubagentWorking) ||
        props?.progress ||
        props?.pullRequests?.items.length ||
        props?.publication))
    ? props
    : undefined;
}
