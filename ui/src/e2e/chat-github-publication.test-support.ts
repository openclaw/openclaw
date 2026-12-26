import type { Page } from "playwright";
import { expect } from "vitest";
import {
  CONTROL_UI_SESSION_PULL_REQUESTS_CHANGED_EVENT,
  SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD,
} from "../../../src/gateway/control-ui-contract.js";
import type { installMockGateway } from "../test-helpers/control-ui-e2e.ts";

export const reviewHome = {
  key: "agent:main:main",
  kind: "direct",
  label: "Main",
  updatedAt: 1,
  createdActor: { type: "human", id: "reviewer", label: "Reviewer" },
};

export const sharedPublisher = { source: "system-configured", accountId: 1, login: "system-bot" };
export const personalAccount = { accountId: 2, login: "alice-tools" };
export const personalGeneration = "8c698e8a-bdc7-4927-a0f2-73a842c2d7b1";
export const publicationOptions = {
  shared: sharedPublisher,
  personal: {
    state: "connected",
    generation: personalGeneration,
    account: personalAccount,
    accessExpiresAtMs: null,
    refreshState: "available",
    pending: null,
  },
  pendingPersonal: null,
  latestShared: null,
};
export const publicationMethods = [
  "chat.metadata",
  "chat.startup",
  SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD,
  "sessions.github.publish",
  "sessions.github.options",
  "sessions.github.status",
  "sessions.github.confirm",
];

export async function showPublicationBranch(
  gateway: Awaited<ReturnType<typeof installMockGateway>>,
  branch = "openclaw/personal-publication",
  expectedSessionKey?: string,
) {
  const key = await waitForWatchedSessionKey(gateway, expectedSessionKey);
  await gateway.emitGatewayEvent(CONTROL_UI_SESSION_PULL_REQUESTS_CHANGED_EVENT, {
    sessions: {
      [key]: {
        pullRequests: [],
        branch: { owner: "openclaw", repo: "openclaw", branch, additions: 7, deletions: 2 },
        rateLimited: false,
        status: "ready",
      },
    },
  });
}

export async function focusSessionForPullRequests(page: Page, sessionKey: string) {
  await page
    .locator(
      `.sidebar-recent-session[data-session-key="${sessionKey}"] .sidebar-recent-session__link`,
    )
    .focus();
  await page.locator(".session-progress-hovercard").waitFor();
}

export async function waitForWatchedSessionKey(
  gateway: Awaited<ReturnType<typeof installMockGateway>>,
  expectedSessionKey?: string,
): Promise<string> {
  let watchedKey = "";
  await expect
    .poll(async () => {
      watchedKey = "";
      const requests = await gateway.getRequests(SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD);
      const params = requests.at(-1)?.params;
      if (!params || typeof params !== "object" || !("sessionKeys" in params)) {
        return watchedKey;
      }
      const keys = params.sessionKeys;
      if (Array.isArray(keys)) {
        const key = expectedSessionKey ?? keys[0];
        watchedKey = typeof key === "string" && keys.includes(key) ? key : "";
      }
      return watchedKey;
    })
    .not.toBe("");
  return watchedKey;
}
