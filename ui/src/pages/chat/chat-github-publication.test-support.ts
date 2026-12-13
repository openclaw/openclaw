import type { SessionGitHubOptionsResult } from "../../../../packages/gateway-protocol/src/schema/session-github-publication.js";

export const shared = { source: "system-configured" as const, accountId: 1, login: "system-bot" };
export const account = { accountId: 2, login: "alice-tools" };
export const generation = "bdca439a-e787-4f9f-b5f3-a878c662cc76";
export const requestId = "bdca439a-e787-4f9f-b5f3-a878c662cc77";
export const options: SessionGitHubOptionsResult = {
  shared,
  personal: {
    state: "connected",
    generation,
    account,
    accessExpiresAtMs: null,
    refreshState: "available",
    pending: null,
  },
  pendingPersonal: null,
  latestShared: null,
};
export const confirmation = {
  account,
  generation,
  requestDigest: "a".repeat(64),
  pushRepository: "alice/demo",
  repository: "team/demo",
  branch: "feature/one",
  baseBranch: "main",
  sourceHeadCommit: "1".repeat(40),
  workspaceTree: "3".repeat(40),
};
