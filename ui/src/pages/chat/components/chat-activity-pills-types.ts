import type { ProgressCard } from "@openclaw/gateway-protocol";
import type {
  ControlUiSessionPullRequest,
  ControlUiSessionPullRequestSnapshot,
} from "../../../../../src/gateway/control-ui-contract.js";
import type { GatewaySessionRow, SessionGoal } from "../../../api/types.ts";
import type { ChatGoalPending } from "../../../lib/chat/chat-types.ts";
import type { SessionProgressCardRefreshState } from "../../../lib/session-progress-cards.ts";
import type { GitHubPublicationView } from "../../../lib/sessions/github-publication-owner.ts";
import type { SubagentRoster } from "../chat-spawned-subagent.ts";
import type { ChatSubagentActivity } from "../chat-subagent-wait.ts";
import type { ComposerActivityLayout } from "./chat-transcript-layout-owner.ts";

type OpenActivity = (source: HTMLButtonElement) => void;

export type ChatActivityPillsProps = {
  navigate?: boolean;
  onLayout?: (layout: ComposerActivityLayout, detached?: boolean) => void;
  presented: boolean;
  approvalPending: boolean;
  subagents?: { activities: readonly ChatSubagentActivity[]; onOpen: OpenActivity };
  goal?: {
    value: SessionGoal;
    goalRunState?: GatewaySessionRow["goalRunState"];
    goalContext?: Partial<import("../chat-view.tsx").ChatProps>;
    pending?: ChatGoalPending;
    onOpen: OpenActivity;
  };
  progress?: {
    card: ProgressCard;
    pane: SubagentRoster & { selectedSession?: GatewaySessionRow; connected?: boolean };
    hasActiveRun: boolean;
    refresh?: SessionProgressCardRefreshState;
    onOpen: OpenActivity;
  };
  pullRequests?: {
    items: readonly ControlUiSessionPullRequest[];
    status: ControlUiSessionPullRequestSnapshot["status"];
    onOpen: (pullRequest: ControlUiSessionPullRequest, source: HTMLButtonElement) => void;
  };
  publication?: { view: GitHubPublicationView; onOpen: OpenActivity };
};
