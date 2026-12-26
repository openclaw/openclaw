import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import type { BrowserContextOptions, Locator } from "playwright";
import { expect, it } from "vitest";
import {
  CONTROL_UI_SESSION_PULL_REQUESTS_CHANGED_EVENT,
  type ControlUiSessionPullRequest,
  SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD,
} from "../../../src/gateway/control-ui-contract.js";
import { waitForLayoutSettled } from "../pages/chat/chat-layout.browser.test-support.ts";
import { finishElementAnimations } from "../test-helpers/animations.ts";
import {
  controlUiBundledSettingsStorageKey,
  controlUiSessionUrl,
  installMockGateway,
  navigateToControlUiSession,
  type ControlUiMockGatewayScenario,
  type MockGatewayControls,
} from "../test-helpers/control-ui-e2e.ts";
import { createControlUiSessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import {
  closeChatDetails,
  openChatDetails,
  openChatPublication,
  openDetailsPullRequests,
} from "./chat-details.test-support.ts";
import { selectPublicationAccount } from "./chat-github-publication-accounts.test-support.ts";
import {
  reviewHome,
  focusSessionForPullRequests,
  publicationOptions,
  sharedPublisher,
  waitForWatchedSessionKey,
} from "./chat-github-publication.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "session pull request chips",
  trackBrowserContexts: true,
  unavailableMessage: (executablePath) => `Playwright Chromium is unavailable at ${executablePath}`,
});
function newBrowserContext(options: BrowserContextOptions = {}) {
  return suite.newBrowserContext({
    colorScheme: "light",
    locale: "en-US",
    serviceWorkers: "block",
    viewport: { height: 800, width: 1180 },
    ...options,
  });
}

const subscriptionResponses = { [SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD]: { subscribed: true } };
const subscriptionMethods = [
  "chat.metadata",
  "chat.startup",
  SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD,
];
const terminalFailure = {
  requestId: "publication-failed",
  publisher: sharedPublisher,
  status: "failed",
  code: "push_rejected",
  message: "GitHub publication failed.",
  nextAction: "Check repository write access and retry.",
};

function pullRequest(
  number: number,
  fields: Partial<ControlUiSessionPullRequest> = {},
): ControlUiSessionPullRequest {
  return {
    number,
    owner: "openclaw",
    repo: "openclaw",
    branch: "fix/example",
    title: `Example ${number}`,
    url: `https://github.com/openclaw/openclaw/pull/${number}`,
    state: "merged",
    ...fields,
  };
}

function publicationState(
  branch: string,
  details: { additions?: number; deletions?: number; createUrl?: string } = {},
) {
  return {
    pullRequests: [],
    branch: { owner: "openclaw", repo: "openclaw", branch, additions: 2, deletions: 1, ...details },
    rateLimited: false,
    status: "ok",
  };
}

async function openPublicationChat(
  methodResponses: Record<string, unknown> = {},
  scenario: ControlUiMockGatewayScenario = {},
  options: BrowserContextOptions = {},
) {
  const context = await newBrowserContext(options);
  const page = await context.newPage();
  const gateway = await installMockGateway(page, {
    ...(methodResponses["sessions.list"] ? {} : { sessions: [reviewHome] }),
    featureMethods: [...subscriptionMethods, "sessions.github.publish", "sessions.github.options"],
    ...scenario,
    methodResponses: { ...subscriptionResponses, ...methodResponses },
  });
  await page.goto(
    scenario.sessionKey
      ? controlUiSessionUrl(suite.server.baseUrl, scenario.sessionKey)
      : `${suite.server.baseUrl}chat`,
  );
  await openChatDetails(page);
  const watchedKey = await waitForWatchedSessionKey(gateway, scenario.sessionKey);
  return { page, gateway, watchedKey };
}

function emitPullRequests(gateway: MockGatewayControls, key: string, snapshot: unknown) {
  return gateway.emitGatewayEvent(CONTROL_UI_SESSION_PULL_REQUESTS_CHANGED_EVENT, {
    sessions: { [key]: snapshot },
  });
}

const pollText = (item: Locator) => expect.poll(() => item.textContent());
const pollCount = (item: Locator) => expect.poll(() => item.count());
const pollAttr = (item: Locator, name: string) => expect.poll(() => item.getAttribute(name));

function publicationRequestKey(params: unknown): string {
  const key = asNullableRecord(params)?.idempotencyKey;
  if (typeof key !== "string") {
    throw new Error("Expected publication request to carry an idempotency key");
  }
  return key;
}

