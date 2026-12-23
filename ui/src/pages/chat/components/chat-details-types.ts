import type { SessionsDiffResult } from "../../../../../packages/gateway-protocol/src/index.js";
import type {
  ControlUiSessionBranch,
  ControlUiSessionPullRequest,
  ControlUiSessionPullRequestSnapshot,
} from "../../../../../src/gateway/control-ui-contract.js";
import type { ApplicationGateway } from "../../../app/gateway.ts";
import type { GitHubPublicationTaskView } from "../../../lib/reactive/github-publication.ts";
import type { SessionDisplayPullRequest } from "../../../lib/session-pull-request-presentation.ts";
import type { GitHubPublicationView } from "../../../lib/sessions/github-publication-owner.ts";
import type { DetailsSnapshotPatch } from "../chat-details-snapshot.ts";
import type { ChatDetailsSnapshot } from "../session-details-snapshot-schema.ts";
import type { ChatSessionProgressProps } from "./chat-composer-types.ts";
import type { ChatOutputsDesktopProps } from "./chat-outputs-data.ts";
import type { ChatPanePlacementProps } from "./chat-pane-placement.tsx";
import type { ChatPullRequestsProps } from "./chat-pull-request-shared.tsx";
import type { ChatSessionSharingState } from "./chat-session-sharing-shared.tsx";
import type { ChatThreadProps } from "./chat-thread-interactions.ts";

export type ChatProcessShowRequest = { instanceId: string | null; fromDetails: boolean };

type ChatDetailsWorkspace = { root: string | null; label: string | null; branch?: string };

export type ChatDetailsDesktopSectionId =
  | "people"
  | "environment"
  | "context"
  | "pull-requests"
  | "automations"
  | "subagents"
  | "processes"
  | "outputs";

export type ChatDetailsEnvironmentProps = {
  details: ChatDetailsProps;
  presented: boolean;
  expanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
  onOpenProject?: () => void;
  onOpenMachine?: () => void;
  uncommitted?: SessionsDiffResult;
  onRequestUncommitted?: () => void | (() => void);
  onOpenUncommitted?: (source: HTMLButtonElement) => void;
};

export type ChatDetailsEnvironmentDesktopProps = ChatDetailsEnvironmentProps & {
  observing?: boolean;
  work?: ChatPullRequestsProps;
  placement?: ChatPanePlacementProps;
};

type ChatDetailsDesktopDisclosures = {
  expanded: Partial<Record<ChatDetailsDesktopSectionId, boolean>>;
  onExpandedChange: (section: ChatDetailsDesktopSectionId, expanded: boolean) => void;
};

type ChatDetailsDesktopPresentation = {
  peopleLabel: string;
  outputsLabel: string;
  subagentsWorkingLabel: string;
};

type ChatDetailsEnvironmentData = Pick<
  ChatDetailsEnvironmentDesktopProps,
  | "onOpenProject"
  | "onOpenMachine"
  | "uncommitted"
  | "onRequestUncommitted"
  | "onOpenUncommitted"
  | "placement"
>;

export type ChatDetailsOutputs = ChatOutputsDesktopProps;

export type ChatDetailsProps = ChatSessionProgressProps &
  Pick<
    ChatThreadProps,
    | "selectedSession"
    | "userId"
    | "subagentSessions"
    | "subagentParentKey"
    | "subagentSessionsHydrated"
    | "subagentSessionsUnavailable"
    | "onOpenSubagent"
    | "onOpenSubagents"
    | "personActivity"
    | "onScrollPortRef"
  > & {
    sharing?: ChatSessionSharingState;
    revokeToolGrantDisabledReason?: string;
    onRevokeToolGrant?: (identityId: string, tool: string) => void;
    onClearToolGrants?: (identityId: string, tools: readonly string[]) => Promise<boolean>;
    cachedDetails?: ChatDetailsSnapshot;
    sessionFactsReady?: boolean;
    onDetailsSnapshot?: (patch: DetailsSnapshotPatch) => void;
    desktopPresentation?: ChatDetailsDesktopPresentation;
    desktopDisclosures?: ChatDetailsDesktopDisclosures;
    environment?: ChatDetailsEnvironmentData;
    outputs?: ChatDetailsOutputs;
    retainOutputs?: () => (() => void) | undefined;
    progressCardError?: "access-denied" | "unavailable";
    progressCardRefreshReserved?: boolean;
    showTaskProgress?: boolean;
    onShowTaskProgressChange?: (shown: boolean) => void;
    onSessionSelect?: (sessionKey: string) => void;
    detailsWorkspace?: ChatDetailsWorkspace;
    onHideTaskProgress?: () => void;
    onCollapseTaskProgressChange?: (collapsed: boolean) => void;
    onOpenTaskProgressSettings?: () => void;
    pullRequests?: ControlUiSessionPullRequest[];
    displayPullRequests?: SessionDisplayPullRequest[];
    pullRequestsGateway?: ApplicationGateway;
    pullRequestsSessionId?: string;
    pullRequestsBranch?: ControlUiSessionBranch;
    pullRequestsBranchDismissed?: boolean;
    pullRequestsStatus?: ControlUiSessionPullRequestSnapshot["status"];
    onOpenSessionDiff?: () => void;
    onOpenWorkspace?: () => void;
    onOpenProcesses?: (instanceId?: string) => void;
    onCompact?: () => void | Promise<unknown>;
    onDismissPullRequest?: ChatPullRequestsProps["onDismiss"];
    onDismissPullRequestsBranch?: (branch: ControlUiSessionBranch) => void;
    githubPublication?: GitHubPublicationView;
    githubPublicationTasks?: GitHubPublicationTaskView[];
  };
