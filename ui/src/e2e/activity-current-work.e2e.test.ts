import type { Page } from "playwright";
import { expect, it } from "vitest";
import { makeBootRoster } from "../app/bootstrap.test-support.ts";
import { waitForControlUiGatewayReconnecting } from "../test-helpers/control-ui-e2e-readiness.ts";
import {
  installMockGateway,
  pauseVirtualClock,
  waitForControlUiRoute,
} from "../test-helpers/control-ui-e2e.ts";
import { expectAttribute, expectCount, showText } from "./activity-assertions.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Live Activity current sessions mocked Gateway E2E",
  startServerBeforeBrowser: true,
  unavailableMessage: (path) => `Playwright Chromium is unavailable at ${path}`,
});
const at = 1_800_000_000_000;
const running = {
  key: "agent:main:main",
  agentId: "main",
  sessionId: "session-running",
  kind: "direct",
  updatedAt: at,
  label: "Review release notes",
  hasActiveRun: true,
  status: "running",
  activeRunIds: ["run-review"],
};
const queued = {
  ...running,
  key: "agent:main:links",
  sessionId: "session-queued",
  label: "Check documentation links",
  status: "queued",
  activeRunIds: ["run-links"],
};
const listing = (sessions: object[]) => ({
  ts: at,
  path: "",
  count: sessions.length,
  totalCount: sessions.length,
  hasMore: false,
  sessions,
  defaults: { model: null, modelProvider: null, contextTokens: null },
});
const finished = ({ key, agentId, sessionId }: typeof running) => ({
  key,
  agentId,
  sessionId,
  updatedAt: at + 1000,
  status: "done",
  hasActiveRun: false,
});
async function openCurrentWork(page: Page, options: Parameters<typeof installMockGateway>[1]) {
  const gateway = await installMockGateway(page, options);
  await page.goto(`${suite.server.baseUrl}activity?view=live`);
  await waitForControlUiRoute(page, { routeId: "activity", search: "?view=live" });
  await gateway.waitForRequest("sessions.list", { match: { activeOnly: true } });
  const current = page.getByRole("region", { name: "Active sessions", exact: true });
  return { gateway, current, rows: current.locator(".activity-current-work__row") };
}

