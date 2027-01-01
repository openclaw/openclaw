import { writeFile } from "node:fs/promises";
import path from "node:path";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import type { Locator, Page } from "playwright";
import { expect as expectBrowser } from "playwright/test";
import { expect, it } from "vitest";
import {
  CONTROL_UI_SESSION_PULL_REQUESTS_CHANGED_EVENT,
  type ControlUiSessionPullRequestsChanged,
  SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD,
} from "../../../src/gateway/control-ui-contract.js";
import type { ControlUiLinkReaderPreview } from "../../../src/shared/control-ui-link-reader.js";
import { takeControlUiViewportScreenshot } from "../test-helpers/control-ui-e2e-screenshot.ts";
import {
  defaultControlUiFeatureMethods,
  installMockGateway,
  waitForControlUiRoute,
} from "../test-helpers/control-ui-e2e.ts";
import { TEST_LINK_READER } from "../test-helpers/link-reader.ts";
import { expectCount, expectText } from "./activity-assertions.test-support.ts";
import { chatSessionListResponse } from "./chat-flow.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Activity session Git details" });
const captureUiProof = process.env.OPENCLAW_CAPTURE_UI_PROOF === "1";
const keys = {
  frontend: "agent:main:activity-frontend",
  review: "agent:reviewer:activity-review",
  branch: "agent:main:activity-branch",
  notes: "agent:main:activity-notes",
};
const sessionRows = [
  [keys.frontend, "Activity feed improvements", "Alex Morgan", "main"],
  [keys.review, "Review Gateway reconnection", "Casey Brooks", "reviewer"],
  [keys.branch, "Polish responsive navigation", "Sam Rivera", "main"],
  [keys.notes, "Release planning notes", "Alex Morgan", "main"],
] as const;
const repository = { owner: "example", repo: "control-ui" };
const pullRequest = {
  ...repository,
  number: 42,
  branch: "feature/activity-details",
  title: "Show Git progress in the activity feed",
  url: "https://github.com/example/control-ui/pull/42",
  state: "open" as const,
  additions: 184,
  deletions: 27,
};
const reviewRequest = {
  ...repository,
  repo: "gateway",
  number: 17,
  branch: "fix/reconnect-session-state",
  title: "Keep session state after reconnecting",
  url: "https://github.com/example/gateway/pull/17",
  state: "draft" as const,
};
const preview: ControlUiLinkReaderPreview = {
  url: reviewRequest.url,
  title: reviewRequest.title,
};

const ready = { rateLimited: false, status: "ready" as const };

async function capture(page: Page, filename: string, content: readonly Locator[]) {
  if (captureUiProof) {
    await writeFile(
      path.join(suite.artifactDir, filename),
      await takeControlUiViewportScreenshot(page, page.locator(".shell"), content),
    );
  }
}

