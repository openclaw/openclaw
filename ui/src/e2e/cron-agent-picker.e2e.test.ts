import type { Page } from "playwright";
import { expect, it } from "vitest";
import type { CronJob } from "../api/types.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { cronListResponseFixture } from "../test-helpers/cron.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";
import {
  cronJob,
  cronList,
  cronRuns,
  cronSidebarFeatureMethods,
} from "./cron-fixtures.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI automation agent picker",
  startServerBeforeBrowser: true,
});

const gardenKey = "agent:main:dashboard:garden";
const writerKey = "agent:writer:dashboard:editorial";
const roster = [
  { id: "main", name: "Clawd" },
  { id: "writer", name: "Writer" },
];
const retired = cronJob("retired-owner", "Retired owner digest", {
  agentId: "retired-bot",
  configRevision: "retired-revision",
  sessionTarget: "isolated",
  payload: { kind: "agentTurn", message: "Summarize the fictional week." },
});

function installGateway(page: Page, agents = roster, jobs: CronJob[] = [retired]) {
  return installMockGateway(page, {
    sessions: [
      { key: gardenKey, label: "Garden planning", kind: "direct" },
      { key: "agent:main:dashboard:other", displayName: "Garden planning", kind: "direct" },
      { key: writerKey, label: "Editorial calendar", kind: "direct" },
    ],
    featureMethods: cronSidebarFeatureMethods,
    methodResponses: {
      "config.get": {
        config: { cron: { agents: { writer: { delivery: { channel: "telegram", to: "team" } } } } },
      },
      "agents.list": {
        agents,
        defaultId: "main",
        selectionRequired: false,
        mainKey: "main",
        scope: "per-sender",
      },
      "cron.list": cronListResponseFixture(cronList(jobs, "agent-picker-list")),
      "cron.get": { cases: jobs.map((job) => ({ match: { id: job.id }, response: job })) },
      "cron.runs": cronRuns([]),
      "cron.status": { enabled: true, jobs: jobs.length, nextWakeAtMs: null },
      "cron.add": { ...retired, id: "created" },
      "cron.update": { ...retired, agentId: undefined },
    },
  });
}

const agentPicker = (page: Page) => page.locator(".cron-editor-placement openclaw-agent-select");

async function chooseAgent(page: Page, name: string) {
  await agentPicker(page).locator(".agent-select__trigger").click();
  await page.getByRole("option", { name, exact: true }).click();
}

suite.define(() => {
  it("creates an automation for the agent picked from the roster", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const gateway = await installGateway(page);
      await page.goto(`${suite.server.baseUrl}cron?new`);
      await page.locator("#cron-payload-text").fill("Summarize the fictional garden inventory.");
      await chooseAgent(page, "Default");
      await page.getByRole("button", { name: /^Report to:/ }).click();
      await page.getByRole("option").filter({ hasText: gardenKey }).click();
      await chooseAgent(page, "Clawd");
      await page.getByRole("button", { name: "Report to: Garden planning", exact: true }).waitFor();
      await chooseAgent(page, "Writer");
      await expect.poll(() => page.getByRole("button", { name: /^Report to:/ }).count()).toBe(0);
      await page.locator("#cron-session-target").click();
      await page
        .getByRole("option", { name: "Its own session with recent chat", exact: true })
        .click();
      expect(await page.locator('[data-test-id="cron-submit"]').isDisabled()).toBe(true);
      await page.locator("#cron-recent-chat-source").click();
      await page.getByRole("option", { name: "Editorial calendar", exact: true }).click();
      await chooseAgent(page, "Default");
      expect(await page.locator('[data-test-id="cron-submit"]').isDisabled()).toBe(true);
      await chooseAgent(page, "Writer");
      await page.locator("#cron-recent-chat-source").click();
      await page.getByRole("option", { name: "Editorial calendar", exact: true }).click();
      await page.locator('[data-test-id="cron-submit"]').click();
      expect((await gateway.waitForRequest("cron.add")).params).toMatchObject({
        agentId: "writer",
        sessionTarget: "current",
        sessionKey: writerKey,
        delivery: { mode: "none" },
      });
    });
  });

  it("shows a stored agent missing from the roster and clears it with Default", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const gateway = await installGateway(page);
      // The sidebar lists the selected agent's automations, so open this one by its address.
      await page.goto(`${suite.server.baseUrl}cron?job=${retired.id}`);
      await page.locator('[data-test-id="cron-edit"]').click();
      const trigger = agentPicker(page).locator(".agent-select__trigger");
      await expect
        .poll(() => trigger.getAttribute("aria-label"))
        .toBe("Agent: retired-bot, Not found");
      await chooseAgent(page, "Default");
      await page.locator('[data-test-id="cron-submit"]').click();
      expect((await gateway.waitForRequest("cron.update")).params).toMatchObject({
        id: retired.id,
        patch: { agentId: null },
      });
    });
  });

  it("lets an editor clear an explicit agent when the roster has one selectable agent", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const pinned = { ...retired, id: "pinned-owner", agentId: "main" };
      const gateway = await installGateway(page, roster.slice(0, 1), [pinned]);
      await page.goto(`${suite.server.baseUrl}cron?job=${pinned.id}`);
      await page.locator('[data-test-id="cron-edit"]').click();
      await chooseAgent(page, "Default");
      await page.locator('[data-test-id="cron-submit"]').click();
      expect((await gateway.waitForRequest("cron.update")).params).toMatchObject({
        id: pinned.id,
        patch: { agentId: null },
      });
    });
  });

  it("sends an isolated task’s results to the conversation picked by name", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      const gateway = await installGateway(page, roster.slice(0, 1));
      await page.goto(`${suite.server.baseUrl}cron?new`);
      await page.waitForFunction(() => window.openclawControlUi?.snapshot().rosterReady === true);
      await page.locator("#cron-payload-text").fill("Check the planting calendar.");
      expect(await agentPicker(page).count()).toBe(0);
      await page.locator("#cron-session-target").click();
      await page
        .getByRole("option", { name: "Its own session with recent chat", exact: true })
        .click();
      await page.locator("#cron-recent-chat-source").click();
      await page.getByRole("option").filter({ hasText: gardenKey }).click();
      expect(
        await page
          .locator(".cron-editor-placement")
          .evaluate((card) => card.scrollWidth <= card.clientWidth),
      ).toBe(true);
      await page.locator("#cron-session-target").click();
      await page.getByRole("option", { name: "Its own session", exact: true }).click();
      expect(await page.locator("#cron-session-key").inputValue()).toBe("");
      await page.getByRole("button", { name: /^Report to:/ }).click();
      await page
        .getByRole("option")
        .filter({ hasText: "Garden planning" })
        .filter({ hasText: gardenKey })
        .click();
      await page.locator('[data-test-id="cron-submit"]').click();
      expect((await gateway.waitForRequest("cron.add")).params).toMatchObject({
        sessionTarget: "isolated",
        sessionKey: gardenKey,
        delivery: { mode: "announce" },
      });
    });
  });
});