suite.define(() => {
  it("restores each desktop Activity history entry's own scroll position", async () => {
    await suite.withPage(
      { locale: "en-US", viewport: { width: 1440, height: 900 }, serviceWorkers: "block" },
      async ({ page }) => {
        const now = Date.now();
        const active = Array.from({ length: 36 }, (_, index) => ({
          ...running,
          key: `agent:main:release-${index}`,
          sessionId: `session-release-${index}`,
          activeRunIds: [`run-release-${index}`],
          label: `Review release notes ${index}`,
          updatedAt: now - index * 60_000,
        }));
        const gateway = await installMockGateway(page, {
          sessions: active,
          methodResponses: { "sessions.list": listing(active) },
        });
        await page.goto(suite.server.baseUrl + "activity");
        await gateway.waitForRequest("sessions.list", { match: { includePeople: true } });
        const sessionsTab = page.getByRole("tab", { name: "Sessions", exact: true });
        const currentTab = page.getByRole("tab", { name: "Current work", exact: true });
        const sessionsPane = page.locator(".activity-feed__main");
        const currentPane = page.locator(".activity-current-work__rows");
        const sessionsRows = sessionsPane.locator("[data-activity-session]");
        const currentRows = currentPane.locator(".activity-current-work__row");
        const position = (pane: typeof sessionsPane) => pane.evaluate((node) => node.scrollTop);
        const scroll = async (pane: typeof sessionsPane, top: number) => {
          await pane.evaluate((node, offset) => node.scrollTo(0, offset), top);
          await expect.poll(() => position(pane)).toBe(top);
        };

        await expectCount(sessionsRows).toBe(active.length);
        await scroll(sessionsPane, 680);
        await currentTab.click();
        await waitForControlUiRoute(page, { routeId: "activity", search: "?view=live" });
        await expectCount(currentRows).toBe(active.length);
        await scroll(currentPane, 410);
        await page.goBack();
        await expectCount(sessionsRows).toBe(active.length);
        await expect.poll(() => position(sessionsPane)).toBe(680);
        await page.goForward();
        await expectCount(currentRows).toBe(active.length);
        await expect.poll(() => position(currentPane)).toBe(410);

        await sessionsTab.click();
        await waitForControlUiRoute(page, { routeId: "activity", search: "" });
        await expectCount(sessionsRows).toBe(active.length);
        expect(await position(sessionsPane)).toBe(0);
        await scroll(sessionsPane, 270);
        await page.goBack();
        await expectCount(currentRows).toBe(active.length);
        await expect.poll(() => position(currentPane)).toBe(410);
        await page.goBack();
        await expectCount(sessionsRows).toBe(active.length);
        await expect.poll(() => position(sessionsPane)).toBe(680);
        await page.goForward();
        await expectCount(currentRows).toBe(active.length);
        await page.goForward();
        await expectCount(sessionsRows).toBe(active.length);
        await expect.poll(() => position(sessionsPane)).toBe(270);
        expect(await page.locator("main#control-ui-main").evaluate((node) => node.scrollTop)).toBe(
          0,
        );
      },
    );
  });

  it("opens the exact active session when agent names are shared or missing", async () => {
    await suite.withPage(
      { locale: "en-US", viewport: { width: 1000, height: 720 }, serviceWorkers: "block" },
      async ({ page }) => {
        const agents = [
          { id: "ops-01", name: "Release desk" },
          { id: "edit-east", identity: { name: "Editor" } },
          { id: "edit-west", name: "Editor" },
          { id: "qa-04" },
        ];
        const labels = [
          "Review release notes",
          "Check the quickstart",
          "Review the changelog",
          "Run link checks",
        ];
        const active = agents.map(({ id }, i) => ({
          ...running,
          agentId: id,
          key: `agent:${id}:review`,
          sessionId: `session-${id}`,
          label: labels[i]!,
          updatedAt: at - i,
        }));
        const gateway = await installMockGateway(page, {
          sessions: active,
          methodResponses: {
            "agents.list": makeBootRoster({ agents: [{ id: "main" }, ...agents] }),
            "sessions.list": listing(active),
          },
        });
        await page.goto(suite.server.baseUrl + "activity");
        const tab = page.getByRole("tab", { name: "Current work", exact: true });
        await tab.waitFor();
        await gateway.waitForRequest("agents.list");
        const identityReads = await gateway.getRequests("agent.identity.get");
        await tab.click();
        const current = page.getByRole("region", { name: "Active sessions" });
        await gateway.waitForRequest("sessions.list", { match: { activeOnly: true } });
        const agentLabels = current.locator(".activity-current-work__agent");
        await expectCount(agentLabels).toBe(active.length);
        const expected = ["Release desk", "Editor (edit-east)", "Editor (edit-west)", "qa-04"];
        await expect
          .poll(() => agentLabels.allTextContents())
          .toEqual(expected.map((name) => `Agent: ${name}`));
        expect(await gateway.getRequests("agent.identity.get")).toEqual(identityReads);
        for (const [index, row] of active.entries()) {
          const link = current.getByRole("link", { name: `Agent: ${expected[index]}` });
          await link.click();
          await waitForControlUiRoute(page, {
            routeId: "chat",
            pathname: `/chat/${row.agentId}/review`,
          });
          await gateway.waitForRequest("sessions.messages.subscribe", { match: { key: row.key } });
          await page.goBack();
          await current.waitFor();
        }
      },
    );
  });

  it("loads running and queued sessions before events and refreshes current work on reconnect", async () => {
    await suite.withPage({ locale: "en-US", serviceWorkers: "block" }, async ({ page }) => {
      const { gateway, current, rows } = await openCurrentWork(page, {
        sessionKey: "main",
        sessions: [running, queued],
        methodResponses: { "sessions.list": listing([running, queued]) },
      });
      const entries = page.locator(".activity-entry");
      await showText(current, "Review release notes");
      await showText(current, "Queued");
      expect(await rows.count()).toBe(2);
      expect(await entries.count()).toBe(0);

      // Sidebar narration remains; Activity must not acquire full tool streams.
      for (const { params } of await gateway.getRequests("sessions.messages.subscribe")) {
        expect(params).toMatchObject({ mode: "narration" });
      }

      await gateway.setMethodResponse("sessions.list", listing([queued]));
      await gateway.emitGatewayEvent("sessions.changed", {
        ...finished(running),
        activeRunIds: [],
      });
      await expectCount(rows).toBe(1);
      await gateway.setOnline(false);
      await waitForControlUiGatewayReconnecting(page);
      expect(await current.getByText("Check documentation links", { exact: true }).count()).toBe(1);
      expect(await rows.count()).toBe(1);
      expect(
        await current.getByText("Reconnect to load active sessions.", { exact: true }).count(),
      ).toBe(0);
      await gateway.setMethodResponse("sessions.list", listing([]));
      const previousReads = await gateway.deferNext("sessions.list", { activeOnly: true });
      await gateway.setOnline(true);
      await gateway.waitForRequest("sessions.list", {
        after: previousReads,
        match: { activeOnly: true },
      });
      expect(await current.getByText("Check documentation links", { exact: true }).count()).toBe(1);
      await gateway.resolveDeferred("sessions.list", listing([]), { match: { activeOnly: true } });
      await showText(current, "No active sessions.");
      expect(await rows.count()).toBe(0);
      await page.clock.install();
      await pauseVirtualClock(page);
      await gateway.setMethodResponse("sessions.list", {
        __mockError: { code: "UNAVAILABLE", message: "Snapshot unavailable" },
      });
      await gateway.emitGatewayEvent("sessions.changed", { reason: "update" });
      // Cross the full refresh window and deliver its nested mock response timer.
      await page.clock.runFor(5_001);
      await showText(current, "Couldn’t load active sessions. Try again.");
      await page.clock.resume();
      await gateway.setMethodResponse("sessions.list", listing([]));
      await current.getByRole("button", { name: "Retry", exact: true }).click();
      await showText(current, "No active sessions.");
    });
  });

  it("reconciles completion during the first snapshot and keeps global navigation owner-specific", async () => {
    await suite.withPage({ locale: "en-US", serviceWorkers: "block" }, async ({ page }) => {
      const sessionRow = (agentId: string, kind = "global", literal = false) => ({
        ...running,
        key: literal ? `agent:${agentId}:${kind}` : kind,
        agentId,
        kind: literal ? running.kind : kind,
        label: literal ? `Literal ${kind} session` : `${agentId} ${kind} work`,
        sessionId: literal ? `literal-${kind}` : `${kind}-${agentId}`,
        activeRunIds: !literal && kind === "global" ? [`run-${agentId}`] : running.activeRunIds,
      });
      const mainGlobal = sessionRow("main");
      const workGlobal = sessionRow("work");
      const literal = sessionRow("work", "global", true);
      const unknown = ["main", "work"].map((agentId) => sessionRow(agentId, "unknown"));
      const literalUnknown = sessionRow("work", "unknown", true);
      const activeRows = [mainGlobal, workGlobal, literal, ...unknown, literalUnknown];
      const remainingRows = activeRows.filter((row) => row !== mainGlobal);
      const { gateway, current, rows } = await openCurrentWork(page, {
        sessionScope: "global",
        heldMethods: ["sessions.list"],
        sessions: activeRows,
        methodResponses: {
          "agents.list": makeBootRoster({
            scope: "global",
            agents: [{ id: "main" }, { id: "work" }],
          }),
          "sessions.list": {
            cases: [
              // Only the held first snapshot predates the completion event.
              { match: { activeOnly: true }, response: listing(remainingRows) },
              { match: { agentId: "work" }, response: listing([workGlobal, literal]) },
              { match: {}, response: listing([mainGlobal, literal]) },
            ],
          },
        },
      });
      const row = (key: string, agentId?: string) =>
        current.locator(
          `[data-session-key="${key}"]${agentId ? `[data-agent-id="${agentId}"]` : ""}`,
        );
      await showText(current, "Loading active sessions…");
      const currentRequests = (await gateway.getRequests("sessions.list", { activeOnly: true }))
        .length;
      await gateway.emitGatewayEvent("sessions.changed", finished(mainGlobal));
      await gateway.resolveDeferred("sessions.list", listing(activeRows));
      await expectCount(rows).toBe(5);
      // The completion fully reconciles this bounded snapshot; no catch-up RPC is needed.
      await expectAttribute(current, "aria-busy").toBe("false");
      expect(await gateway.getRequests("sessions.list", { activeOnly: true })).toHaveLength(
        currentRequests,
      );
      const work = row("global", "work");
      await showText(work, "work global work");
      expect(await work.getAttribute("href")).toBe("/chat/work");
      expect(await row("agent:work:global").getAttribute("href")).toBe("/chat/work/~key/global");
      expect(await row("global", "main").count()).toBe(0);
      expect(await rows.count()).toBe(5);
      expect(await row("unknown").count()).toBe(2);
      expect(await current.locator('a[data-session-key="unknown"]').count()).toBe(0);
      expect(
        await current.locator('a[data-session-key="agent:work:unknown"]').getAttribute("href"),
      ).toBe("/chat/work/unknown");
      expect(await page.locator(".activity-entry").count()).toBe(0);
      await work.click();
      await waitForControlUiRoute(page, { routeId: "chat", pathname: "/chat/work" });
      await gateway.waitForRequest("sessions.messages.subscribe", {
        match: { key: "agent:work:main", agentId: "work" },
      });
    });
  });
});
