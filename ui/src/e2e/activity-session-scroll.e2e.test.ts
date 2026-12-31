import path from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { waitForControlUiRoute } from "../test-helpers/control-ui-e2e.ts";
import { navigationDrawerToggle } from "../test-helpers/control-ui-navigation.ts";
import { chatSessionListResponse, installMockGateway } from "./chat-flow.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import {
  closeDrawerWithBrowserBack,
  returnThroughDrawerWithBrowserBack,
} from "./drawer-history.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Activity reading position" });

async function installActivityChatFixture(page: Page) {
  const now = Date.now();
  const sessions = Array.from({ length: 32 }, (_, index) => ({
    key: `agent:main:activity-back-${index}`,
    sessionId: `activity-back-${index}`,
    kind: "direct" as const,
    label: index === 15 ? "South rehearsal" : `Rehearsal ${index}`,
    updatedAt: now - index * 60_000,
  }));
  const selected = sessions[15]!;
  const transcript = "South rehearsal transcript is ready.";
  const listing = chatSessionListResponse(sessions);
  const gateway = await installMockGateway(page, {
    sessionKey: selected.key,
    sessions,
    sessionTranscripts: {
      [selected.key]: {
        messages: [{ role: "assistant", content: transcript, timestamp: now - 1000 }],
      },
    },
    methodResponses: { "sessions.list": listing },
  });
  return { gateway, listing, transcript };
}