suite.define(() => {
  it("shows pushed changes and scoped PR previews without taking over session navigation", async () => {
    await suite.withPage(
      {
        colorScheme: "light",
        locale: "en-US",
        serviceWorkers: "block",
        viewport: { width: 1440, height: 1000 },
      },
      async ({ context, page }) => {
        await context.route("https://github.com/**", (route) =>
          route.fulfill({
            contentType: "text/html",
            body: "<!doctype html><title>Synthetic pull request destination</title>",
          }),
        );
        const now = Date.now();
        const sessions = chatSessionListResponse(
          sessionRows.map(([key, label, owner, agentId], index) => ({
            key,
            label,
            agentId,
            kind: "direct",
            updatedAt: now - (index + 1) * 60_000,
            createdActor: { type: "human", id: owner, label: owner },
          })),
        );
        const gateway = await installMockGateway(page, {
          controlUiLinkReaders: [TEST_LINK_READER],
          featureMethods: [
            ...defaultControlUiFeatureMethods,
            "forge.preview",
            "forge.detail",
            SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD,
          ],
          methodResponses: {
            "sessions.list": {
              cases: [
                { match: { includePeople: true }, response: sessions },
                { response: chatSessionListResponse([]) },
              ],
            },
            [SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD]: { subscribed: true },
            "forge.detail": {
              url: reviewRequest.url,
              title: reviewRequest.title,
              body: "Read this pull request without leaving Activity.",
              comments: [],
            },
            "forge.preview": {
              cases: [
                { match: { url: reviewRequest.url }, response: preview },
                { response: { ...preview, ...pullRequest } },
              ],
            },
          },
        });
        const watchedKeys = async () => {
          const requests = await gateway.getRequests(SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD);
          return asNullableRecord(requests.at(-1)?.params)?.sessionKeys;
        };
        await page.goto(`${suite.server.baseUrl}activity`);
        await waitForControlUiRoute(page, { pathname: "/activity", routeId: "activity" });
        const activity = page.locator("openclaw-activity-page");
        const row = (key: string) =>
          activity.locator(".activity-feed__session-row").filter({
            has: page.locator(`[data-activity-session="${key}"]`),
          });
        const git = (key: string, part: string) => row(key).locator(`.activity-feed__${part}`);
        await expectCount(activity.locator("[data-activity-session]")).toBe(4);
        await expect.poll(watchedKeys).toEqual(expect.arrayContaining(Object.values(keys)));

        const snapshots: ControlUiSessionPullRequestsChanged = {
          sessions: {
            [keys.frontend]: {
              ...ready,
              pullRequests: [
                pullRequest,
                {
                  ...pullRequest,
                  number: 39,
                  state: "merged",
                  url: "https://github.com/example/control-ui/pull/39",
                  additions: 46,
                  deletions: 12,
                },
              ],
              branch: { ...repository, branch: pullRequest.branch, additions: 205, deletions: 31 },
            },
            [keys.review]: { ...ready, pullRequests: [reviewRequest] },
            [keys.branch]: {
              pullRequests: [],
              branch: {
                ...repository,
                branch: "feature/responsive-navigation-and-keyboard-shortcuts",
                additions: 1_284,
                deletions: 96,
              },
              rateLimited: true,
              status: "rate-limited",
            },
            [keys.notes]: { ...ready, pullRequests: [] },
          },
        };
        await gateway.emitGatewayEvent(CONTROL_UI_SESSION_PULL_REQUESTS_CHANGED_EVENT, snapshots);
        const openPr = git(keys.frontend, 'pr[data-state="open"]');
        await expectText(openPr).toContain("control-ui#42");
        expect(await openPr.locator(".activity-feed__additions").textContent()).toBe("+184");
        expect(await openPr.locator(".activity-feed__deletions").textContent()).toBe("−27");
        const mergedPr = git(keys.frontend, 'pr[data-state="merged"]');
        expect(await mergedPr.count()).toBe(1);
        expect(await git(keys.frontend, "branch").count()).toBe(0);
        expect(
          await openPr.evaluate((element) => element.parentElement?.closest("a") ?? null),
        ).toBeNull();

        const draftPr = git(keys.review, 'pr[data-state="draft"]');
        await expectText(draftPr).toContain("gateway#17");
        expect(
          await draftPr.locator(".activity-feed__additions, .activity-feed__deletions").count(),
        ).toBe(0);
        expect(await git(keys.notes, "git").count()).toBe(0);
        const branch = git(keys.branch, "branch");
        await expectText(branch).toContain("feature/responsive-navigation-and-keyboard-shortcuts");
        expect(await branch.locator(".activity-feed__additions").textContent()).toBe("+1,284");
        expect(await branch.locator(".activity-feed__deletions").textContent()).toBe("−96");
        await row(keys.branch)
          .getByRole("img", { name: "Git status may be out of date" })
          .waitFor();
        await capture(page, "01-desktop-activity-git.png", [openPr, branch]);

        const card = page.locator(".link-reader-hovercard");
        await draftPr.hover();
        await expectText(card).toContain(reviewRequest.title);
        const request = await gateway.waitForRequest("forge.preview", {
          match: { url: reviewRequest.url },
        });
        expect(request.params).toMatchObject({ agentId: "reviewer", url: reviewRequest.url });
        expect(await draftPr.getAttribute("href")).toBe(reviewRequest.url);
        expect(await draftPr.getAttribute("target")).toBe("_blank");
        await capture(page, "02-desktop-pr-hover.png", [card]);
        await page.mouse.move(1, 1);
        await expectCount(card).toBe(0);

        await page.setViewportSize({ width: 390, height: 844 });
        await openPr.hover();
        await page.mouse.wheel(400, 0);
        await expectBrowser(mergedPr).toBeInViewport({ ratio: 0.99 });
        await page.mouse.move(1, 1);
        await openPr.focus();
        await expectBrowser(openPr).toBeInViewport({ ratio: 0.99 });
        await mergedPr.focus();
        await expectBrowser(mergedPr).toBeInViewport({ ratio: 0.99 });
        const metaRow = git(keys.frontend, "session-meta");
        await metaRow.evaluate((element) => {
          element.style.width = "120px";
          element.scrollLeft = 0;
        });
        await openPr.focus();
        await expectBrowser(openPr.locator(".activity-feed__deletions")).toBeInViewport({
          ratio: 0.99,
        });
        await metaRow.evaluate((element) => element.style.removeProperty("width"));
        await draftPr.scrollIntoViewIfNeeded();
        await expect
          .poll(() => activity.evaluate((element) => element.scrollWidth - element.clientWidth))
          .toBeLessThanOrEqual(1);
        await capture(page, "03-mobile-activity-git.png", [draftPr]);
        await draftPr.focus();
        await expectText(card).toContain(reviewRequest.title);
        const bounds = await card.boundingBox();
        expect(bounds).not.toBeNull();
        expect(bounds!.x).toBeGreaterThanOrEqual(0);
        expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(390);
        await capture(page, "04-mobile-pr-focus.png", [card]);
        await page.keyboard.press("Escape");
        await expectCount(card).toBe(0);
        expect(await draftPr.evaluate((element) => element === document.activeElement)).toBe(true);
        await page.keyboard.press("Enter");
        const reader = page.locator("openclaw-link-reader-panel");
        await reader.getByRole("heading", { name: reviewRequest.title, exact: true }).waitFor();
        expect(new URL(page.url()).pathname).toBe("/activity");
        const external = reader
          .locator(".lr-document-header")
          .getByRole("link", { name: "Open on " + TEST_LINK_READER.label, exact: true });
        expect(await external.getAttribute("href")).toBe(reviewRequest.url);
        expect(await external.getAttribute("target")).toBe("_blank");
        expect(await external.getAttribute("rel")).toBe("noopener noreferrer");
        const [popup] = await Promise.all([page.waitForEvent("popup"), external.click()]);
        await popup.waitForLoadState("domcontentloaded");
        expect(popup.url()).toBe(reviewRequest.url);
        expect(new URL(page.url()).pathname).toBe("/activity");
        await popup.close();
        await reader.getByRole("button", { name: "Close link reader", exact: true }).click();

        const originalProvider = await row(keys.frontend)
          .locator("openclaw-link-reader-hovercard-provider")
          .elementHandle();
        const originalLink = await openPr.elementHandle();
        await gateway.emitGatewayEvent(CONTROL_UI_SESSION_PULL_REQUESTS_CHANGED_EVENT, {
          sessions: {
            [keys.frontend]: {
              ...snapshots.sessions[keys.frontend],
              pullRequests: [{ ...pullRequest, state: "merged", additions: 192, deletions: 30 }],
            },
          },
        });
        const updatedPr = git(keys.frontend, 'pr[data-state="merged"]');
        await expectText(updatedPr.locator(".activity-feed__additions")).toBe("+192");
        expect(await updatedPr.locator(".activity-feed__deletions").textContent()).toBe("−30");
        expect(await originalProvider?.evaluate((element) => element.isConnected)).toBe(true);
        expect(
          await originalLink?.evaluate(
            (element) => element.isConnected && element.getAttribute("data-state") === "merged",
          ),
        ).toBe(true);
        await originalProvider?.dispose();
        await originalLink?.dispose();
        await expectText(git(keys.frontend, "branch")).toContain(pullRequest.branch);

        const sessionLink = row(keys.notes).locator(
          "[data-activity-session] .activity-feed__session-title",
        );
        const href = await sessionLink.getAttribute("href");
        expect(href).toBeTruthy();
        const destination = new URL(href!, page.url());
        await page.mouse.move(1, 1);
        await page.getByRole("tooltip").waitFor({ state: "hidden" });
        await page.keyboard.press("Escape");
        await expectCount(card).toBe(0);
        await sessionLink.click();
        await expect.poll(() => new URL(page.url()).pathname).toBe(destination.pathname);
        await expect.poll(() => new URL(page.url()).search).toBe(destination.search);
        await expect.poll(watchedKeys).not.toEqual(expect.arrayContaining([keys.review]));
        expect(await page.locator("openclaw-activity-session-git").count()).toBe(0);
      },
    );
  });
});
