export * from "./control-ui-bootstrap-contract.js";
export * from "./control-ui-plugin-frame-contract.js";
export * from "./control-ui-resource-routes.js";
export * from "./control-ui-root-assets.js";
export * from "./control-ui-user-avatar-route.js";

export const CONTROL_UI_SESSION_PULL_REQUESTS_CHANGED_EVENT =
  "controlUi.sessionPullRequests.changed";

export const CONTROL_UI_SESSION_PULL_REQUESTS_MAX_KEYS = 200;

export const SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD = "controlUi.sessionPullRequests.subscribe";

export type ControlUiLinkPreview = {
  title?: string;
  description?: string;
  imageDataUrl?: string;
  faviconDataUrl?: string;
};

export type ControlUiSessionPreview =
  | {
      status: "ok";
      sessionKey: string;
      title?: string;
      derivedTitle?: string;
      agentId: string;
      kind?: string;
      channel?: string;
      updatedAt?: number;
      lastMessagePreview?: string;
      archived?: boolean;
    }
  | { status: "unavailable" };

type ControlUiSessionPullRequestChecks = {
  state: "pending" | "passing" | "failing";
  passed: number;
  failed: number;
  skipped: number;
  running: number;
};

export type ControlUiSessionPullRequestCheckStep = {
  number: number;
  name: string;
  status: string;
  conclusion?: string;
  startedAt?: string;
  completedAt?: string;
};

export type ControlUiSessionPullRequestCheck = {
  id: number;
  name: string;
  state: "failed" | "running" | "passed" | "skipped";
  status: string;
  conclusion?: string;
  startedAt?: string;
  completedAt?: string;
  detailsUrl?: string;
  source: "actions" | "check";
  steps?: ControlUiSessionPullRequestCheckStep[];
};

export type ControlUiSessionPullRequestCheckDetails = {
  owner: string;
  repo: string;
  number: number;
  headSha: string;
  checks: ControlUiSessionPullRequestCheck[];
  status: "ready" | "stale" | "unavailable";
  rateLimited: boolean;
  error?: string;
  retryAfterMs?: number;
};

export type ControlUiSessionPullRequest = {
  number: number;
  author?: { login: string };
  owner: string;
  repo: string;
  branch: string;
  title: string;
  url: string;
  state: "open" | "draft" | "merged" | "closed";
  additions?: number;
  deletions?: number;
  changedFiles?: number;
  checks?: ControlUiSessionPullRequestChecks;
  checksUrl?: string;
  headSha?: string;
};

export type ControlUiSessionBranch = {
  owner: string;
  repo: string;
  branch: string;
  additions?: number;
  deletions?: number;
  changedFiles?: number;
  createUrl?: string;
};

export type ControlUiSessionTaskPullRequest = {
  url: string;
  owner: string;
  repo: string;
  number: number;
  branch: string;
  title?: string;
  sourceSessionKey: string;
  sourceAgentId: string;
  pullRequest?: ControlUiSessionPullRequest;
};

export type ControlUiSessionPullRequests = {
  discardPrevious?: true;
  branchRead?: false;
  taskPullRequests?: ControlUiSessionTaskPullRequest[];
  taskPullRequestCount?: number;
  pullRequestCount?: number;
  pullRequests: ControlUiSessionPullRequest[];
  repository?: { owner: string; repo: string };
  branch?: ControlUiSessionBranch;
  rateLimited: boolean;
  status?: "ready" | "rate-limited" | "unavailable";
};

export type ControlUiSessionPullRequestSnapshot = ControlUiSessionPullRequests & {
  status: NonNullable<ControlUiSessionPullRequests["status"]>;
};

export type ControlUiSessionPullRequestsChanged = {
  sessions: Record<string, ControlUiSessionPullRequestSnapshot>;
};
