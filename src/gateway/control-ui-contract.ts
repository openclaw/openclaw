// Stable Control UI contract barrel for Gateway callers. Browser code imports
// narrow browser-safe modules directly so lazy route owners stay out of startup.
export * from "./control-ui-bootstrap-contract.js";
export * from "./control-ui-plugin-frame-contract.js";
export * from "./control-ui-resource-routes.js";
export * from "./control-ui-root-assets.js";
export * from "./control-ui-user-avatar-route.js";

export const CONTROL_UI_SESSION_PULL_REQUESTS_CHANGED_EVENT =
  "controlUi.sessionPullRequests.changed";

export { GATEWAY_EVENT_GITHUB_PREVIEWS_CHANGED } from "./events.js";

export const CONTROL_UI_SESSION_PULL_REQUESTS_MAX_KEYS = 200;

export const SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD = "controlUi.sessionPullRequests.subscribe";

/** Anonymous public-page presentation; remote URLs never cross into the renderer. */
export type ControlUiLinkPreview = {
  title?: string;
  description?: string;
  imageDataUrl?: string;
  faviconDataUrl?: string;
};

/** Bounded session metadata rendered by Control UI session-link hover cards. */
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

// Control UI ships inside the gateway dist, so these payloads move in
// lockstep with the server; shapes here are not independently versioned.
type ControlUiSessionPullRequestChecks = {
  state: "pending" | "passing" | "failing";
  passed: number;
  failed: number;
  skipped: number;
  /** Queued/in-progress runs plus stale conclusions GitHub invalidated. */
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
  /** Absent for non-Actions checks or when Actions details could not be loaded. */
  steps?: ControlUiSessionPullRequestCheckStep[];
};

/** On-demand details bound to one session PR head, never part of background polling. */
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

/** A pull request associated with the session's working branch. */
export type ControlUiSessionPullRequest = {
  number: number;
  /** Login-only to avoid browser avatar requests; absent for deleted accounts. */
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
  /** Latest check-run rollup for the head commit; absent when no checks ran. */
  checks?: ControlUiSessionPullRequestChecks;
  checksUrl?: string;
  /** Head binding for on-demand CI details; not a client-selected repository revision. */
  headSha?: string;
};

/** Local Git facts stay available while GitHub quota is exhausted. */
export type ControlUiSessionBranch = {
  owner: string;
  repo: string;
  branch: string;
  /** Working-tree diff vs the merge base with the remote default branch. */
  additions?: number;
  deletions?: number;
  changedFiles?: number;
  /** Absent while the branch is unpushed or has nothing to compare. */
  createUrl?: string;
};

/** A PR durably published by this task or an accessible descendant. */
export type ControlUiSessionTaskPullRequest = {
  url: string;
  owner: string;
  repo: string;
  number: number;
  branch: string;
  title?: string;
  sourceSessionKey: string;
  sourceAgentId: string;
  /** Verified GitHub metadata; absent on a cold lookup failure. */
  pullRequest?: ControlUiSessionPullRequest;
};

export type ControlUiSessionPullRequests = {
  /** The current bound PR could not be verified; discard previously displayed facts. */
  discardPrevious?: true;
  /** Branch facts were not refreshed; empty fields do not invalidate retained UI facts. */
  branchRead?: false;
  taskPullRequests?: ControlUiSessionTaskPullRequest[];
  /** Total distinct publications, independent of the bounded preview. */
  taskPullRequestCount?: number;
  /** Total distinct task and current-branch PRs; absent when branch membership is unknown. */
  pullRequestCount?: number;
  pullRequests: ControlUiSessionPullRequest[];
  /** GitHub remote identity, independent of whether a PR or branch row exists. */
  repository?: { owner: string; repo: string };
  /** Non-default branch with a creatable PR or local changed files. */
  branch?: ControlUiSessionBranch;
  /** GitHub quota exhausted; entries may be stale until the limit resets. */
  rateLimited: boolean;
  /** A failed PR lookup may still carry independently resolved repository facts. */
  status?: "ready" | "rate-limited" | "unavailable";
};

/** Per-session pushed state; unavailable snapshots preserve prior UI state. */
export type ControlUiSessionPullRequestSnapshot = ControlUiSessionPullRequests & {
  status: NonNullable<ControlUiSessionPullRequests["status"]>;
};

/** Targeted delta event for sessions watched by one Control UI connection. */
export type ControlUiSessionPullRequestsChanged = {
  sessions: Record<string, ControlUiSessionPullRequestSnapshot>;
};
