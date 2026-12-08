import { writeFile } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Page } from "playwright";
import { expect, it, onTestFinished } from "vitest";
import { SIDEBAR_SESSION_ROSTER_LIMIT } from "../../../src/shared/session-list-limits.ts";
import { makeBootRoster } from "../app/bootstrap.test-support.ts";
import { takeControlUiViewportScreenshot } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { installMockGateway, pauseVirtualClock } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { expectCount } from "./session-page.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Control UI session-list event scope" });
const captureUiProof = process.env.OPENCLAW_CAPTURE_UI_PROOF === "1";

async function openSessionFilters(page: Page) {
  await page.getByRole("button", { name: "Filters" }).click();
  const popover = page.locator(".sessions-filter-popover:popover-open");
  await popover.waitFor();
  // Updated within and Limit sit under More.
  const more = popover.locator(".sessions-filter-popover__more");
  if (!(await more.evaluate((details) => (details as HTMLDetailsElement).open))) {
    await more.locator("summary").click();
  }
}

async function newPage(recordVideo = false) {
  const context = await suite.browser.newContext({
    viewport: { height: 800, width: 1200 },
    ...(recordVideo ? { recordVideo: { dir: suite.artifactDir } } : {}),
  });
  onTestFinished(() => context.close().catch(() => {}));
  return context.newPage();
}
type SessionListFixtureRow = ReturnType<typeof row> & { archived?: boolean };
function sessionList(sessions: SessionListFixtureRow[], ts = 1) {
  return {
    count: sessions.length,
    defaults: { contextTokens: null, model: null, modelProvider: null },
    path: "",
    sessions,
    ts,
  };
}
function row(key: string, label: string, updatedAt = 1) {
  return { key, label, updatedAt, kind: "direct" };
}
type Gateway = Awaited<ReturnType<typeof installMockGateway>>;
function scopedParams(
  requests: Awaited<ReturnType<Gateway["getRequests"]>>,
  includeUnknown: boolean,
) {
  return requests.find(
    ({ params }) =>
      (params as { includeUnknown?: unknown } | undefined)?.includeUnknown === includeUnknown,
  )?.params;
}
async function lastParams(gateway: Gateway) {
  return (await gateway.getRequests("sessions.list")).at(-1)?.params as
    | Record<string, unknown>
    | undefined;
}
async function waitForList(gateway: Gateway, previousCount: number) {
  await expect
    .poll(async () => (await gateway.getRequests("sessions.list")).length)
    .toBeGreaterThan(previousCount);
}
const allAgentsQuery = {
  configuredAgentsOnly: true,
  excludeDock: true,
  ifRowsRevision: "",
  includeDerivedTitles: true,
  includeGlobal: true,
  includeUnknown: false,
  limit: 50,
  rowMode: "compact",
  source: "sessions-page",
};
suite.define(() => {
  it("refetches instead of showing a row excluded by configured-agent filtering", async () => {
    const visibleLabel = "Visible configured session";
    const hiddenLabel = "Hidden unconfigured session";
    const page = await newPage();
    const gateway = await installMockGateway(page, {
      sessionKey: "unknown",
      methodResponses: {
        "agents.list": makeBootRoster({ agents: [{ id: "main" }, { id: "writer" }] }),
        "sessions.list": sessionList([row("agent:main:visible", visibleLabel)]),
      },
    });

    await page.goto(`${suite.server?.baseUrl ?? ""}sessions`);
    const visibleRow = page.getByText(visibleLabel, { exact: true }).first();
    await visibleRow.waitFor({ timeout: 10_000 });
    // An agent-scoped list can ignore another agent; this query must exercise
    // the Gateway's configured-agent membership filter across all agents.
    const pageScope = page.locator(".agent-scope-control openclaw-agent-select");
    await pageScope.locator(".agent-select__trigger").click();
    await pageScope
      .locator(".agent-select__option[data-agent-option]")
      .filter({ hasText: "All agents" })
      .evaluate((item) => (item as HTMLElement).click());
    await expect
      .poll(async () =>
        (await gateway.getRequests("sessions.list")).map((request) => request.params),
      )
      .toContainEqual({ ...allAgentsQuery, ifRowsRevision: "" });
    await gateway.deferNext("sessions.list", { ...allAgentsQuery, ifRowsRevision: "" });
    const requestsBeforeEvent = await gateway.getRequests("sessions.list");

    await page.clock.install();
    await pauseVirtualClock(page);
    await gateway.emitGatewayEvent("sessions.changed", {
      sessionKey: "agent:local:hidden",
      reason: "create",
      key: "agent:local:hidden",
      kind: "direct",
      label: hiddenLabel,
      updatedAt: 2,
      archived: false,
    });

    // Cross the full event window while keeping the response explicitly deferred.
    await page.clock.runFor(5_000);
    await waitForList(gateway, requestsBeforeEvent.length);
    expect((await gateway.getRequests("sessions.list")).at(-1)?.params).toEqual({
      ...allAgentsQuery,
      ifRowsRevision: "",
    });
    expect(await page.getByText(hiddenLabel, { exact: true }).count()).toBe(0);
    await page.clock.resume();
    await gateway.resolveDeferred(
      "sessions.list",
      sessionList([row("agent:main:visible", visibleLabel, 3)], 3),
    );
    await visibleRow.waitFor();
    expect(await page.getByText(hiddenLabel, { exact: true }).count()).toBe(0);
  });

  it("keeps the Sessions page query stable when the startup roster completes", async () => {
    const visibleLabel = "Visible page-owned session";
    const pageQueryParams = { ...allAgentsQuery, agentId: "main", ifRowsRevision: "" };
    const visibleResponse = sessionList([row("agent:main:page-owned", visibleLabel)]);
    const page = await newPage(captureUiProof);
    const gateway = await installMockGateway(page, {
      deferredRequests: [{ method: "sessions.list", match: { source: "sidebar" } }],
      sessionKey: "agent:main:main",
      methodResponses: {
        "sessions.list": {
          cases: [
            { match: pageQueryParams, response: visibleResponse },
            { response: sessionList([]) },
          ],
        },
      },
    });
    const exactPageQueries = async () =>
      (await gateway.getRequests("sessions.list")).filter(({ params }) =>
        isDeepStrictEqual(params, pageQueryParams),
      );
    const capture = async (stage: string) => {
      if (!captureUiProof) {
        return;
      }
      await writeFile(
        path.join(suite.artifactDir, `${stage}.png`),
        await takeControlUiViewportScreenshot(page, page.locator(".shell"), [visibleRow]),
      );
      await writeFile(
        path.join(suite.artifactDir, `${stage}.json`),
        JSON.stringify(await gateway.getRequests("sessions.list"), null, 2),
      );
    };

    await page.goto(`${suite.server.baseUrl}sessions`);
    const visibleRow = page.getByText(visibleLabel, { exact: true }).first();
    await visibleRow.waitFor({ timeout: 10_000 });
    await capture("before-startup-roster");

    const startupAndPageRequests = await gateway.getRequests("sessions.list");
    expect(startupAndPageRequests.map(({ params }) => params)).toContainEqual({
      agentId: "main",
      configuredAgentsOnly: true,
      excludeDock: true,
      includeGlobal: true,
      includeDerivedTitles: true,
      includeLastMessage: true,
      includeUnknown: true,
      limit: SIDEBAR_SESSION_ROSTER_LIMIT,
      rowMode: "sidebar",
      source: "sidebar",
    });
    expect
      .soft((await exactPageQueries()).map((request) => request.params))
      .toEqual([pageQueryParams]);

    await gateway.resolveDeferred("sessions.list", visibleResponse);
    await visibleRow.waitFor();
    await capture("after-startup-roster");

    await page
      .locator('.sidebar-recent-session[data-session-key="agent:main:page-owned"]')
      .getByText(visibleLabel, { exact: true })
      .waitFor();
    expect(await exactPageQueries()).toHaveLength(1);
  });

  it("clears a no-match search without leaving Archived", async () => {
    const sessionLabel = "December inventory checklist";
    const query = "warehouse returns";
    const archivedPageQuery = { source: "sessions-page", archived: true };
    const page = await newPage();
    const gateway = await installMockGateway(page, {
      methodResponses: {
        "sessions.list": {
          cases: [
            { match: { ...archivedPageQuery, search: query }, response: sessionList([]) },
            {
              match: archivedPageQuery,
              response: sessionList([
                { ...row("agent:main:inventory-checklist", sessionLabel), archived: true },
              ]),
            },
            { response: sessionList([]) },
          ],
        },
      },
    });

    const lastPageQuery = async () =>
      (await gateway.getRequests("sessions.list"))
        .map(({ params }) => params as Record<string, unknown> | undefined)
        .findLast((params) => params?.source === "sessions-page");

    await page.goto(`${suite.server.baseUrl}sessions?status=archived`);
    const sessionsPage = page.locator("openclaw-sessions-page");
    const archivedRow = sessionsPage.getByText(sessionLabel, { exact: true });
    await archivedRow.waitFor();
    const search = sessionsPage.getByRole("searchbox", { name: "Search sessions…" });
    await search.fill(query);
    await expect.poll(lastPageQuery).toMatchObject({ ...archivedPageQuery, search: query });
    await sessionsPage.getByText("No sessions match your filters.", { exact: true }).waitFor();
    const reset = sessionsPage.getByRole("button", { name: "Clear filters", exact: true });
    expect(await reset.count()).toBe(1);
    await reset.click();

    await archivedRow.waitFor();
    const resetParams = await lastPageQuery();
    expect(resetParams).toMatchObject(archivedPageQuery);
    expect(resetParams).not.toHaveProperty("search");
    expect(new URL(page.url()).search).toBe("?status=archived");
    expect(await search.inputValue()).toBe("");
  });

  it("omits the filter reset when Archived is genuinely empty", async () => {
    const page = await newPage();
    await installMockGateway(page, { methodResponses: { "sessions.list": sessionList([]) } });
    await page.goto(`${suite.server.baseUrl}sessions?status=archived`);
    const emptyState = page.locator(".sessions-empty");
    await emptyState.getByText("No archived sessions.", { exact: true }).waitFor();
    await expectCount(emptyState.getByRole("button"), 0);
  });

  it("keeps older Gateway sessions consistent between the sidebar and Sessions page", async () => {
    const sessionKey = "agent:main:older-stored";
    const sessionLabel = "Older stored session";
    const populatedResponse = sessionList([row(sessionKey, sessionLabel)]);
    const page = await newPage();
    const gateway = await installMockGateway(page, {
      sessionKey: "agent:main:main",
      methodResponses: {
        "sessions.list": {
          cases: [
            { match: { activeMinutes: 60 }, response: sessionList([], 2) },
            { response: populatedResponse },
          ],
        },
      },
    });

    await page.goto(`${suite.server?.baseUrl ?? ""}chat`);
    const sidebarRow = page.locator(`.sidebar-recent-session[data-session-key="${sessionKey}"]`);
    await sidebarRow.getByText(sessionLabel, { exact: true }).waitFor({ timeout: 10_000 });
    const sidebarRequests = await gateway.getRequests("sessions.list");
    const sidebarParams = scopedParams(sidebarRequests, true);
    expect(sidebarParams).toMatchObject({ limit: SIDEBAR_SESSION_ROSTER_LIMIT });
    expect(sidebarParams).not.toHaveProperty("activeMinutes");

    await page.goto(`${suite.server?.baseUrl ?? ""}sessions`);
    const sessionsPage = page.locator("openclaw-sessions-page");
    await sessionsPage.getByText(sessionLabel, { exact: true }).waitFor({ timeout: 10_000 });
    const initialPageRequests = await gateway.getRequests("sessions.list");
    const initialPageParams = scopedParams(initialPageRequests, false);
    expect(initialPageParams).toMatchObject({ limit: 50 });
    expect(initialPageParams).not.toHaveProperty("activeMinutes");

    await openSessionFilters(page);
    const activeMinutes = sessionsPage.getByLabel("Updated within");
    const limit = sessionsPage.getByLabel("Limit");
    await expect.poll(() => activeMinutes.inputValue()).toBe("");
    await expect.poll(() => limit.inputValue()).toBe("50");

    let requestCount = initialPageRequests.length;
    await activeMinutes.fill("60");
    await waitForList(gateway, requestCount);
    const filteredParams = await lastParams(gateway);
    expect(filteredParams).toMatchObject({ activeMinutes: 60, limit: 50 });
    await expectCount(sessionsPage.getByText(sessionLabel, { exact: true }), 0);

    requestCount = (await gateway.getRequests("sessions.list")).length;
    // The open popover covers the empty state; dismiss it like a user would.
    await page.keyboard.press("Escape");
    await page.locator(".sessions-filter-popover:popover-open").waitFor({ state: "detached" });
    await sessionsPage.getByRole("button", { name: "Clear filters", exact: true }).click();
    await waitForList(gateway, requestCount);
    await sessionsPage.getByText(sessionLabel, { exact: true }).waitFor();
    const resetParams = await lastParams(gateway);
    expect(resetParams).toMatchObject({ includeUnknown: false, limit: 50 });
    expect(resetParams).not.toHaveProperty("activeMinutes");
    await openSessionFilters(page);
    await expect.poll(() => activeMinutes.inputValue()).toBe("");
    await expect.poll(() => limit.inputValue()).toBe("50");
  });
});
