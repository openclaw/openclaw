import { expect, it } from "vitest";
import type { CronJob } from "../api/types.ts";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
import { installMockGateway, waitForConfirmModal } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiSessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { cronListResponseFixture } from "../test-helpers/cron.ts";
import { pickerValue as readPickerValue } from "../test-helpers/select-picker-e2e.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";
import {
  cronJob,
  cronList,
  cronRuns,
  cronSidebarFeatureMethods,
  editAutomation,
  openAutomation,
  openAutomationActivity,
} from "./cron-fixtures.test-support.ts";
import { captureUiProof } from "./session-management.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI cron select values mocked Gateway E2E",
  startServerBeforeBrowser: true,
});

const gardenMessage = "Summarize the fictional garden inventory.";
function gardenJob(overrides: Partial<CronJob> = {}): CronJob {
  return cronJob("garden-keyboard", "Garden keyboard task", {
    configRevision: "garden-revision",
    schedule: { kind: "every", everyMs: 1_800_000 },
    sessionTarget: "isolated",
    wakeMode: "next-heartbeat",
    payload: { kind: "agentTurn", message: gardenMessage },
    ...overrides,
  });
}

function cronResponses(jobs: CronJob[], snapshotRevision: string, enabled = true, compact = true) {
  const list = cronList(jobs, snapshotRevision);
  return {
    "cron.list": compact ? cronListResponseFixture(list) : list,
    "cron.get": { cases: jobs.map((job) => ({ match: { id: job.id }, response: job })) },
    "cron.runs": cronRuns([]),
    "cron.status": { enabled, jobs: jobs.length, nextWakeAtMs: null },
  };
}