suite.define(() => {
  it("shows mobile publication only for an eligible branch or retained attempt", async () => {
    const { page, gateway, watchedKey } = await openPublicationChat(
      { "sessions.github.publish": terminalFailure },
      {},
      { viewport: { width: 393, height: 852 } },
    );
    await gateway.waitForRequest("sessions.github.options");
    const pill = page.locator('.activity-pill[data-family="publication"]');
    const empty = { pullRequests: [], rateLimited: false, status: "ready" };
    await emitPullRequests(gateway, watchedKey, empty);
    await pollCount(pill).toBe(0);

    await emitPullRequests(
      gateway,
      watchedKey,
      publicationState("openclaw/ready", {
        additions: 0,
        deletions: 0,
      }),
    );
    await pollCount(pill).toBe(1);
    await emitPullRequests(gateway, watchedKey, empty);
    await pollCount(pill).toBe(0);

    await emitPullRequests(gateway, watchedKey, publicationState("openclaw/ready"));
    await closeChatDetails(page);
    await pill.click();
    await page.getByRole("button", { name: "Publish PR", exact: true }).click();
    await pollCount(page.locator('.chat-pr__publication-outcome[data-state="failed"]')).toBe(1);
    await closeChatDetails(page);
    await emitPullRequests(gateway, watchedKey, empty);
    await pollText(pill).toContain("Couldn’t publish");
  });

  it("keeps one mobile pill across a PR's publication lifecycle", async () => {
    const published = {
      requestId: "publication-lifecycle",
      publisher: sharedPublisher,
      status: "published",
      url: "https://github.com/openclaw/openclaw/pull/4321",
      repository: "openclaw/openclaw",
      branch: "openclaw/lifecycle",
      headCommit: "a".repeat(40),
    };
    const { page, gateway, watchedKey } = await openPublicationChat(
      { "sessions.github.publish": published },
      {},
      { viewport: { width: 393, height: 852 } },
    );
    await gateway.waitForRequest("sessions.github.options");
    const pills = page.locator(".activity-pill");
    const publication = page.locator('.activity-pill[data-family="publication"]');
    const pullRequestPill = page.locator('.activity-pill[data-family="pull-request"]');

    await emitPullRequests(gateway, watchedKey, publicationState("openclaw/lifecycle"));
    await pollText(publication).toContain("Publish PR");
    await closeChatDetails(page);
    await publication.click();
    await page.getByRole("button", { name: "Publish PR", exact: true }).click();
    await closeChatDetails(page);
    await pollText(publication).toContain("#4321");
    await pollCount(pills).toBe(1);

    const listed = pullRequest(4321, {
      branch: "openclaw/lifecycle",
      state: "open",
      additions: 2,
      deletions: 1,
    });
    await emitPullRequests(gateway, watchedKey, {
      pullRequests: [listed],
      rateLimited: false,
      status: "ready",
    });
    await pollCount(publication).toBe(0);
    await pollCount(pullRequestPill).toBe(1);
    await pollCount(pills).toBe(1);
    await pollAttr(pullRequestPill, "data-tone").toBe("ok");
    const group = await openDetailsPullRequests(page);
    await pollCount(group.locator('[data-details-destination="publication"]')).toBe(0);
    await closeChatDetails(page);

    await emitPullRequests(gateway, watchedKey, {
      pullRequests: [{ ...listed, state: "merged" }],
      rateLimited: false,
      status: "ready",
    });
    await pollAttr(pullRequestPill, "data-tone").toBe("purple");
    await pollCount(pills).toBe(1);

    await emitPullRequests(gateway, watchedKey, {
      pullRequests: [{ ...listed, state: "merged" }, pullRequest(4400, { state: "draft" })],
      rateLimited: false,
      status: "ready",
    });
    await pollCount(pullRequestPill).toBe(2);
    await pollCount(publication).toBe(0);

    await emitPullRequests(gateway, watchedKey, {
      ...publicationState("openclaw/lifecycle"),
      pullRequests: [{ ...listed, state: "merged" }],
    });
    await pollText(publication).toContain("Publish PR");
    await pollCount(pullRequestPill).toBe(1);
    await pollCount(pills).toBe(2);
  });

  it("hides a published PR's single mobile pill without reviving its receipt", async () => {
    const published = {
      requestId: "publication-hide",
      publisher: sharedPublisher,
      status: "published",
      url: "https://github.com/openclaw/openclaw/pull/4500",
      repository: "openclaw/openclaw",
      branch: "openclaw/hide",
      headCommit: "b".repeat(40),
    };
    const { page, gateway, watchedKey } = await openPublicationChat(
      { "sessions.github.publish": published },
      {},
      { viewport: { width: 393, height: 852 } },
    );
    await gateway.waitForRequest("sessions.github.options");
    const pills = page.locator(".activity-pill");
    const publication = page.locator('.activity-pill[data-family="publication"]');
    await emitPullRequests(gateway, watchedKey, publicationState("openclaw/hide"));
    await closeChatDetails(page);
    await publication.click();
    await page.getByRole("button", { name: "Publish PR", exact: true }).click();
    await closeChatDetails(page);
    await pollText(publication).toContain("#4500");

    await emitPullRequests(gateway, watchedKey, {
      pullRequests: [pullRequest(4500, { branch: "openclaw/hide", state: "open" })],
      rateLimited: false,
      status: "ready",
    });
    const pullRequestPill = page.locator('.activity-pill[data-family="pull-request"]');
    await pollCount(pills).toBe(1);
    await pullRequestPill.click();
    const page4500 = page.locator(
      '.chat-mobile-details-page[data-details-page="pull-request"]:visible',
    );
    await page4500.locator(".chat-pr-mobile__hide").click();
    await closeChatDetails(page);
    await pollCount(pills).toBe(0);
  });

  it("discovers a saved PR when People already makes closed Details available", async () => {
    const context = await newBrowserContext();
    const page = await context.newPage();
    const parent = createControlUiSessionRow("agent:main:planning", "Release planning", 3, {
      participants: [
        { identity: { type: "profile", id: "alex" }, label: "Alex" },
        { identity: { type: "profile", id: "sam" }, label: "Sam" },
      ],
      participantCount: 2,
    });
    const gateway = await installMockGateway(page, {
      sessionKey: parent.key,
      sessions: [parent, createControlUiSessionRow("agent:main:notes", "Notes", 1)],
      workspaceGit: false,
      featureMethods: subscriptionMethods,
      methodResponses: subscriptionResponses,
    });
    await page.goto(controlUiSessionUrl(suite.server.baseUrl, parent.key));
    const trigger = page.locator(".chat-details-toggle");
    await trigger.waitFor({ state: "visible" });
    expect(await trigger.getAttribute("aria-expanded")).toBe("false");
    await expect
      .poll(async () =>
        (await gateway.getRequests(SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD)).map(
          (request) => request.params,
        ),
      )
      .toEqual([{ sessionKeys: [], passiveSessionKeys: [parent.key] }]);
    expect(await gateway.getRequests("cron.list")).toHaveLength(0);
    expect(await gateway.getRequests("plugins.list")).toHaveLength(0);
    expect(await gateway.getRequests("tools.effective")).toHaveLength(0);
    const pr = pullRequest(17, { title: "Fix release notes" });
    await emitPullRequests(gateway, parent.key, {
      branchRead: false,
      pullRequests: [],
      taskPullRequestCount: 1,
      taskPullRequests: [{ ...pr, sourceSessionKey: parent.key, sourceAgentId: "main" }],
      rateLimited: false,
      status: "ready",
    });
    const row = page.locator(`.sidebar-recent-session[data-session-key="${parent.key}"]`);
    await row.locator(".session-row-badge--pull-request").waitFor();
    expect(await trigger.getAttribute("aria-expanded")).toBe("false");
    const group = await openDetailsPullRequests(page);
    await group.locator(`a.chat-pr__link[href="${pr.url}"]`).waitFor();
  });

  it.each(["categorized child", "selected session"] as const)(
    "reveals a saved PR from the %s without a checkout or sidebar focus",
    async (source) => {
      const context = await newBrowserContext();
      const page = await context.newPage();
      const parent = createControlUiSessionRow("agent:main:planning", "Release planning", 3);
      const child = createControlUiSessionRow("agent:main:review", "Review the patch", 2, {
        category: "Engineering",
        parentSessionKey: parent.key,
      });
      const delegated = source === "categorized child";
      const gateway = await installMockGateway(page, {
        sessionKey: parent.key,
        sessions: [
          parent,
          ...(delegated ? [child] : []),
          createControlUiSessionRow("agent:main:notes", "Notes", 1),
        ],
        workspaceGit: false,
        featureMethods: subscriptionMethods,
        methodResponses: subscriptionResponses,
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, parent.key));
      const row = page.locator(`.sidebar-recent-session[data-session-key="${parent.key}"]`);
      await row.waitFor();
      if (delegated) {
        await page
          .locator(
            `[data-session-section="category:Engineering"] [data-session-key="${child.key}"]`,
          )
          .waitFor();
      }
      const trigger = page.locator(".chat-details-toggle");
      await trigger.waitFor({ state: "attached" });
      expect(await trigger.isVisible()).toBe(false);
      await expect
        .poll(async () =>
          (await gateway.getRequests(SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD)).map(
            (request) => request.params,
          ),
        )
        .toEqual([{ sessionKeys: [], passiveSessionKeys: [parent.key] }]);
      const pr = pullRequest(17, { title: "Fix release notes" });
      await emitPullRequests(gateway, parent.key, {
        branchRead: false,
        pullRequests: [],
        taskPullRequestCount: 1,
        taskPullRequests: [
          {
            owner: pr.owner,
            repo: pr.repo,
            number: pr.number,
            url: pr.url,
            branch: pr.branch,
            title: pr.title,
            sourceSessionKey: delegated ? child.key : parent.key,
            sourceAgentId: "main",
          },
        ],
        rateLimited: false,
        status: "ready",
      });
      await row.locator(".session-row-badge--pull-request").waitFor();
      await trigger.waitFor({ state: "visible" });
      expect(await trigger.getAttribute("aria-expanded")).toBe("false");
      const group = await openDetailsPullRequests(page);
      await group.locator(`a.chat-pr__link[href="${pr.url}"]`).waitFor();
      await closeChatDetails(page);
      await trigger.waitFor({ state: "visible" });
    },
  );

  it.each(["direct", "delegated"] as const)(
    "reveals Details for a %s workspace PR below docking width without sidebar focus",
    async (source) => {
      const context = await newBrowserContext();
      const page = await context.newPage();
      const sessionKey = "agent:main:checkout";
      const gateway = await installMockGateway(page, {
        sessionKey,
        workspace: "/example/project",
        workspaceGit: true,
        featureMethods: subscriptionMethods,
        methodResponses: subscriptionResponses,
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      const watched = await waitForWatchedSessionKey(gateway);
      expect(watched).toBe(sessionKey);
      const trigger = page.locator(".chat-details-toggle");
      await trigger.waitFor({ state: "attached" });
      expect(await trigger.isVisible()).toBe(false);
      const pr = pullRequest(17, { state: "open" });
      await emitPullRequests(gateway, watched, {
        pullRequests: source === "direct" ? [pr] : [],
        taskPullRequests:
          source === "delegated"
            ? [{ ...pr, sourceSessionKey: "agent:main:child", sourceAgentId: "main" }]
            : [],
        rateLimited: false,
        status: "ready",
      });
      await trigger.waitFor({ state: "visible" });
      expect(await trigger.getAttribute("aria-expanded")).toBe("false");
      await openDetailsPullRequests(page);
      await pollCount(page.locator(".chat-pr")).toBe(1);
      await page.locator(`a.chat-pr__link[href="${pr.url}"]`).waitFor();
      await closeChatDetails(page);
      await trigger.waitFor({ state: "visible" });
      expect(
        (await gateway.getRequests(SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD)).map(
          (item) => item.params,
        ),
      ).toEqual([{ sessionKeys: [sessionKey] }]);
    },
  );

  it("keeps the replacement PR refresh when a branch changes with People still available", async () => {
    const context = await newBrowserContext();
    const page = await context.newPage();
    await page.clock.install();
    const sessionKey = reviewHome.key;
    const gateway = await installMockGateway(page, {
      sessionKey,
      sessions: [reviewHome],
      workspace: "/example/project",
      workspaceGit: true,
      featureMethods: subscriptionMethods,
      methodResponses: subscriptionResponses,
    });
    await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
    await openChatDetails(page);
    const watched = await waitForWatchedSessionKey(gateway, sessionKey);
    const publish = (number: number) =>
      emitPullRequests(gateway, watched, {
        pullRequests: [pullRequest(number, { state: "open" })],
        rateLimited: false,
        status: "ready",
      });
    await publish(17);
    await openDetailsPullRequests(page);
    await page.locator('a.chat-pr__link[href$="/pull/17"]').waitFor();
    await closeChatDetails(page);
    await gateway.emitGatewayEvent("sessions.changed", {
      sessionKey,
      agentId: "main",
      reason: "branch-switch",
    });
    await page.clock.fastForward(5_001);
    const trigger = page.locator(".chat-details-toggle");
    expect(await trigger.isVisible()).toBe(true);
    expect(await trigger.getAttribute("aria-expanded")).toBe("false");
    await expect
      .poll(async () =>
        (await gateway.getRequests(SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD)).map(
          (item) => item.params,
        ),
      )
      .toEqual([
        { sessionKeys: [sessionKey] },
        { sessionKeys: [sessionKey], refreshSessionKeys: [sessionKey] },
      ]);
    await publish(18);
    await openDetailsPullRequests(page);
    await page.locator('a.chat-pr__link[href$="/pull/18"]').waitFor();
    await pollCount(page.locator(".chat-pr")).toBe(1);
  });

  it.each(["prepared guest", "Git checkout operator"] as const)(
    "loads only the selected conversation's PR pill on mobile for a %s",
    async (viewer) => {
      const context = await newBrowserContext({ viewport: { width: 393, height: 852 } });
      const page = await context.newPage();
      const sessionKey = "agent:main:prepared";
      const prepared = (key: string) =>
        createControlUiSessionRow(key, "Prepared task", 1, {
          createdActor: reviewHome.createdActor,
          worktree: { id: key, branch: "review", repoRoot: "/example/project" },
        });
      const gateway = await installMockGateway(page, {
        sessionKey,
        ...(viewer === "prepared guest"
          ? {
              sessions: [prepared(sessionKey), prepared("agent:main:other")],
              operatorScopes: ["operator.sessions.read", "operator.sessions.write"],
            }
          : {
              workspace: "/example/project",
              workspaceGit: true,
              operatorScopes: ["operator.read"],
            }),
        presenceUsers: [
          {
            self: true,
            id: "reviewer",
            name: "Reviewer",
            identity: { type: "profile", id: "reviewer" },
          },
        ],
        featureMethods: subscriptionMethods,
        methodResponses: subscriptionResponses,
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      const watched = await waitForWatchedSessionKey(gateway, sessionKey);
      await emitPullRequests(gateway, watched, {
        pullRequests: [pullRequest(17, { state: "open" })],
        rateLimited: false,
        status: "ready",
      });
      const pill = page.locator('.activity-pill[data-family="pull-request"]');
      await pollText(pill).toContain("#17");
      expect(
        (await gateway.getRequests(SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD)).map(
          (item) => item.params,
        ),
      ).toEqual([{ sessionKeys: [sessionKey] }]);
      await emitPullRequests(gateway, watched, {
        pullRequests: [],
        rateLimited: false,
        status: "unavailable",
        discardPrevious: true,
      });
      await pollCount(pill).toBe(0);
      await page.getByRole("textbox", { name: "Chat composer", exact: true }).waitFor();
    },
  );

  it("discovers the selected session checkout on mobile when the agent workspace is not Git", async () => {
    const context = await newBrowserContext({ viewport: { width: 393, height: 852 } });
    const page = await context.newPage();
    const sessionKey = "agent:main:session-checkout";
    const session = (key: string) =>
      createControlUiSessionRow(key, "Checkout task", 1, {
        createdActor: reviewHome.createdActor,
        spawnedCwd: "/example/project",
      });
    const gateway = await installMockGateway(page, {
      sessionKey,
      sessions: [session(sessionKey), session("agent:main:other-checkout")],
      workspace: "/example/not-git",
      workspaceGit: false,
      operatorScopes: ["operator.read"],
      featureMethods: subscriptionMethods,
      methodResponses: subscriptionResponses,
    });
    await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
    const watched = await waitForWatchedSessionKey(gateway, sessionKey);
    await emitPullRequests(gateway, watched, {
      pullRequests: [pullRequest(17, { state: "open" })],
      rateLimited: false,
      status: "ready",
    });
    await pollText(page.locator('.activity-pill[data-family="pull-request"]')).toContain("#17");
    expect(
      (await gateway.getRequests(SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD)).map(
        (item) => item.params,
      ),
    ).toEqual([{ sessionKeys: [sessionKey] }]);
  });

  it.each([
    { source: "saved checkout", folder: { spawnedCwd: "/example/project" }, watch: true },
    { source: "saved workspace", folder: { spawnedWorkspaceDir: "/example/project" }, watch: true },
    { source: "node only", folder: {}, watch: false },
    {
      source: "device folder",
      folder: {
        spawnedCwd: "/example/project",
        deviceFolder: { deviceId: "paired-runner", path: "/device/project" },
      },
      watch: false,
    },
  ])(
    "uses the Gateway checkout for mobile PR discovery with an execution node: $source",
    async ({ folder, watch }) => {
      const context = await newBrowserContext({ viewport: { width: 393, height: 852 } });
      const page = await context.newPage();
      const sessionKey = "agent:main:node-checkout";
      const session = (key: string) =>
        createControlUiSessionRow(key, "Checkout task", 1, {
          execNode: "paired-runner",
          execCwd: "/node/project",
          ...folder,
        });
      const gateway = await installMockGateway(page, {
        sessionKey,
        sessions: [session(sessionKey), session("agent:main:other-checkout")],
        historyMessages: [
          { role: "assistant", content: "Checkout context is ready.", timestamp: 1 },
        ],
        workspace: "/example/not-git",
        workspaceGit: false,
        operatorScopes: ["operator.read"],
        featureMethods: subscriptionMethods,
        methodResponses: subscriptionResponses,
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      await page.getByRole("textbox", { name: "Chat composer", exact: true }).waitFor();
      await page.getByText("Checkout context is ready.", { exact: true }).waitFor();
      await waitForLayoutSettled(page, ".chat-mobile-host");
      if (watch) {
        const watched = await waitForWatchedSessionKey(gateway, sessionKey);
        await emitPullRequests(gateway, watched, {
          pullRequests: [pullRequest(17, { state: "open" })],
          rateLimited: false,
          status: "ready",
        });
        await pollText(page.locator('.activity-pill[data-family="pull-request"]')).toContain("#17");
      }
      expect(
        (await gateway.getRequests(SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD)).map(
          (item) => item.params,
        ),
      ).toEqual(watch ? [{ sessionKeys: [sessionKey] }] : []);
    },
  );

  it("shows detected PRs in Details with rate-limit staleness", async () => {
    const context = await newBrowserContext();
    const page = await context.newPage();
    const sessionKey = "agent:main:review";
    const gateway = await installMockGateway(page, {
      sessionKey,
      featureMethods: subscriptionMethods,
      methodResponses: subscriptionResponses,
    });
    await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
    await focusSessionForPullRequests(page, sessionKey);
    const watchedKey = await waitForWatchedSessionKey(gateway);
    expect(watchedKey).toBe(sessionKey);
    await emitPullRequests(gateway, watchedKey, {
      pullRequests: [
        pullRequest(103469, {
          branch: "claude/browser-tabs-tighter-header",
          title: "fix(macos): tighten the link-browser tab header",
          state: "open",
          additions: 4,
          deletions: 3,
          checks: { state: "passing", passed: 65, failed: 0, skipped: 31, running: 0 },
          checksUrl: "https://github.com/openclaw/openclaw/pull/103469/checks",
        }),
        pullRequest(103438, {
          branch: "claude/browser-tabs-web-ui-756a64",
        }),
        pullRequest(103200, {
          branch: "claude/browser-tabs-web-ui-756a64",
        }),
      ],
      rateLimited: true,
      status: "rate-limited",
    });

    const chips = page.locator(".chat-pr");
    await page.keyboard.press("Escape");
    await page.locator(".session-progress-hovercard").waitFor({ state: "hidden" });
    expect(await page.locator(".chat-details-toggle").getAttribute("aria-expanded")).toBe("false");
    expect(await chips.count()).toBe(0);
    await openDetailsPullRequests(page);
    await pollCount(chips).toBe(3);
    expect(
      await page.locator('[data-details-group="pull-requests"]').getAttribute("open"),
    ).not.toBeNull();
    const openChip = chips.first();
    await pollAttr(openChip, "data-state").toBe("open");
    const actions = openChip.locator(".chat-pr__actions-trigger");
    await actions.click();
    const menu = page.locator(".chat-pr-menu").filter({ visible: true });
    await pollCount(menu.locator(".chat-pr__stale")).toBe(1);
    await menu.getByRole("menuitem", { name: "Checks: Passed 65", exact: true }).click();
    await page.locator(".agent-chat__input textarea").click();
    await expect.poll(() => menu.isVisible()).toBe(false);
    await openChatDetails(page);
    expect(await menu.isVisible()).toBe(false);
    await actions.focus();
    await page.keyboard.press("Enter");
    await expect.poll(() => menu.isVisible()).toBe(true);
    await menu.getByRole("menuitem", { name: "Checks: Passed 65", exact: true }).click();
    await page.keyboard.press("Escape");
    await menu.getByRole("menuitem", { name: "Checks: Passed 65", exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await expect.poll(() => menu.isVisible()).toBe(false);

    const mergedChip = chips.nth(1);
    await pollAttr(mergedChip, "data-state").toBe("merged");
    await mergedChip.locator(".chat-pr__actions-trigger").click();
    await pollCount(menu.locator(".chat-pr__stale")).toBe(0);
    await page.keyboard.press("Escape");

    await page.locator(".chat").evaluate(finishElementAnimations);
    expect(await page.locator(".chat-footer .chat-prs").count()).toBe(0);
    expect(await page.locator(".chat-details .chat-pr").count()).toBe(3);
    const detailsBox = await page.locator('.chat-details[role="dialog"]').boundingBox();
    const composerBox = await page.locator(".agent-chat__input").boundingBox();
    expect(detailsBox).not.toBeNull();
    expect(composerBox).not.toBeNull();
    expect(detailsBox!.y + detailsBox!.height).toBeLessThanOrEqual(composerBox!.y);

    await mergedChip
      .getByRole("button", {
        name: "Actions for pull request openclaw/openclaw#103438",
        exact: true,
      })
      .click();
    await page.getByRole("menuitem", { name: "Hide", exact: true }).click();
    await pollCount(chips).toBe(2);
    await pollAttr(chips.first().locator(".chat-pr__link"), "href").toContain("/103469");
  });

  it("keeps a long repository name clear of the mobile PR row chevron", async () => {
    const { page, gateway, watchedKey } = await openPublicationChat(
      {},
      {},
      { viewport: { width: 390, height: 844 }, hasTouch: true },
    );
    const repo = "W".repeat(100);
    await emitPullRequests(gateway, watchedKey, {
      pullRequests: [
        pullRequest(1, { repo, url: `https://github.com/openclaw/${repo}/pull/1` }),
        pullRequest(2),
        pullRequest(3),
        pullRequest(4),
      ],
      rateLimited: false,
      status: "ready",
    });

    const expectRepositoryToFit = async (surface: Locator) => {
      const row = surface.getByRole("button", { name: /Example 1/ });
      await row.waitFor();
      const { textRight, chevronLeft } = await row
        .getByText(repo, { exact: true })
        .evaluate((label) => {
          const range = document.createRange();
          range.selectNodeContents(label);
          const chevron = label.closest("button")!.querySelector(".chat-pr-mobile__chevron")!;
          return {
            textRight: range.getBoundingClientRect().right,
            chevronLeft: chevron.getBoundingClientRect().left,
          };
        });
      expect(textRight).toBeLessThanOrEqual(chevronLeft);
    };
    const root = await openDetailsPullRequests(page);
    await expectRepositoryToFit(root);
    await root.locator('[data-details-destination="pull-requests"]').tap();
    await expectRepositoryToFit(
      page.locator('.chat-mobile-details-page[data-details-page="pull-requests"]:visible'),
    );
  });

  it.each([
    { width: 1440, theme: "light" },
    { width: 390, theme: "dark" },
  ] as const)(
    "keeps every PR visible and actionable at $width in $theme",
    async ({ width, theme }) => {
      const context = await newBrowserContext();
      const page = await context.newPage();
      await page.setViewportSize({ width, height: 1000 });
      await page.addInitScript(
        ({ key, mode }) => {
          localStorage.setItem(key, JSON.stringify({ themeMode: mode }));
        },
        { key: controlUiBundledSettingsStorageKey(suite.server.baseUrl), mode: theme },
      );
      const gateway = await installMockGateway(page, {
        sessions: [reviewHome],
        featureMethods: subscriptionMethods,
        historyMessages: [{ role: "assistant", content: "The changes are ready to inspect." }],
        methodResponses: subscriptionResponses,
      });
      await page.goto(`${suite.server.baseUrl}chat`);
      await openChatDetails(page);
      const watchedKey = await waitForWatchedSessionKey(gateway);
      await expect
        .poll(() => page.evaluate(() => document.documentElement.dataset.themeMode))
        .toBe(theme);
      const mobile = width < 768;
      const stack = mobile
        ? page.locator(
            '.chat-mobile-details-page[data-details-page="root"]:visible [data-details-group="pull-requests"] .chat-details-mobile-root__group',
          )
        : page.locator(".chat-prs");
      const chips = stack.locator(mobile ? ".chat-pr-mobile__row" : ".chat-pr:has(.chat-pr__link)");
      for (const count of [1, 2, 3]) {
        await emitPullRequests(gateway, watchedKey, {
          pullRequests: Array.from({ length: count }, (_, index) => pullRequest(index + 1)),
          rateLimited: false,
          status: "ready",
        });
        await openDetailsPullRequests(page);
        await pollCount(chips).toBe(count);
        await page.locator(".chat").evaluate(finishElementAnimations);
        const bounds = await stack.evaluate((element, isMobile) => {
          const detailsBounds = element
            .closest(".chat-mobile-host, .chat-details")!
            .getBoundingClientRect();
          const stackBounds = element.getBoundingClientRect();
          const scrollPort = isMobile
            ? element
            : element.closest<HTMLElement>(".chat-details-desktop-body")!;
          const portBounds = scrollPort.getBoundingClientRect();
          return {
            detailsBottom: detailsBounds.bottom,
            detailsLeft: detailsBounds.left,
            detailsRight: detailsBounds.right,
            stackLeft: stackBounds.left,
            stackWidth: stackBounds.width,
            portLeft: portBounds.left + scrollPort.clientLeft,
            portRight: portBounds.left + scrollPort.clientLeft + scrollPort.clientWidth,
            fitsHorizontally: scrollPort.scrollWidth <= scrollPort.clientWidth + 1,
            rows: [...element.children].map((row) => {
              const rect = row.getBoundingClientRect();
              const style = getComputedStyle(row);
              const paddingLeft = Number.parseFloat(style.paddingLeft);
              const paddingRight = Number.parseFloat(style.paddingRight);
              return {
                top: rect.top,
                bottom: rect.bottom,
                left: rect.left,
                right: rect.right,
                width: rect.width,
                contentLeft: rect.left + paddingLeft,
                contentWidth: rect.width - paddingLeft - paddingRight,
              };
            }),
          };
        }, mobile);
        expect(bounds.fitsHorizontally).toBe(true);
        let previousBottom = 0;
        for (const row of bounds.rows) {
          expect(row.top).toBeGreaterThanOrEqual(previousBottom);
          expect(row.bottom).toBeLessThanOrEqual(bounds.detailsBottom);
          expect(row.left).toBeGreaterThanOrEqual(bounds.detailsLeft);
          expect(row.right).toBeLessThanOrEqual(bounds.detailsRight);
          expect(mobile ? row.left : row.contentLeft).toBeCloseTo(bounds.stackLeft, 1);
          expect(mobile ? row.width : row.contentWidth).toBeCloseTo(bounds.stackWidth, 1);
          if (!mobile) {
            expect(row.left).toBeGreaterThanOrEqual(bounds.portLeft);
            expect(row.right).toBeLessThanOrEqual(bounds.portRight);
          }
          previousBottom = row.bottom;
        }
      }
      for (let index = 0; index < 3; index++) {
        const chip = chips.nth(index);
        const expectedUrl = `https://github.com/openclaw/openclaw/pull/${index + 1}`;
        if (mobile) {
          await chip.click();
          const detail = page.locator(
            '.chat-mobile-details-page[data-details-page="pull-request"]:visible',
          );
          const link = detail.getByRole("link", { name: "Open on GitHub", exact: true });
          await pollAttr(link, "href").toBe(expectedUrl);
          await link.click({ trial: true });
          await detail.getByRole("button", { name: "Hide", exact: true }).click({ trial: true });
          await openDetailsPullRequests(page);
        } else {
          await pollAttr(chip.locator(".chat-pr__link"), "href").toBe(expectedUrl);
          await chip.locator(".chat-pr__link").click({ trial: true });
          await chip
            .getByRole("button", {
              name: `Actions for pull request openclaw/openclaw#${index + 1}`,
              exact: true,
            })
            .click();
          const menu = chip.getByRole("menu");
          await menu.getByRole("menuitem", { name: "Hide", exact: true }).click({ trial: true });
          await page.keyboard.press("Escape");
          await menu.waitFor({ state: "hidden" });
        }
      }
      if (mobile) {
        await closeChatDetails(page);
        await page.locator('.activity-pill[data-family="pull-request"]').first().click();
        await page
          .locator('.chat-mobile-details-page[data-details-page="pull-request"]:visible')
          .waitFor();
        expect(
          await page
            .locator(".chat-mobile-host__header")
            .getByRole("button", { name: "Back", exact: true })
            .count(),
        ).toBe(0);
        await openDetailsPullRequests(page);
        await pollCount(chips).toBe(3);
      }
    },
  );

  it.each([
    { label: "desktop", viewport: { width: 1180, height: 800 } },
    { label: "mobile", viewport: { width: 393, height: 852 } },
  ])(
    "offers a compact publication row while rate limited on $label",
    async ({ label, viewport }) => {
      const { page, gateway, watchedKey } = await openPublicationChat(
        {},
        {},
        { viewport: { width: 1180, height: 800 } },
      );
      await emitPullRequests(gateway, watchedKey, {
        pullRequests: [],
        branch: {
          owner: "openclaw",
          repo: "openclaw",
          branch: "claude/cloud-workers-live-events",
          additions: 2819,
          deletions: 205,
          createUrl:
            "https://github.com/openclaw/openclaw/pull/new/claude/cloud-workers-live-events",
        },
        rateLimited: true,
        status: "rate-limited",
      });

      const mobile = label === "mobile";
      if (mobile) {
        const desktop = await openChatPublication(page);
        await pollText(
          desktop.locator(".chat-environment__branch .chat-environment__branch-name"),
        ).toBe("claude/cloud-workers-live-events");
        await page.setViewportSize(viewport);
      }
      const publication = await openChatPublication(page);
      const row = publication.locator(
        mobile ? ".github-publication-mobile" : ".chat-environment__branch",
      );
      await pollCount(row).toBe(1);
      await pollText(
        row.locator(
          mobile ? ".github-publication-mobile__branch" : ".chat-environment__branch-name",
        ),
      ).toBe("claude/cloud-workers-live-events");
      await pollText(row.locator(".chat-pr__additions")).toBe("+2,819");
      await pollText(row.locator(".chat-pr__deletions")).toBe("−205");
      if (mobile) {
        const group = await openDetailsPullRequests(page);
        await expect
          .poll(() => group.locator(".chat-pr-mobile__recovery").textContent())
          .toContain("Couldn’t refresh pull request statuses");
        await openChatPublication(page);
      } else {
        await pollCount(row.locator(".chat-pr__warning")).toBe(1);
      }
      const create = row.getByRole("button", {
        name: mobile ? "Publish PR" : "Create PR",
        exact: true,
      });
      await pollText(create).toContain(mobile ? "Publish PR" : "Create PR");
      await pollAttr(create, "href").toBeNull();
      const dismiss = publication.getByRole("button", {
        name: "Hide claude/cloud-workers-live-events for this session",
        exact: true,
      });
      await page.locator(".chat").evaluate(finishElementAnimations);
      await expect
        .poll(async () => {
          const rowBox = await row.boundingBox();
          const detailsBox = await page
            .locator(mobile ? ".chat-mobile-host" : '.chat-details[role="dialog"]')
            .filter({ visible: true })
            .boundingBox();
          return Boolean(
            rowBox &&
            detailsBox &&
            rowBox.x >= detailsBox.x &&
            rowBox.x + rowBox.width <= detailsBox.x + detailsBox.width &&
            detailsBox.x >= 0 &&
            detailsBox.x + detailsBox.width <= viewport.width &&
            (await row.evaluate((element, isMobile) => {
              const scrollPort = isMobile
                ? element
                : element.closest<HTMLElement>(".chat-details-desktop-body")!;
              return scrollPort.scrollWidth <= scrollPort.clientWidth + 1;
            }, mobile)),
          );
        })
        .toBe(true);
      await create.click({ trial: true });

      await dismiss.click();
      if (mobile) {
        await pollCount(row).toBe(0);
      } else {
        await pollCount(row.locator(".chat-pr__publication-actions")).toBe(0);
        await pollText(row.locator(".chat-environment__branch-name")).toBe(
          "claude/cloud-workers-live-events",
        );
      }
    },
  );

  it("publishes from a cloud-idle workspace and renders the terminal pull request URL", async () => {
    const { page, gateway, watchedKey } = await openPublicationChat({
      "sessions.list": {
        count: 1,
        defaults: { contextTokens: null, model: "gpt-5.5", modelProvider: "openai" },
        path: "",
        sessions: [
          {
            contextTokens: null,
            hasActiveRun: false,
            createdActor: reviewHome.createdActor,
            key: "main",
            kind: "direct",
            placement: { state: "active" },
            status: "done",
            totalTokens: 0,
            updatedAt: 1,
          },
        ],
        ts: 1,
      },
    });
    await emitPullRequests(
      gateway,
      watchedKey,
      publicationState("openclaw/reconciled-publication", {
        additions: 42,
        deletions: 7,
      }),
    );

    await openChatPublication(page);
    await gateway.deferNext("sessions.github.publish");
    const publish = page.getByRole("button", { name: "Create PR" });
    await expect.poll(() => publish.isEnabled()).toBe(true);
    expect(
      await page.getByRole("button", { name: "Publication account", exact: true }).count(),
    ).toBe(0);
    expect(await page.locator(".chat-pr__accounts-panel").count()).toBe(0);
    expect(await page.locator(".chat-environment__branch").textContent()).not.toContain(
      "reclaim the workspace",
    );
    await publish.click();
    const request = await gateway.waitForRequest("sessions.github.publish");
    expect(request.params).toMatchObject({
      sessionKey: "agent:main:main",
      selection: { source: "shared", expected: sharedPublisher },
    });
    await pollText(page.locator("[data-publication-account]")).toContain("Publish as @system-bot");
    await pollCount(page.getByRole("button", { name: "Publication account", exact: true })).toBe(0);
    expect(request.params).not.toHaveProperty("title");
    expect(JSON.stringify(request.params)).not.toContain("token");
    expect(request.params).not.toHaveProperty("repository");
    await openChatPublication(page);
    await page.keyboard.press("Escape");
    await expect.poll(() => page.locator(".chat-pr-branch-menu").isVisible()).toBe(false);
    await openChatPublication(page);
    await expect
      .poll(() => page.getByRole("button", { name: "Publishing…" }).isDisabled())
      .toBe(true);

    await gateway.resolveDeferred("sessions.github.publish", {
      requestId: "publication-1",
      publisher: sharedPublisher,
      status: "published",
      url: "https://github.com/openclaw/openclaw/pull/125200",
      repository: "openclaw/openclaw",
      branch: "openclaw/reconciled-publication",
      headCommit: "a".repeat(40),
    });
    const publishedGroup = await openDetailsPullRequests(page);
    const open = publishedGroup.getByRole("link", { name: "Open PR" });
    await open.waitFor();
    await pollAttr(open, "href").toBe("https://github.com/openclaw/openclaw/pull/125200");
    const environment = page.locator(".chat-environment__branch");
    expect(await environment.locator(".chat-pr__diff, .chat-pr__publication-actions").count()).toBe(
      0,
    );
    expect(await environment.getByRole("link", { name: "Open PR" }).count()).toBe(0);
    expect(await environment.locator(".chat-environment__branch-name").textContent()).toBe(
      "openclaw/reconciled-publication",
    );

    await emitPullRequests(gateway, watchedKey, {
      pullRequests: [
        pullRequest(125200, {
          branch: "openclaw/reconciled-publication",
          state: "open",
        }),
      ],
      branch: {
        owner: "openclaw",
        repo: "openclaw",
        branch: "openclaw/reconciled-publication",
        additions: 3,
        deletions: 0,
        createUrl: "https://github.com/openclaw/openclaw/pull/new/openclaw/reconciled-publication",
      },
      rateLimited: false,
      status: "ok",
    });
    await openDetailsPullRequests(page);
    await pollCount(
      publishedGroup.locator(
        'a.chat-pr__link[href="https://github.com/openclaw/openclaw/pull/125200"]',
      ),
    ).toBe(1);
    expect(await environment.locator(".chat-pr__diff, .chat-pr__publication-actions").count()).toBe(
      0,
    );
    await pollCount(page.getByRole("button", { name: "Create PR" })).toBe(0);
    await pollCount(page.getByRole("link", { name: "Open PR" })).toBe(0);

    await emitPullRequests(gateway, watchedKey, {
      pullRequests: [
        pullRequest(125200, {
          branch: "openclaw/reconciled-publication",
          state: "merged",
        }),
      ],
      branch: {
        owner: "openclaw",
        repo: "openclaw",
        branch: "openclaw/reconciled-publication",
        additions: 3,
        deletions: 0,
        createUrl: "https://github.com/openclaw/openclaw/pull/new/openclaw/reconciled-publication",
      },
      rateLimited: false,
      status: "ok",
    });
    await openChatPublication(page);
    await pollCount(environment.getByRole("button", { name: "Create PR", exact: true })).toBe(1);
    await pollText(environment.locator(".chat-pr__diff")).toContain("+3");
    expect(await gateway.getRequests("sessions.github.publish")).toHaveLength(1);
  });

  it("drops a deferred publication result after switching to another publishing session", async () => {
    const sessionA = "agent:main:publication-a";
    const sessionB = "agent:main:publication-b";
    const { page, gateway } = await openPublicationChat(
      {
        "sessions.list": {
          count: 2,
          defaults: { contextTokens: null, model: "gpt-5.5", modelProvider: "openai" },
          path: "",
          sessions: [
            {
              createdActor: reviewHome.createdActor,
              key: sessionA,
              kind: "direct",
              label: "Publication A",
              updatedAt: 2,
            },
            {
              createdActor: reviewHome.createdActor,
              key: sessionB,
              kind: "direct",
              label: "Publication B",
              updatedAt: 1,
            },
          ],
          ts: 1,
        },
      },
      { sessionKey: sessionA },
    );
    await emitPullRequests(gateway, sessionA, publicationState("openclaw/publication-a"));

    await openChatPublication(page);
    await gateway.deferNext("sessions.github.publish", { sessionKey: sessionA });
    const requestCountA = (await gateway.getRequests("sessions.github.publish")).length;
    await page.getByRole("button", { name: "Create PR" }).click();
    const requestA = await gateway.waitForRequest("sessions.github.publish", {
      after: requestCountA,
    });
    expect(requestA.params).toMatchObject({ sessionKey: sessionA });

    await navigateToControlUiSession(page, sessionB);
    await openChatDetails(page);
    await expect
      .poll(async () => {
        const requests = await gateway.getRequests(SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD);
        return requests.some((request) => {
          const keys = (request.params as { sessionKeys?: unknown } | undefined)?.sessionKeys;
          return Array.isArray(keys) && keys.includes(sessionB);
        });
      })
      .toBe(true);
    await emitPullRequests(gateway, sessionB, publicationState("openclaw/publication-b"));
    await openChatDetails(page);
    await openChatPublication(page);
    await gateway.deferNext("sessions.github.publish", { sessionKey: sessionB });
    const requestCountB = (await gateway.getRequests("sessions.github.publish")).length;
    await page.getByRole("button", { name: "Create PR" }).click();
    const requestB = await gateway.waitForRequest("sessions.github.publish", {
      after: requestCountB,
    });
    expect(requestB.params).toMatchObject({ sessionKey: sessionB });
    await openChatPublication(page);
    const publishingB = page.getByRole("button", { name: "Publishing…" });
    const publishingBState = () =>
      publishingB.evaluateAll((buttons) => ({
        count: buttons.length,
        disabled: buttons.map((button) => button.matches(":disabled")),
      }));
    await expect.poll(publishingBState).toEqual({ count: 1, disabled: [true] });

    await gateway.resolveDeferred("sessions.github.publish", {
      requestId: "publication-a",
      status: "published",
      url: "https://github.com/openclaw/openclaw/pull/125301",
      repository: "openclaw/openclaw",
      branch: "openclaw/publication-a",
      headCommit: "a".repeat(40),
    });
    await openChatPublication(page);
    await expect.poll(publishingBState).toEqual({ count: 1, disabled: [true] });
    expect(
      await page.locator('a[href="https://github.com/openclaw/openclaw/pull/125301"]').count(),
    ).toBe(0);
    expect(await page.locator('.chat-pr__publication-outcome[data-state="failed"]').count()).toBe(
      0,
    );

    await gateway.resolveDeferred("sessions.github.publish", {
      requestId: "publication-b",
      status: "published",
      url: "https://github.com/openclaw/openclaw/pull/125302",
      repository: "openclaw/openclaw",
      branch: "openclaw/publication-b",
      headCommit: "b".repeat(40),
    });
    await pollAttr(page.getByRole("link", { name: "Open PR" }), "href").toBe(
      "https://github.com/openclaw/openclaw/pull/125302",
    );
  });

  it("reuses the publication key after an unknown outcome and rotates it after a typed failure", async () => {
    const branch = "openclaw/retry-publication";
    const task = createControlUiSessionRow("agent:main:dashboard:publication", "Publication", 1, {
      worktree: { id: "fixture", branch, repoRoot: "/workspace" },
    });
    const { page, gateway, watchedKey } = await openPublicationChat(
      { "sessions.github.publish": terminalFailure },
      { sessionKey: task.key, sessions: [task] },
    );
    await emitPullRequests(
      gateway,
      watchedKey,
      publicationState(branch, {
        createUrl: "https://github.com/openclaw/openclaw/pull/new/openclaw/retry-publication",
      }),
    );

    await openChatPublication(page);
    await gateway.deferNext("sessions.github.publish");
    let requestCount = (await gateway.getRequests("sessions.github.publish")).length;
    await page.getByRole("button", { name: "Create PR" }).click();
    const first = await gateway.waitForRequest("sessions.github.publish", {
      after: requestCount,
    });
    await gateway.rejectDeferred("sessions.github.publish", {
      code: "UNAVAILABLE",
      message: "Publication response was lost.",
    });
    await openChatPublication(page);
    await pollCount(page.getByRole("button", { name: "Retry publication" })).toBe(1);

    requestCount = (await gateway.getRequests("sessions.github.publish")).length;
    await page.getByRole("button", { name: "Retry publication" }).click();
    const second = await gateway.waitForRequest("sessions.github.publish", {
      after: requestCount,
    });
    expect(publicationRequestKey(second.params)).toBe(publicationRequestKey(first.params));
    const failure = page.locator('.chat-pr__publication-outcome[data-state="failed"]');
    await pollText(failure).toContain("Couldn’t publish");
    await pollText(failure).toContain("Check repository write access");
    await pollCount(page.getByRole("button", { name: "Choose a new publication" })).toBe(1);
    await pollText(page.locator("[data-publication-account]")).toContain("Publish as @system-bot");
    expect(
      await page
        .locator(
          'a[href="https://github.com/openclaw/openclaw/pull/new/openclaw/retry-publication"]',
        )
        .count(),
    ).toBe(0);

    requestCount = (await gateway.getRequests("sessions.github.publish")).length;
    await gateway.setMethodResponse("sessions.github.options", {
      ...publicationOptions,
      latestShared: { result: terminalFailure, confirmation: null },
    });
    await gateway.setMethodResponse("sessions.diff", {
      sessionKey: watchedKey,
      branch,
      baseRef: "main",
      additions: 1,
      deletions: 0,
      files: [{ path: "notes.md", status: "modified", additions: 1, deletions: 0 }],
    });
    await emitPullRequests(gateway, watchedKey, {
      repository: { owner: "openclaw", repo: "openclaw" },
      pullRequests: [],
      rateLimited: false,
      status: "ready",
    });
    await page.getByRole("button", { name: "Choose a new publication" }).click();
    await selectPublicationAccount(page, "personal");
    await page.getByRole("button", { name: "Create PR" }).click();
    const third = await gateway.waitForRequest("sessions.github.publish", {
      after: requestCount,
    });
    expect(publicationRequestKey(third.params)).not.toBe(publicationRequestKey(second.params));
    expect(third.params).toMatchObject({ selection: { source: "personal" } });
  });
});
