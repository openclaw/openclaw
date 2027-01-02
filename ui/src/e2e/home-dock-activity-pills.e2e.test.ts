import path from "node:path";
import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import {
  CONTROL_UI_SESSION_PULL_REQUESTS_CHANGED_EVENT,
  type ControlUiSessionPullRequest,
  SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD,
} from "../../../src/gateway/control-ui-contract.js";
import type { ChatSplitLayout } from "../pages/chat/split-layout-types.ts";
import {
  controlUiBundledSettingsStorageKey,
  controlUiSessionUrl,
  installMockGateway,
  type MockGatewayControls,
} from "../test-helpers/control-ui-e2e.ts";
import { createControlUiSessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { openChatDetails } from "./chat-details.test-support.ts";
import {
  captureUiProofEnabled,
  chatMessage,
  waitForTranscriptScrollIdle,
} from "./chat-flow.test-support.ts";
import {
  publicationMethods,
  publicationOptions,
  waitForWatchedSessionKey,
} from "./chat-github-publication.test-support.ts";
import { nextPaint } from "./chat-session-diff.test-support.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";
import { waitForCommittedChatRoute } from "./new-session-page.test-support.ts";
import { openProgressHomeDock } from "./session-progress-home.test-support.ts";
import { openHomeFullPage } from "./sidebar-navigation.test-support.ts";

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
        await page.addInitScript(
          (key) => localStorage.setItem(key, JSON.stringify({ chatFollowUpMode: "queue" })),
          controlUiBundledSettingsStorageKey(suite.server.baseUrl),
        );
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
            ...Array.from({ length: 12 }, (_, index) =>
              chatMessage(index % 2 ? "user" : "assistant", `Review step ${index + 1}`),
            ),
            chatMessage("user", "Can you check the release branch before we ship?"),
            chatMessage("assistant", "I started two reviews."),
          ],
          featureMethods: [
            "chat.history",
            "chat.metadata",
            "chat.startup",
            "chat.steerNow",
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
          pullRequest(4790, { state: "draft" }),
        ]);

        const subagents = pills.locator('.activity-pill[data-family="subagents"]');
        const progress = pills.locator('.activity-pill[data-family="progress"]');
        const prs = pills.locator('.activity-pill[data-family="pull-request"]');
        await progress.getByText("1/3", { exact: true }).waitFor();
        await expect.poll(() => prs.count()).toBe(2);
        expect(await subagents.count()).toBe(0);
        await gateway.setSessionRow({
          ...(await gateway.getSessionRow(homeKey)),
          hasActiveSubagentRun: true,
        });
        await gateway.emitGatewayEvent("sessions.changed", { reason: "update" });
        await subagents.waitFor();
        expect(await subagents.textContent()).toBe("2 subagents");
        // The dock pills navigate instead of opening a sheet over the conversation.
        expect(await progress.getAttribute("aria-haspopup")).toBeNull();
        const composer = dock.locator(".agent-chat__composer-combobox textarea");
        await composer.fill("Check the examples, too.");
        await composer.press("Enter");
        const queued = dock.locator(".chat-queue__item", { hasText: "Check the examples, too." });
        await queued.locator(".chat-queue__steer").waitFor();
        const strip = (await pills.boundingBox())!;
        const input = (await dock.locator(".agent-chat__input").boundingBox())!;
        const row = (await queued.boundingBox())!;
        const transcript = dock.locator(".chat-thread");
        const thread = (await transcript.boundingBox())!;
        expect(thread.y + thread.height).toBeGreaterThanOrEqual(input.y);
        expect(strip.y + strip.height).toBeLessThanOrEqual(row.y);
        expect(row.y + row.height).toBeLessThanOrEqual(input.y);
        const viewport = page.viewportSize()!;
        await page.setViewportSize({ ...viewport, height: 520 });
        for (const text of ["Check the docs", "Check the links", "Check the build"]) {
          await composer.fill(text);
          await composer.press("Enter");
          await dock.locator(".chat-queue__item", { hasText: text }).waitFor();
        }
        await composer.fill("Review notes\n".repeat(12));
        await transcript.press("Home");
        const latest = dock.locator('.chat-scroll-to-bottom[data-visible="true"]');
        await latest.click();
        await latest.waitFor({ state: "hidden" });
        await waitForTranscriptScrollIdle(transcript);
        const final = (await dock.getByText("I started two reviews.").boundingBox())!;
        const name = (await dock.locator(".assistant-panel-identity").boundingBox())!;
        expect(final.y).toBeGreaterThanOrEqual(name.y + name.height);
        expect(final.y + final.height).toBeLessThanOrEqual((await pills.boundingBox())!.y);
        await composer.fill("");
        await page.setViewportSize(viewport);
        const removals = await dock.locator(".chat-queue__remove").all();
        for (const remove of removals.toReversed()) {
          await remove.click();
        }
        await queued.waitFor({ state: "detached" });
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

        // Finished work stays in Details but leaves the dock strip.
        await gateway.setSessionRow({
          ...(await gateway.getSessionRow(homeKey)),
          goal: {
            schemaVersion: 1,
            id: "goal-release",
            objective: "Ship the release fix",
            status: "complete",
            createdAt: now - 60_000,
            updatedAt: now,
            completedAt: now,
            tokenStart: 0,
            tokensUsed: 100,
            continuationTurns: 1,
          },
        });
        for (const key of ["agent:main:subagent:docs", "agent:main:subagent:tests"]) {
          await gateway.setSessionRow({
            ...(await gateway.getSessionRow(key)),
            status: "done",
            hasActiveRun: false,
          });
        }
        await gateway.emitGatewayEvent("sessions.changed", { reason: "update" });
        await gateway.setMethodResponse("progressCard.get", {
          card: {
            ...progressCard.card,
            revision: 5,
            steps: progressCard.card.steps.map((step) => ({ ...step, status: "completed" })),
          },
        });
        await gateway.emitGatewayEvent("progressCard.changed", {
          sessionKey: homeKey,
          revision: 5,
        });
        await emitPullRequests(gateway, watchedKey, [
          pullRequest(4821, { state: "merged" }),
          pullRequest(4790, { state: "closed" }),
        ]);
        await expect.poll(() => dock.locator(".activity-pill").count()).toBe(0);
        await expect.poll(() => pills.isVisible()).toBe(false);
        expect(await dock.locator(".agent-chat__goal").count()).toBe(0);
        await capture(page, dock, "after-idle");

        await openHomeFullPage(page);
        await page.locator(".agent-chat__goal").getByText("Ship the release fix").first().waitFor();
        const details = await openChatDetails(page);
        await details.locator("openclaw-chat-details-progress").waitFor();
        await emitPullRequests(gateway, await waitForWatchedSessionKey(gateway, homeKey), [
          pullRequest(4821, { state: "merged" }),
          pullRequest(4790, { state: "closed" }),
        ]);
        await details.getByText(/4821/).first().waitFor();
        await capture(page, details, "after-idle-details");
        expect(errors).toEqual([]);
      },
    );
  });
  it.each(["published", "failed"] as const)(
    "shows a retained %s publication in the dock only while it needs action",
    async (status) => {
      await suite.withPage(
        { ...createControlUiE2eContextOptions(), colorScheme: "dark", deviceScaleFactor: 2 },
        async ({ page }) => {
          const errors: string[] = [];
          page.on("pageerror", (error) => errors.push(error.message));
          const receipt =
            status === "published"
              ? {
                  requestId: "4f0c5a3e-2b7d-4c1e-9a6f-0d8e7b5c3a21",
                  publisher: publicationOptions.shared,
                  status,
                  repository: "openclaw/openclaw",
                  branch: "fix/example-4821",
                  headCommit: "a".repeat(40),
                  url: pullRequest(4821, {}).url,
                }
              : {
                  requestId: "4f0c5a3e-2b7d-4c1e-9a6f-0d8e7b5c3a21",
                  publisher: publicationOptions.shared,
                  status,
                  code: "push_rejected",
                  message: "GitHub rejected the push.",
                  nextAction: "Check the branch and try again.",
                };
          const gateway = await installMockGateway(page, {
            sessionKey: homeKey,
            sessions: [
              createControlUiSessionRow(homeKey, "Main session", now),
              createControlUiSessionRow(pageKey, "Release notes", now - 1000),
            ],
            historyMessages: [chatMessage("assistant", "The release fix is out.")],
            featureMethods: ["chat.history", ...publicationMethods],
            methodResponses: {
              [SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD]: { subscribed: true },
              "sessions.github.options": {
                ...publicationOptions,
                latestShared: { result: receipt, confirmation: null },
              },
            },
          });
          const merged = status === "published" ? [pullRequest(4821, { state: "merged" })] : [];
          if (merged.length) {
            await page.goto(controlUiSessionUrl(suite.server.baseUrl, homeKey));
            const details = await openChatDetails(page);
            await emitPullRequests(
              gateway,
              await waitForWatchedSessionKey(gateway, homeKey),
              merged,
            );
            const row = details.locator(".chat-pr").filter({ hasText: "4821" }).first();
            await row.locator(".chat-pr__actions-trigger").click();
            await page.getByRole("menuitem", { name: "Hide", exact: true }).click();
            await expect
              .poll(() => details.locator('.chat-pr[data-state="merged"]').count())
              .toBe(0);
          }

          await page.goto(controlUiSessionUrl(suite.server.baseUrl, pageKey));
          await openProgressHomeDock(page);
          const dock = page.locator(".assistant-panel");
          await emitPullRequests(gateway, await waitForWatchedSessionKey(gateway, homeKey), merged);
          await gateway.waitForRequest("sessions.github.options");
          const publication = dock.locator('.activity-pill[data-family="publication"]');
          if (status === "failed") {
            await publication.waitFor();
            expect(await publication.getAttribute("data-tone")).toBe("danger");
          } else {
            await nextPaint(page);
            await nextPaint(page);
            expect(await publication.count()).toBe(0);
            expect(await dock.locator(".chat-activity-pills").isVisible()).toBe(false);
          }
          await capture(page, dock, `retained-${status}-publication`);
          expect(await gateway.getRequests("sessions.github.publish")).toEqual([]);
          expect(errors).toEqual([]);
        },
      );
    },
  );
  it("opens Home from a dock pill exactly as the dock header does, keeping the draft", async () => {
    const layout: ChatSplitLayout = {
      activePaneId: "unbound",
      columnWeights: [0.4, 0.6],
      columns: [
        { id: "left", paneWeights: [1], panes: [{ id: "unbound", sessionKey: "global" }] },
        { id: "right", paneWeights: [1], panes: [{ id: "notes", sessionKey: pageKey }] },
      ],
    };
    const draft = "Keep this draft for Home";
    const openHomeFrom = (trigger: "pill" | "header") =>
      suite.withPage(
        { ...createControlUiE2eContextOptions(), viewport: { width: 1600, height: 1000 } },
        async ({ page }) => {
          const errors: string[] = [];
          page.on("pageerror", (error) => errors.push(error.message));
          await page.addInitScript(
            ({ key, saved }) =>
              localStorage.setItem(key, JSON.stringify({ chatSplitLayout: saved })),
            { key: controlUiBundledSettingsStorageKey(suite.server.baseUrl), saved: layout },
          );
          const gateway = await installMockGateway(page, {
            awaitInitialRoster: false,
            sessionKey: pageKey,
            sessions: [
              createControlUiSessionRow(homeKey, "Main session", now),
              createControlUiSessionRow(pageKey, "Release notes", now - 1000),
            ],
            historyMessages: [chatMessage("assistant", "Working through the release task.")],
            featureMethods: ["chat.history", "chat.metadata", "chat.startup", "progressCard.get"],
            methodResponses: { "progressCard.get": progressCard },
          });
          await page.goto(controlUiSessionUrl(suite.server.baseUrl, pageKey));
          await waitForCommittedChatRoute(page);
          const cells = page.locator(".chat-split-view__cell");
          await expect.poll(() => cells.count()).toBe(2);
          await cells.first().getByText("Choose a session", { exact: false }).waitFor();
          await openProgressHomeDock(page);
          const dock = page.locator(".assistant-panel");
          await dock.locator(".agent-chat__composer-combobox textarea").fill(draft);
          const progress = dock.locator('.activity-pill[data-family="progress"]');
          await progress.getByText("1/3", { exact: true }).waitFor();
          if (trigger === "pill") {
            await progress.click();
          } else {
            await dock.getByRole("link", { name: /^Open .+ chat$/ }).click();
          }
          await waitForCommittedChatRoute(page);
          const homeDraft = () =>
            cells.evaluateAll(
              (elements, key) =>
                elements
                  .map((cell) => cell.querySelector("openclaw-chat-pane"))
                  .find(
                    (pane) =>
                      (pane as (HTMLElement & { sessionKey: string }) | null)?.sessionKey === key,
                  )
                  ?.querySelector("textarea")?.value,
              homeKey,
            );
          await expect.poll(homeDraft).toBe(draft);
          const result = {
            path: new URL(page.url()).pathname,
            panes: await cells.evaluateAll((elements) =>
              elements.map(
                (cell) =>
                  (
                    cell.querySelector("openclaw-chat-pane") as
                      | (HTMLElement & { sessionKey: string })
                      | null
                  )?.sessionKey ?? "unbound",
              ),
            ),
            dockHidden: await dock.evaluate((el) => (el as HTMLElement).hidden),
          };
          await capture(page, page.locator(".shell"), `home-from-${trigger}`);
          expect(await gateway.getRequests("chat.send")).toEqual([]);
          expect(errors).toEqual([]);
          return result;
        },
      );
    const header = await openHomeFrom("header");
    const pill = await openHomeFrom("pill");
    expect(header.panes).toContain(homeKey);
    expect(pill).toEqual(header);
  });
});