suite.define(() => {
  it("only detaches a linked job after confirming its saved revision", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const job = gardenJob({
        sessionKey: "agent:main:dashboard:garden",
        canMakeStandalone: true,
        delivery: { mode: "none" },
      });
      const saved = gardenJob({ configRevision: "detached", delivery: { mode: "none" } });
      const gateway = await installMockGateway(page, {
        featureMethods: cronSidebarFeatureMethods,
        methodResponses: { ...cronResponses([job], "linked"), "cron.update": saved },
      });
      await page.goto(suite.server.baseUrl + "automations");
      const draft = "Check the greenhouse before watering.";
      await editAutomation(page, job.id);
      const prompt = page.locator("#cron-payload-text");
      await prompt.fill(draft);
      await openAutomationActivity(page);
      await openAutomation(page, job.id);
      const more = page
        .locator(".cron-page")
        .getByRole("button", { name: "More actions for Garden keyboard task" });
      const action = page.getByRole("menuitem", { name: "Make standalone" });
      await more.click();
      await action.click();
      const notice = page.getByText(
        "To make this automation standalone, open Edit and save or discard your changes first.",
        { exact: true },
      );
      await notice.waitFor({ timeout: 3_000 });
      expect(await page.getByRole("dialog").count()).toBe(0);
      expect(await gateway.getRequests("cron.update")).toHaveLength(0);
      await page.locator('[data-test-id="cron-edit"]').click();
      expect(await prompt.inputValue()).toBe(draft);
      await page.locator('[data-test-id="cron-cancel"]').click();
      await notice.waitFor({ state: "hidden" });
      await more.click();
      await action.click();
      const modal = await waitForConfirmModal(page);
      await modal.getByRole("button", { name: "Cancel" }).click();
      await modal.waitFor({ state: "detached" });
      expect(await gateway.getRequests("cron.update")).toHaveLength(0);
      await more.click();
      await action.click();
      const confirm = await waitForConfirmModal(page);
      await gateway.setMethodResponse("cron.get", saved);
      await gateway.setMethodResponse("cron.list", cronResponses([saved], "detached")["cron.list"]);
      await confirm.getByRole("button", { name: "Make standalone" }).click();
      expect((await gateway.waitForRequest("cron.update")).params).toEqual({
        id: job.id,
        expectedConfigRevision: "garden-revision",
        patch: {},
        standalone: true,
      });
      await confirm.waitFor({ state: "detached" });
      await page.getByRole("heading", { name: job.name, exact: true }).waitFor();
      await more.click();
      await page.getByRole("menuitem", { name: "Clone" }).waitFor();
      expect(await action.count()).toBe(0);
    });
  });

  it("opts into standalone creation without a report chat or session key", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const gateway = await installMockGateway(page, {
        featureMethods: cronSidebarFeatureMethods,
        methodResponses: {
          ...cronResponses([gardenJob()], "initial"),
          "cron.add": { id: "new-garden" },
        },
      });
      await page.goto(suite.server.baseUrl + "automations");
      await page.locator('[data-test-id="cron-new-task"]').click();
      await page.locator("#cron-payload-text").fill(gardenMessage);
      const toggle = page
        .locator(".settings-row--toggle")
        .filter({ hasText: "Run independently of chats" });
      expect(await toggle.locator("input").isChecked()).toBe(false);
      await toggle.click();
      await page.locator('[data-test-id="cron-submit"]').click();
      const { params } = await gateway.waitForRequest("cron.add");
      expect(params).toMatchObject({
        standalone: true,
        sessionTarget: "isolated",
        delivery: { mode: "none" },
      });
      expect(params).not.toHaveProperty("sessionKey");
    });
  });

  it("shows a held conversation name without describing it or changing the saved target", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const key = "agent:main:dashboard:synthetic-garden-planning";
      const name = "Garden planning";
      const job = gardenJob({ sessionTarget: `session:${key}` });
      const notes = "Review the spring planting checklist.";
      const held = createControlUiSessionRow(key, name, Date.now());
      const other = createControlUiSessionRow(
        "agent:main:dashboard:synthetic-garden-notes",
        "Garden notes",
        Date.now(),
      );
      const gateway = await installMockGateway(page, {
        featureMethods: [...cronSidebarFeatureMethods, "sessions.describe"],
        sessions: [held, other],
        methodResponses: {
          ...cronResponses([job], "garden-target"),
          "cron.update": { ...job, name: "Garden handoff" },
          "cron.scratch.get": { scratch: null, currentRevision: 0, maxBytes: 262144 },
          "cron.scratch.set": {
            ok: true,
            scratch: { content: notes, revision: 1, updatedAtMs: 1 },
            currentRevision: 1,
            maxBytes: 262144,
          },
          "sessions.list": {
            cases: [
              { match: { limit: 50, includeDerivedTitles: true }, response: { sessions: [other] } },
              { response: { sessions: [held, other] } },
            ],
          },
          "sessions.describe": { session: null },
        },
      });
      await page.goto(suite.server.baseUrl + "cron");
      await expect
        .poll(() =>
          evaluateControlUiContext(
            page,
            ({ sessions }, targetKey) =>
              sessions.canonicalListReady &&
              sessions.state.result?.sessions.some((row) => row.key === targetKey),
            key,
          ),
        )
        .toBe(true);
      await editAutomation(page, job.id);
      const target = page.locator("#cron-session-target");
      await target.click();
      await page.getByRole("option", { name: "Garden notes", exact: true }).waitFor();
      const option = page.locator('[role="option"][aria-selected="true"]');
      expect(await option.getAttribute("data-value")).toBe(job.sessionTarget);
      await captureUiProof(suite, page, "automation-editor.png");
      await expect.poll(() => option.textContent(), { timeout: 3_000 }).toBe(name);
      await option.click();
      expect(await page.locator(".cron-detail-title").textContent()).toBe("Edit automation");
      expect(await page.locator("#cron-name").inputValue()).toBe(job.name);
      const scratch = page.locator("openclaw-cron-scratch-editor");
      await scratch.getByText("Automation scratch", { exact: true }).click();
      await scratch.getByRole("button", { name: "Load scratch" }).click();
      expect((await gateway.waitForRequest("cron.scratch.get")).params).toEqual({ id: job.id });
      await scratch.getByRole("textbox", { name: "Scratch content" }).fill(notes);
      await scratch.getByRole("button", { name: "Save scratch" }).click();
      expect((await gateway.waitForRequest("cron.scratch.set")).params).toEqual({
        id: job.id,
        content: notes,
        expectedRevision: 0,
      });
      await scratch.getByText("Scratch saved.", { exact: true }).waitFor();
      await page.locator("#cron-name").fill("Garden handoff");
      await page.locator('[data-test-id="cron-submit"]').click();
      const request = await gateway.waitForRequest("cron.update");
      expect(request.params).toMatchObject({
        id: job.id,
        patch: { name: "Garden handoff", sessionTarget: job.sessionTarget },
      });
      expect(await gateway.getRequests("sessions.describe")).toHaveLength(0);
      expect(
        await gateway.getRequests("sessions.list", { limit: 50, includeDerivedTitles: true }),
      ).toHaveLength(1);
    });
  });

  it("keeps Daily editable and saves hourly cadence without restricting manual runs", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const job = gardenJob({
        schedule: { kind: "cron", expr: "30 9 * * 1", tz: "America/New_York", staggerMs: 0 },
      });
      const gateway = await installMockGateway(page, {
        featureMethods: cronSidebarFeatureMethods,
        methodResponses: { ...cronResponses([job], "garden-schedule-list"), "cron.update": job },
      });
      await page.goto(`${suite.server.baseUrl}cron`);
      await editAutomation(page, job.id);

      const part = (name: string) => page.locator(`[data-test-id="cron-schedule-${name}"]`);
      const submit = page.locator('[data-test-id="cron-submit"]');
      const timeZone = page.locator("#cron-cron-tz");
      await part("frequency").click();
      await part("frequency-custom").click();
      await page.locator('[data-test-id="cron-advanced"]').click();
      await timeZone.fill("Mars/Phobos");
      await expect.poll(() => submit.isDisabled()).toBe(true);
      await part("frequency").click();
      await part("frequency-daily").click();
      await expect.poll(() => part("frequency").textContent()).toContain("Daily");
      await page.locator(".cron-form-status__link").filter({ hasText: "Time zone:" }).click();
      expect(await timeZone.evaluate((element) => document.activeElement === element)).toBe(true);
      await timeZone.fill("America/Toronto");
      await expect.poll(() => submit.isDisabled()).toBe(false);

      await part("days").click();
      await part("day-5").click();
      await part("day-1").click();
      expect(await part("day-5").getAttribute("aria-pressed")).toBe("true");
      expect(await part("frequency").textContent()).toContain("Daily");
      await page.keyboard.press("Escape");

      await part("frequency").click();
      await part("frequency-hourly").click();
      await part("hours").click();
      await part("between").click();
      const from = part("from");
      expect(await from.locator('option[value="17"]').count()).toBe(0);
      await from.selectOption("8");
      await part("until").selectOption("22");
      await page.keyboard.press("Escape");

      await page.locator('[data-test-id="cron-submit"]').click();
      const { params } = await gateway.waitForRequest("cron.update");
      expect(params).toMatchObject({
        id: job.id,
        patch: {
          schedule: { kind: "cron", expr: "0 8-22 * * 5", tz: "America/Toronto", staggerMs: 0 },
        },
      });
      expect(params).not.toHaveProperty("patch.activeHours");
    });
  });

  it("requires an explicit delivery choice before saving an unrepaired job", async () => {
    await suite.withPage(
      { locale: "en-US", serviceWorkers: "block", viewport: { width: 1280, height: 1000 } },
      async ({ page }) => {
        const job = gardenJob({
          id: "garden-legacy-delivery",
          name: "Garden summary",
          configRevision: "garden-legacy-revision",
          delivery: { mode: "announce", channel: "telegram", to: "garden-room" },
        });
        Reflect.deleteProperty(job.delivery!, "mode");
        const gateway = await installMockGateway(page, {
          featureMethods: cronSidebarFeatureMethods,
          methodResponses: {
            ...cronResponses([job], "garden-legacy-list"),
            "cron.update": {
              ...job,
              name: "Renamed garden summary",
              configRevision: "garden-corrected-revision",
              delivery: { mode: "none" },
            },
          },
        });
        await page.goto(`${suite.server.baseUrl}cron`);
        await editAutomation(page, job.id);
        await page.locator("#cron-name").fill("Renamed garden summary");
        const recovery = "Choose where to send results, or select “Don’t send”.";
        await page
          .locator(".cron-form-status")
          .getByRole("button", { name: `Send results: ${recovery}`, exact: true })
          .click();
        const mode = page.locator("#cron-delivery-mode");
        expect(await mode.evaluate((element) => document.activeElement === element)).toBe(true);
        await page.evaluate(() => document.fonts.ready);
        expect(
          await readPickerValue(page.locator("openclaw-select-picker:has(#cron-delivery-mode)")),
        ).toBe("");
        expect(await mode.getAttribute("aria-invalid")).toBe("true");
        expect(await page.locator("#cron-error-deliveryMode").textContent()).toBe(recovery);
        expect(await page.locator('[data-test-id="cron-submit"]').isDisabled()).toBe(true);
        expect(await gateway.getRequests("cron.update")).toHaveLength(0);

        await mode.click();
        await page.getByRole("option", { name: "Don’t send", exact: true }).click();
        await expect
          .poll(() => page.locator('[data-test-id="cron-submit"]').isDisabled())
          .toBe(false);
        await page.locator('[data-test-id="cron-submit"]').click();
        const request = await gateway.waitForRequest("cron.update");
        expect(request.params).toMatchObject({
          id: job.id,
          expectedConfigRevision: "garden-legacy-revision",
          patch: { name: "Renamed garden summary", delivery: { mode: "none" } },
        });
        expect(await gateway.getRequests("cron.update")).toHaveLength(1);
      },
    );
  });

  it("keeps a saved Custom expression editable when it becomes a simple schedule", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const job = gardenJob({
        id: "garden-custom",
        schedule: { kind: "cron", expr: "*/15 * * * *", tz: "America/New_York" },
      });
      const gateway = await installMockGateway(page, {
        featureMethods: cronSidebarFeatureMethods,
        methodResponses: {
          ...cronResponses([job], "garden-custom-list"),
          "cron.update": { ...job, schedule: { ...job.schedule, expr: "30 9 * * 1-5" } },
        },
      });
      await page.goto(suite.server.baseUrl + "cron");
      await editAutomation(page, job.id);
      const expression = page.locator("#cron-cron-expr");
      expect(await expression.inputValue()).toBe("*/15 * * * *");
      await expression.fill("30 9 * * 1-5");
      expect(await expression.isVisible()).toBe(true);
      expect(await expression.evaluate((element) => document.activeElement === element)).toBe(true);
      await page.locator('[data-test-id="cron-submit"]').click();
      const request = await gateway.waitForRequest("cron.update");
      expect(request.params).toMatchObject({
        id: job.id,
        patch: { schedule: { kind: "cron", expr: "30 9 * * 1-5", tz: "America/New_York" } },
      });
    });
  });

  it("shows the authoritative defaults in the create-form selects", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      await installMockGateway(page, {
        featureMethods: cronSidebarFeatureMethods,
        methodResponses: cronResponses([gardenJob()], "cron-select-values-fixture", true, false),
      });

      const response = await page.goto(`${suite.server.baseUrl}cron`);
      expect(response?.status()).toBe(200);
      await openAutomationActivity(page);
      const sortMenu = page.locator(".cron-filter-dropdown__details", {
        has: page.locator(".cron-run-sort"),
      });
      const sort = page.getByRole("button", { name: "Sort Newest first", exact: true });
      await sort.waitFor({ state: "visible" });
      await sort.click();
      await sortMenu.locator('[data-value="asc"]').click();
      await page.getByRole("button", { name: "Sort Oldest first", exact: true }).waitFor();
      const newAutomation = page.locator(".sidebar-automations__new");
      await newAutomation.click();
      await page.locator("#cron-payload-text").waitFor({ state: "visible" });
      await openAutomationActivity(page);
      await page.getByRole("button", { name: "Sort Oldest first", exact: true }).waitFor();
      expect(await sortMenu.locator('[data-value="asc"]').getAttribute("aria-current")).toBe(
        "true",
      );
      await newAutomation.click();

      const pickerValue = (selector: string) =>
        readPickerValue(page.locator(`openclaw-select-picker:has(${selector})`));
      await page.locator("details.cron-advanced > summary").click();
      const action = page.locator("#cron-payload-kind");
      await action.waitFor({ state: "visible" });
      expect(await pickerValue("#cron-payload-kind")).toBe("agentTurn");
      expect(await pickerValue("#cron-session-target")).toBe("isolated");
      const unit = page.locator("openclaw-select-picker").filter({
        has: page.getByRole("button", { name: /^Unit: /u }),
      });
      expect(await readPickerValue(unit)).toBe("minutes");
      expect(await pickerValue("#cron-delivery-mode")).toBe("none");
      expect(await page.locator("#cron-delivery-channel").count()).toBe(0);

      await action.click();
      await page.getByRole("option", { name: "Post to main session", exact: true }).click();
      await expect.poll(() => pickerValue("#cron-payload-kind")).toBe("systemEvent");
      await expect.poll(() => pickerValue("#cron-session-target")).toBe("main");
      await expect
        .poll(() =>
          page
            .getByText(
              "Main adds the task to the agent’s main session. Isolated starts a reply in a separate session.",
              { exact: true },
            )
            .isVisible(),
        )
        .toBe(true);

      const target = page.locator("#cron-session-target");
      await target.click();
      await page.getByRole("option", { name: "Its own session", exact: true }).click();
      await expect.poll(() => pickerValue("#cron-session-target")).toBe("isolated");
      await expect.poll(() => pickerValue("#cron-payload-kind")).toBe("agentTurn");
    });
  });
});
