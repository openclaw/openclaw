import {
  SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD,
  type ControlUiSessionPullRequestsChanged,
} from "../../../src/gateway/control-ui-contract.js";
import {
  defaultControlUiFeatureMethods,
  type ControlUiMockGatewayScenario,
} from "../test-helpers/control-ui-e2e.ts";
import { TEST_LINK_READER } from "../test-helpers/link-reader.ts";
import { chatSessionListResponse } from "./chat-flow.test-support.ts";

export const activityPolishKeys = {
  current: "agent:main:polish-current",
  updating: "agent:main:polish-updating",
  unavailable: "agent:main:polish-unavailable",
  initial: "agent:main:polish-initial",
};
export const activityPolishPullRequest = {
  owner: "example",
  repo: "notification-service",
  number: 42,
  branch: "fix/reconnect-notifications",
  title: "Prevent duplicate notifications after reconnecting",
  url: "https://github.com/example/notification-service/pull/42",
  state: "merged" as const,
  additions: 84,
  deletions: 21,
};

export function activityPolishFixture(now = Date.now()) {
  const sessions = (
    [
      ["current", "Repair duplicate notifications", 40, "Fixed duplicate notifications."],
      ["updating", "Improve keyboard navigation", 8, "Testing focus behavior."],
      ["unavailable", "Investigate slow image previews", 26, "Cache repair ready for review."],
      ["initial", "Review release checklist", 45, ""],
    ] as const
  ).map(([name, label, minutes, text], index) => ({
    key: activityPolishKeys[name],
    label,
    lastActivityAt: now - minutes * 60_000,
    lastInteractionAt: name === "current" ? now - 60_000 : undefined,
    kind: "direct" as const,
    agentId: "main",
    sessionId: `activity-polish-${index}`,
    updatedAt: now - (index + 1) * 3_600_000,
    createdActor: { type: "human", id: "alex-example", label: "Alex Morgan" },
    activitySummary: {
      state: name === "current" ? "current" : name === "initial" ? "unavailable" : "stale",
      canEnsure: false,
      text,
      updatedAt: now - 3_600_000,
    },
  }));
  const list = { ...chatSessionListResponse(sessions), ts: now };
  const scenario: ControlUiMockGatewayScenario = {
    assistantName: "Roboclaw",
    sessionKey: activityPolishKeys.current,
    featureMethods: [
      ...defaultControlUiFeatureMethods,
      SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD,
      TEST_LINK_READER.linkReader.previewMethod!,
      TEST_LINK_READER.linkReader.detailMethod,
    ],
    controlUiLinkReaders: [TEST_LINK_READER],
    heldMethods: ["sessions.list", TEST_LINK_READER.linkReader.previewMethod!],
    methodResponses: {
      "sessions.list": list,
      [SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD]: { subscribed: true },
    },
  };
  const pullRequests: ControlUiSessionPullRequestsChanged = {
    sessions: {
      [activityPolishKeys.current]: {
        pullRequests: [activityPolishPullRequest],
        rateLimited: false,
        status: "ready",
      },
    },
  };
  return { list, scenario, pullRequests };
}
