import type { Page } from "playwright";
import { expect, it } from "vitest";
import type { MockGatewayControls } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiSessionRow as row } from "../test-helpers/control-ui-session-fixtures.ts";
import {
  controlUiSessionUrl,
  createSessionManagementE2eSuite,
  installMockGateway,
  waitForSessionRosterHydration,
} from "./session-management.test-support.ts";

const suite = createSessionManagementE2eSuite();
const rootRows =
  "aside.sidebar .sidebar-recent-session[data-session-key]:not(.sidebar-recent-session--child)";

type SessionFixture = ReturnType<typeof row>;

async function publishRow(gateway: MockGatewayControls, next: SessionFixture, reason: string) {
  await gateway.setSessionRow(next);
  await gateway.emitGatewayEvent("sessions.changed", {
    sessionKey: next.key,
    sessionId: next.sessionId,
    agentId: "main",
    reason,
    ts: next.updatedAt,
    session: next,
    ancestorSessions: [],
  });
}

const rootKeys = (page: Page) =>
  page
    .locator(rootRows)
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-session-key")));

suite.define(() => {
  it("applies live row updates: rename, reorder on activity, child session and archive", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 1400 }, locale: "en-US" },
      async ({ page }) => {
        const current = row("agent:main:chat:current", "Current chat", 1000);
        const parent = row("agent:main:chat:parent", "Parent chat", 900);
        const others = Array.from({ length: 12 }, (_, i) =>
          row(`agent:main:chat:row-${i}`, `Project chat ${i + 1}`, 800 - i),
        );
        await page.addInitScript(() => {
          localStorage.setItem("openclaw:sidebar:sessions:sort-mode", "updated");
        });
        const gateway = await installMockGateway(page, {
          sessionKey: current.key,
          sessions: [current, parent, ...others],
          historyMessages: [{ role: "assistant", content: "Ready for the next step." }],
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, current.key));
        await page.getByText("Ready for the next step.").waitFor();
        await waitForSessionRosterHydration(page);
        const sidebar = page.locator("aside.sidebar");
        const sessionRow = (key: string) => sidebar.locator(`[data-session-key="${key}"]`);
        await expect
          .poll(() => rootKeys(page))
          .toEqual([current, parent, ...others].map((r) => r.key));

        // Rename in place: same position, new label, no reorder.
        const renamed = { ...others[3]!, label: "Renamed live", displayName: "Renamed live" };
        await publishRow(gateway, renamed, "patch");
        await sessionRow(renamed.key).getByText("Renamed live", { exact: true }).waitFor();
        expect((await rootKeys(page)).indexOf(renamed.key)).toBe(5);

        await sessionRow(renamed.key).click({ button: "right" });
        await page
          .locator('openclaw-session-menu [role="menu"]')
          .first()
          .waitFor({ state: "visible" });
        const active = {
          ...others[9]!,
          label: "Active worker",
          displayName: "Active worker",
          updatedAt: 2000,
          lastActivityAt: 2000,
        };
        await publishRow(gateway, active, "run");
        await sessionRow(active.key).getByText("Active worker", { exact: true }).waitFor();
        expect((await rootKeys(page)).indexOf(renamed.key)).toBe(5);
        await page.keyboard.press("Escape");
        await expect.poll(async () => (await rootKeys(page))[0]).toBe(active.key);

        // A new child nests under its parent instead of appearing as a root.
        const child = row("agent:main:chat:child", "Child task", 950, {
          spawnedBy: parent.key,
          parentSessionKey: parent.key,
        });
        await publishRow(gateway, child, "create");
        await publishRow(gateway, { ...parent, childSessions: [child.key] }, "patch");
        const toggle = sidebar.locator(`[data-child-session-toggle="${parent.key}"]`);
        await toggle.waitFor();
        expect(await rootKeys(page)).not.toContain(child.key);
        await toggle.click();
        await sessionRow(child.key).getByText("Child task", { exact: true }).waitFor();
        expect(await rootKeys(page)).not.toContain(child.key);

        // Archive removes the row from the active list and keeps the rest in order.
        const archived = { ...others[0]!, archived: true, archivedAt: 2100, updatedAt: 2100 };
        await publishRow(gateway, archived, "patch");
        await sessionRow(archived.key).waitFor({ state: "detached" });
        // The incrementally updated sidebar holds the full updated-order projection of the final rows.
        // (A reload would reset the in-page mock to its initial fixtures, so the order is stated.)
        expect(await rootKeys(page)).toEqual(
          [active, current, parent, ...others.slice(1, 9), ...others.slice(10)].map((r) => r.key),
        );
      },
    );
  });
});
