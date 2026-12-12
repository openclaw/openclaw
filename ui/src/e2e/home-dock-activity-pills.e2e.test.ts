import path from "node:path";
import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import {
  CONTROL_UI_SESSION_PULL_REQUESTS_CHANGED_EVENT,
  type ControlUiSessionPullRequest,
  SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD,
} from "../../../src/gateway/control-ui-contract.js";
import {
  controlUiSessionPath,
  controlUiSessionUrl,
  installMockGateway,
  type MockGatewayControls,
} from "../test-helpers/control-ui-e2e.ts";
import { createControlUiSessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { captureUiProofEnabled, chatMessage } from "./chat-flow.test-support.ts";
import { waitForWatchedSessionKey } from "./chat-github-publication.test-support.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";
import { openProgressHomeDock } from "./session-progress-home.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Home dock activity pills" });
const homeKey = "agent:main:main";
const pageKey = "agent:main:release-notes";
const now = Date.UTC(2026, 11, 12, 18, 0, 0);
const progressCard = {
  card: {
    sessionKey: homeKey,
    revision: 1,
    updatedAt: now,
    markdown: "Shipping the release fix.",
    steps: [
      { step: "Inspect the release branch", status: "completed" },
      { step: "Verify the fix", status: "in_progress" },
      { step: "Report the result", status: "pending" },
    ],
  },
};

function subagent(key: string, label: string, updatedAt: number) {
  return createControlUiSessionRow(key, label, updatedAt, {
    parentSessionKey: homeKey,
    spawnedBy: homeKey,
    classification: "subagent",
    status: "running",
    hasActiveRun: true,
    startedAt: updatedAt,
  });
}

function pullRequest(
  number: number,
  fields: Partial<ControlUiSessionPullRequest>,
): ControlUiSessionPullRequest {
  return {
    number,
    owner: "openclaw",
    repo: "openclaw",
    branch: `fix/example-${number}`,
    title: `Example change ${number}`,
    url: `https://github.com/openclaw/openclaw/pull/${number}`,
    state: "open",
    ...fields,
  };
}

function progressGeometry(pill: Locator) {
  return pill.evaluate((element) => {
    const box = (selector: string) => element.querySelector(selector)!.getBoundingClientRect();
    const bounds = element.getBoundingClientRect();
    const label = box(".activity-pill__label");
    const count = box(".activity-pill__count");
    return {
      width: bounds.width,
      labelToCount: count.left - label.right,
      countInset: bounds.right - count.right,
      labelOverflow: element.querySelector(".activity-pill__label")!.hasAttribute("data-overflow"),
    };
  });
}

async function capture(page: Page, dock: Locator, name: string) {
  if (!captureUiProofEnabled) {
    return;
  }
  await page.screenshot({
    path: path.join(suite.artifactDir, `${name}-page.png`),
    animations: "disabled",
  });
  await dock.screenshot({
    path: path.join(suite.artifactDir, `${name}.png`),
    animations: "disabled",
  });
}

function emitPullRequests(
  gateway: MockGatewayControls,
  key: string,
  pullRequests: ControlUiSessionPullRequest[],
) {
  return gateway.emitGatewayEvent(CONTROL_UI_SESSION_PULL_REQUESTS_CHANGED_EVENT, {
    sessions: { [key]: { pullRequests, rateLimited: false, status: "ready" } },
  });
}