suite.define(() => {
  it.each([390, 1440])("restores the selected Activity link after Chat at %i px", async (width) => {
    await suite.withPage(
      { viewport: { width, height: 844 }, hasTouch: width === 390, locale: "en-US" },
      async ({ page }) => {
        const { gateway, listing, transcript } = await installActivityChatFixture(page);
        const filtered = suite.server.baseUrl + "activity?time=15d";
        await page.goto(filtered);
        const link = page.getByRole("link", { name: /South rehearsal/ });
        await link.waitFor();
        await page
          .locator(
            '[data-activity-session="agent:main:activity-back-14"] a.activity-feed__session-title',
          )
          .press("Tab");
        await expect
          .poll(() => link.evaluate((element) => element === document.activeElement))
          .toBe(true);
        const scroller = page.locator(
          width === 390 ? "main#control-ui-main" : ".activity-feed__main",
        );
        const other = page.locator(width === 390 ? ".activity-feed__main" : "main#control-ui-main");
        const top = () => scroller.evaluate((element) => element.scrollTop);
        const original = await top();
        expect(original).toBeGreaterThan(0);
        await page.keyboard.press("Enter");
        await waitForControlUiRoute(page, {
          routeId: "chat",
          pathname: "/chat/main/activity-back-15",
        });
        await page.getByText(transcript, { exact: true }).waitFor();

        const match = { source: "activity", includePeople: true, activeMinutes: 21_600 };
        const after = await gateway.deferNext("sessions.list", match);
        await page.goBack();
        await gateway.waitForRequest("sessions.list", { after, match });
        expect(await link.count()).toBe(0);
        await gateway.resolveDeferred("sessions.list", listing, { match });
        await link.waitFor();
        expect(page.url()).toBe(filtered);
        expect(await page.locator(".activity-feed__period-full").textContent()).toBe(
          "Last 15 days",
        );
        await expect.poll(top).toBe(original);
        expect(await other.evaluate((element) => element.scrollTop)).toBe(0);
        await expect
          .poll(() => link.evaluate((element) => element === document.activeElement))
          .toBe(true);
      },
    );
  });

  it("only refocuses the selected link when returning from its Chat entry", async () => {
    await suite.withPage(
      { viewport: { width: 1440, height: 900 }, locale: "en-US" },
      async ({ page }) => {
        const { gateway, listing, transcript } = await installActivityChatFixture(page);
        const link = page.locator(
          '[data-activity-session="agent:main:activity-back-15"] a.activity-feed__session-title',
        );
        const search = page.getByRole("searchbox", { name: "Search sessions…" });
        const openChat = async () => {
          await page
            .locator(
              '[data-activity-session="agent:main:activity-back-14"] a.activity-feed__session-title',
            )
            .press("Tab");
          expect(await link.evaluate((element) => element === document.activeElement)).toBe(true);
          await page.keyboard.press("Enter");
          await waitForControlUiRoute(page, {
            routeId: "chat",
            pathname: "/chat/main/activity-back-15",
          });
          await page.getByText(transcript, { exact: true }).waitFor();
        };
        const match = { source: "activity", includePeople: true };
        const backToHeldActivity = async () => {
          const after = await gateway.deferNext("sessions.list", match);
          await page.goBack();
          await gateway.waitForRequest("sessions.list", { after, match });
          expect(await link.count()).toBe(0);
        };
        const releaseActivity = async () => {
          await gateway.resolveDeferred("sessions.list", listing, { match });
          await link.waitFor();
          await page.evaluate(async () => {
            await new Promise(requestAnimationFrame);
            await new Promise(requestAnimationFrame);
          });
        };

        await page.goto(suite.server.baseUrl + "new");
        await waitForControlUiRoute(page, { routeId: "new-session", pathname: "/new" });
        await page.locator('[data-navigation-view="online"]').click();
        await waitForControlUiRoute(page, { routeId: "activity", pathname: "/activity" });
        await link.waitFor();
        await openChat();
        await backToHeldActivity();
        await releaseActivity();
        expect(await link.evaluate((element) => element === document.activeElement)).toBe(true);

        await page.goBack();
        await waitForControlUiRoute(page, { routeId: "new-session", pathname: "/new" });
        expect(await link.count()).toBe(0);
        const after = await gateway.deferNext("sessions.list", match);
        await page.goForward();
        await gateway.waitForRequest("sessions.list", { after, match });
        await releaseActivity();
        expect(await page.evaluate(() => document.activeElement?.tagName)).toBe("BODY");
        await page.keyboard.press("Tab");
        expect(await search.evaluate((element) => element === document.activeElement)).toBe(true);

        await openChat();
        await backToHeldActivity();
        await search.click();
        await releaseActivity();
        expect(await search.evaluate((element) => element === document.activeElement)).toBe(true);
        await page.keyboard.press("Tab");
        const timeframe = page.locator(".activity-feed__people-trigger");
        expect(await timeframe.evaluate((element) => element === document.activeElement)).toBe(
          true,
        );
      },
    );
  });

  it.each([1280, 390])(
    "keeps the reading row in place during live updates at %i px",
    async (width) => {
      await suite.withPage(
        { viewport: { width, height: 900 }, locale: "en-US" },
        async ({ page }) => {
          const now = new Date().setHours(12, 0, 0, 0);
          const sessions = Array.from({ length: 30 }, (_, index) => ({
            key: "agent:main:activity-scroll-" + index,
            sessionId: "activity-scroll-" + index,
            agentId: "main",
            kind: "direct" as const,
            label: "Review session " + (index + 1),
            updatedAt: now - index * 60_000,
            snapshotAt: now,
            activitySummary: {
              state: "current" as const,
              text: "Reviewing the proposed changes and checking the affected user flow.",
              updatedAt: now,
            },
          }));
          const gateway = await installMockGateway(page, {
            sessionKey: sessions[0]!.key,
            methodResponses: { "sessions.list": chatSessionListResponse(sessions) },
          });
          await page.goto(suite.server.baseUrl + "activity");
          await waitForControlUiRoute(page, { routeId: "activity", search: "" });
          const row = page.locator('[data-activity-session="' + sessions[8]!.key + '"]');
          await row.waitFor();
          await gateway.emitGatewayEvent("sessions.changed", {
            agentId: "main",
            reason: "patch",
            ancestorSessions: [],
            session: {
              ...sessions[6],
              updatedAt: now + 500,
              snapshotAt: now + 500,
              label: "Updated top session",
            },
          });
          await expect
            .poll(() =>
              page.locator('[data-activity-session="' + sessions[6]!.key + '"]').textContent(),
            )
            .toContain("Updated top session");
          expect(
            await page
              .locator("[data-activity-session]")
              .first()
              .getAttribute("data-activity-session"),
          ).toBe(sessions[6]!.key);
          await row.evaluate((element) => element.scrollIntoView({ block: "start" }));
          await page.evaluate(
            () =>
              new Promise<void>((resolve) => {
                requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
              }),
          );
          const before = await row.boundingBox();
          expect(before).not.toBeNull();
          await page.screenshot({
            path: path.join(suite.artifactDir, "reading-" + width + ".png"),
          });
          await gateway.emitGatewayEvent("sessions.changed", {
            agentId: "main",
            reason: "patch",
            ancestorSessions: [],
            session: {
              ...sessions[8],
              updatedAt: now + 1_000,
              snapshotAt: now + 1_000,
              label: "Updated reading session",
            },
          });
          await expect.poll(() => row.textContent()).toContain("Updated reading session");
          const after = await row.boundingBox();
          await page.screenshot({
            path: path.join(suite.artifactDir, "updated-" + width + ".png"),
          });
          expect(Math.abs(after!.y - before!.y)).toBeLessThan(1);

          const recap =
            "The review is complete. The desktop layout, mobile navigation, and keyboard flow all preserve the session being read. Follow-up notes and screenshots are attached for the next reviewer. ".repeat(
              4,
            );
          await gateway.emitGatewayEvent("sessions.changed", {
            agentId: "main",
            reason: "patch",
            ancestorSessions: [],
            session: {
              ...sessions[0],
              snapshotAt: now + 2_000,
              activitySummary: { state: "current", text: recap, updatedAt: now + 2_000 },
            },
          });
          await expect
            .poll(() =>
              page.locator('[data-activity-recap="' + sessions[0]!.key + '"]').textContent(),
            )
            .toContain(recap.trim());
          await expect
            .poll(async () => Math.abs((await row.boundingBox())!.y - before!.y))
            .toBeLessThan(1);

          const newest = {
            ...sessions[0]!,
            key: "agent:main:new-activity",
            sessionId: "new-activity",
            label: "New arrival",
            updatedAt: now + 3_000,
            snapshotAt: now + 3_000,
          };
          const updated = {
            ...sessions[8]!,
            label: "Updated reading session",
            updatedAt: now + 1_000,
            snapshotAt: now + 1_000,
          };
          const refreshed = [newest, updated, ...sessions.filter((_, index) => index !== 8)];
          const initialReads = (await gateway.getRequests("sessions.list", { includePeople: true }))
            .length;
          await gateway.setSessionsListResponse(chatSessionListResponse(refreshed));
          await gateway.emitGatewayEvent("sessions.changed", {
            sessionKey: newest.key,
            reason: "create",
          });
          await expect
            .poll(
              async () =>
                (await gateway.getRequests("sessions.list", { includePeople: true })).length,
            )
            .toBeGreaterThan(initialReads);
          await expect
            .poll(() => page.locator(".activity-feed__footer").textContent())
            .toContain("30");
          expect(await page.locator('[data-activity-session="' + newest.key + '"]').count()).toBe(
            0,
          );
          expect(Math.abs((await row.boundingBox())!.y - before!.y)).toBeLessThan(1);

          const scroller = page.locator(width > 768 ? ".activity-feed__main" : "main.content");
          const firstKey = () =>
            page.locator("[data-activity-session]").first().getAttribute("data-activity-session");
          const edgeKey = await scroller.evaluate(async (element) => {
            element.scrollTop = 0;
            await new Promise(requestAnimationFrame);
            const first = document
              .querySelector("[data-activity-session]")
              ?.getAttribute("data-activity-session");
            element.scrollTop = 100;
            return first;
          });
          expect(edgeKey).toBe(sessions[6]!.key);
          await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBe(100);
          await scroller.evaluate((element) => {
            element.scrollTop = 0;
          });
          await expect.poll(firstKey).toBe(newest.key);
          expect(await scroller.evaluate((element) => element.scrollTop)).toBe(0);
          await gateway.emitGatewayEvent("sessions.changed", {
            agentId: "main",
            reason: "patch",
            ancestorSessions: [],
            session: { ...sessions[10], updatedAt: now + 4_000, snapshotAt: now + 4_000 },
          });
          await expect.poll(firstKey).toBe(sessions[10]!.key);

          await row.evaluate((element) => element.scrollIntoView({ block: "start" }));
          const match = {
            ...newest,
            key: "agent:main:filtered-match",
            sessionId: "filtered-match",
            label: "New filter match",
          };
          await gateway.setSessionsListResponse(
            chatSessionListResponse([match, ...sessions.slice(0, 18)]),
          );
          await page.locator(".activity-feed__period-trigger").click();
          await page.getByRole("menuitemradio", { name: "Last 15 days" }).click();
          await expect.poll(() => page.locator("[data-activity-session]").count()).toBe(19);
          await expect
            .poll(() => page.locator("[data-activity-session]").first().textContent())
            .toContain("New filter match");
        },
      );
    },
  );

  it("moves held rows between Running and Recent while the reader is scrolled", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 700 }, locale: "en-US" },
      async ({ page }) => {
        const now = new Date().setHours(12, 0, 0, 0);
        const sessions = Array.from({ length: 30 }, (_, index) => ({
          key: "agent:main:held-" + index,
          sessionId: "held-" + index,
          agentId: "main",
          kind: "direct" as const,
          label: "Held session " + (index + 1),
          updatedAt: now - index * 60_000,
          snapshotAt: now,
          ...(index < 2
            ? { hasActiveRun: true, status: "running", activeRunIds: ["run-" + index] }
            : {}),
          activitySummary: { state: "current" as const, text: "Working.", updatedAt: now },
        }));
        const gateway = await installMockGateway(page, {
          sessionKey: sessions[0]!.key,
          methodResponses: { "sessions.list": chatSessionListResponse(sessions) },
        });
        await page.goto(suite.server.baseUrl + "activity");
        await waitForControlUiRoute(page, { routeId: "activity", search: "" });
        const reading = page.locator('[data-activity-session="' + sessions[12]!.key + '"]');
        await reading.waitFor();
        await reading.evaluate((element) => element.scrollIntoView({ block: "start" }));
        await page.evaluate(
          () =>
            new Promise<void>((resolve) => {
              requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
            }),
        );
        const before = (await reading.boundingBox())!;
        const group = (key: string) =>
          page
            .locator('[data-activity-session="' + key + '"]')
            .evaluate(
              (element) =>
                element.closest(".activity-feed__day")?.querySelector("h3")?.textContent ?? null,
            );
        const emit = (session: (typeof sessions)[number], fields: Record<string, unknown>) =>
          gateway.emitGatewayEvent("sessions.changed", {
            agentId: "main",
            reason: "patch",
            ancestorSessions: [],
            session: { ...session, snapshotAt: now + 1_000, ...fields },
          });
        await emit(sessions[0]!, { hasActiveRun: false, status: "done", activeRunIds: [] });
        await expect.poll(() => group(sessions[0]!.key)).toBe("Recent");
        await emit(sessions[20]!, {
          hasActiveRun: true,
          status: "running",
          activeRunIds: ["run-20"],
        });
        await expect.poll(() => group(sessions[20]!.key)).toBe("Running");
        expect(await group(sessions[1]!.key)).toBe("Running");
        const order = await page
          .locator(".activity-feed__day")
          .last()
          .locator("[data-activity-session]")
          .evaluateAll((rows) =>
            rows.slice(0, 3).map((row) => row.getAttribute("data-activity-session")),
          );
        expect(order).toEqual([sessions[0]!.key, sessions[2]!.key, sessions[3]!.key]);
        expect(Math.abs((await reading.boundingBox())!.y - before.y)).toBeLessThan(80);
      },
    );
  });

  it.each(["settled", "successive"] as const)(
    "keeps Activity position and focus after %s Back through the mobile chat menu",
    async (timing) => {
      await suite.withPage(
        { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, locale: "en-US" },
        async ({ page }) => {
          const { transcript } = await installActivityChatFixture(page);
          const filtered = suite.server.baseUrl + "activity?time=15d";
          await page.goto(filtered);
          const link = page.getByRole("link", { name: /South rehearsal/ });
          await link.waitFor();
          await page
            .locator(
              '[data-activity-session="agent:main:activity-back-14"] a.activity-feed__session-title',
            )
            .press("Tab");
          await expect
            .poll(() => link.evaluate((element) => element === document.activeElement))
            .toBe(true);
          const scroller = page.locator("main#control-ui-main");
          const top = () => scroller.evaluate((element) => element.scrollTop);
          const original = await top();
          expect(original).toBeGreaterThan(0);

          await page.keyboard.press("Enter");
          await waitForControlUiRoute(page, {
            routeId: "chat",
            pathname: "/chat/main/activity-back-15",
          });
          await page.getByText(transcript, { exact: true }).waitFor();

          await navigationDrawerToggle(page).tap();
          await page.locator(".shell--nav-drawer-open").waitFor({ state: "visible" });

          const returned = async () => {
            await waitForControlUiRoute(page, {
              routeId: "activity",
              pathname: "/activity",
              search: "?time=15d",
            });
            await link.waitFor();
            await expect.poll(() => page.locator(".shell--nav-drawer-open").count()).toBe(0);
            await expect.poll(top).toBe(original);
            await expect
              .poll(() => link.evaluate((element) => element === document.activeElement))
              .toBe(true);
            await page.evaluate(
              () =>
                new Promise<void>((resolve) => {
                  requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
                }),
            );
            await expect.poll(top).toBe(original);
            await expect
              .poll(() => link.evaluate((element) => element === document.activeElement))
              .toBe(true);
            await expect.poll(() => page.locator(".shell--nav-drawer-open").count()).toBe(0);
          };
          if (timing === "successive") {
            await returnThroughDrawerWithBrowserBack(page, returned);
          } else {
            await closeDrawerWithBrowserBack(page);
            await expect.poll(() => page.locator(".shell--nav-drawer-open").count()).toBe(0);
            await page
              .locator(".agent-chat__composer-combobox textarea")
              .waitFor({ state: "visible" });
            await waitForControlUiRoute(page, {
              routeId: "chat",
              pathname: "/chat/main/activity-back-15",
            });
            await page.goBack();
            await returned();
          }
        },
      );
    },
  );
});