suite.define(() => {
  it("shows the Home conversation's activity above the dock composer and opens each destination", async () => {
    await suite.withPage(
      { ...createControlUiE2eContextOptions(), colorScheme: "dark", deviceScaleFactor: 2 },
      async ({ page }) => {
        const errors: string[] = [];
        page.on("pageerror", (error) => errors.push(error.message));
        const gateway = await installMockGateway(page, {
          sessionKey: pageKey,
          sessions: [
            createControlUiSessionRow(homeKey, "Main session", now, {
              status: "running",
              hasActiveRun: true,
              childSessions: ["agent:main:subagent:docs", "agent:main:subagent:tests"],
            }),
            createControlUiSessionRow(pageKey, "Release notes", now - 1000),
            subagent("agent:main:subagent:docs", "Docs review", now - 200),
            subagent("agent:main:subagent:tests", "Test pass", now - 100),
          ],
          historyMessages: [
            chatMessage("user", "Can you check the release branch before we ship?"),
            chatMessage(
              "assistant",
              "I started two reviews and opened the fix. I'll report back when checks finish.",
            ),
          ],
          featureMethods: [
            "chat.history",
            "chat.metadata",
            "chat.startup",
            "progressCard.get",
            SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD,
          ],
          methodResponses: {
            [SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD]: { subscribed: true },
            "progressCard.get": progressCard,
          },
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, pageKey));
        await openProgressHomeDock(page);
        const dock = page.locator(".assistant-panel");
        const pills = dock.locator(".chat-activity-pills");
        const watchedKey = await waitForWatchedSessionKey(gateway, homeKey);
        await emitPullRequests(gateway, watchedKey, [
          pullRequest(4821, {
            state: "open",
            additions: 48,
            deletions: 12,
            checks: { state: "passing", passed: 6, failed: 0, skipped: 0, running: 0 },
          }),
          pullRequest(4790, { state: "merged" }),
        ]);

        const subagents = pills.locator('.activity-pill[data-family="subagents"]');
        const progress = pills.locator('.activity-pill[data-family="progress"]');
        const prs = pills.locator('.activity-pill[data-family="pull-request"]');
        await subagents.waitFor();
        await progress.getByText("1/3", { exact: true }).waitFor();
        await expect.poll(() => prs.count()).toBe(2);
        expect(await subagents.textContent()).toContain("2");
        // The dock pills navigate instead of opening a sheet over the conversation.
        expect(await progress.getAttribute("aria-haspopup")).toBeNull();
        // The strip sits directly above the dock composer input.
        const strip = (await pills.boundingBox())!;
        const input = (await dock.locator(".agent-chat__input").boundingBox())!;
        expect(strip.y + strip.height).toBeLessThanOrEqual(input.y + 1);
        // The dock sizes the task pill to its title instead of the fixed mobile width.
        const short = await progressGeometry(progress);
        expect(short.labelToCount).toBeLessThanOrEqual(12);
        expect(short.width).toBeLessThan(224);
        await capture(page, dock, "after-activity");
        await prs.last().focus();
        await pills.press("End");
        await expect
          .poll(() => pills.evaluate((el) => el.hasAttribute("data-fade-right")))
          .toBe(false);
        await capture(page, dock, "after-activity-end");

        await prs.last().press("Home");
        await expect.poll(() => pills.evaluate((el) => el.scrollLeft)).toBe(0);
        await gateway.setMethodResponse("progressCard.get", {
          card: {
            ...progressCard.card,
            revision: 4,
            steps: [
              { step: "Inspect the release branch", status: "completed" },
              {
                step: "Verify the release fix on every supported desktop and mobile target",
                status: "in_progress",
              },
              { step: "Report the result", status: "pending" },
            ],
          },
        });
        await gateway.emitGatewayEvent("progressCard.changed", {
          sessionKey: homeKey,
          revision: 4,
        });
        await progress.getByText("Verify the release fix", { exact: false }).waitFor();
        await expect.poll(async () => (await progressGeometry(progress)).labelOverflow).toBe(true);
        const long = await progressGeometry(progress);
        expect(long.width).toBeLessThanOrEqual(224.5);
        expect(long.labelToCount).toBeGreaterThanOrEqual(0);
        expect(long.countInset).toBeGreaterThan(0);
        await expect.poll(() => subagents.isVisible()).toBe(true);
        await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
        await capture(page, dock, "after-long-title");

        await page
          .context()
          .route("https://github.com/**", (route) =>
            route.fulfill({ contentType: "text/plain", body: "pull request" }),
          );
        const popup = page.waitForEvent("popup");
        await prs.first().click();
        expect((await popup).url()).toBe("https://github.com/openclaw/openclaw/pull/4821");

        for (const key of ["agent:main:subagent:docs", "agent:main:subagent:tests"]) {
          await gateway.setSessionRow({
            ...(await gateway.getSessionRow(key)),
            status: "done",
            hasActiveRun: false,
          });
        }
        await gateway.emitGatewayEvent("sessions.changed", { reason: "update" });
        await gateway.setMethodResponse("progressCard.get", { card: null });
        await gateway.emitGatewayEvent("progressCard.changed", {
          sessionKey: homeKey,
          revision: 5,
        });
        await emitPullRequests(gateway, watchedKey, []);
        await expect.poll(() => dock.locator(".activity-pill").count()).toBe(0);
        expect(await pills.count()).toBe(0);
        await capture(page, dock, "after-idle");

        await gateway.setMethodResponse("progressCard.get", progressCard);
        await gateway.emitGatewayEvent("progressCard.changed", {
          sessionKey: homeKey,
          revision: 6,
        });
        await progress.click();
        await expect.poll(() => new URL(page.url()).pathname).toBe(controlUiSessionPath(homeKey));
        expect(errors).toEqual([]);
      },
    );
  });
});
