import { DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS } from "@openclaw/gateway-client/browser";
import type { SessionsStorageStatusResult } from "@openclaw/gateway-protocol";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { sessionStorageStatus } from "../pages/config/session-storage.test-support.ts";
import { installMockGateway, type MockGatewayRequest } from "../test-helpers/control-ui-e2e.ts";
import { configSnapshot } from "./config-composer-fixtures.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Session storage settings",
  startServerBeforeBrowser: true,
});
const route = "settings/ai-agents?section=session";
const storage: SessionsStorageStatusResult = sessionStorageStatus([
  {
    agentId: "main",
    storePath: "/synthetic/main/agent.sqlite",
    hotTranscripts: 240,
    coldTranscripts: 760,
    databaseBytes: 734003200,
    walBytes: 10485760,
    archiveBytes: 125829120,
    embeddedArchiveBytes: 10485760,
  },
  {
    agentId: "research",
    storePath: "/synthetic/research/agent.sqlite",
    hotTranscripts: 60,
    coldTranscripts: 140,
    databaseBytes: 314572800,
    walBytes: 0,
    archiveBytes: 41943040,
    embeddedArchiveBytes: 0,
  },
]);
function snapshot(enabled = false, afterDays = 30, hash = "storage-e2e") {
  const config = { session: { maintenance: { coldStorage: { enabled, afterDays } } } };
  return { ...configSnapshot(config, hash), appliedConfigHash: hash };
}
function submittedConfig(request: MockGatewayRequest): unknown {
  const raw = asNullableRecord(request.params)?.raw;
  if (typeof raw !== "string") {
    throw new Error("Expected a serialized config write");
  }
  return JSON.parse(raw);
}
const maintenanceStatus = (maintenance: Partial<SessionsStorageStatusResult["maintenance"]>) => ({
  ...storage,
  maintenance: { ...storage.maintenance, ...maintenance },
});
const row = (page: Page, title: string) =>
  page
    .locator("div.settings-row")
    .filter({ has: page.locator(".settings-row__title").getByText(title, { exact: true }) });
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const ageInput = (page: Page) => page.getByRole("spinbutton", { name: "Archive after (days)" });
const archiveSwitch = (page: Page) => page.getByRole("switch", { name: /Archive older chats/ });
const expectRow = (page: Page, title: string, text: string) =>
  expect.poll(() => row(page, title).textContent()).toContain(text);
async function openStorage(page: Page, options: Parameters<typeof installMockGateway>[1] = {}) {
  const gateway = await installMockGateway(page, {
    ...options,
    methodResponses: {
      "config.get": snapshot(),
      "config.schema": { schema: { type: "object" }, uiHints: {} },
      "sessions.storage.status": storage,
      ...options.methodResponses,
    },
  });
  await page.goto(`${suite.server.baseUrl}${route}`);
  return gateway;
}

suite.define(() => {
  it("shows warn-mode maintenance limits in Session Storage", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const warning =
        "main: 8,000 unarchived sessions / cap 5000 (3000 over). Enforce archives or removes eligible sessions.";
      await openStorage(page, {
        methodResponses: {
          "sessions.storage.status": { ...storage, sessionMaintenanceWarnings: [warning] },
        },
      });
      await expectRow(page, "Session maintenance limits", warning);
    });
  });

  it("keeps keyboard focus for retrying a refused location check", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const method = "storage.locations.probe";
      const names = ["harness-archive-amber", "harness-archive-violet"] as const;
      const amber = button(page, `Check ${names[0]}`);
      const violet = button(page, `Check ${names[1]}`);
      const gateway = await openStorage(page, {
        methodResponses: {
          "backup.status": {
            targets: [],
            schedules: [],
            locations: names.map((name) => ({ name, provider: "filesystem", encrypted: true })),
          },
        },
      });
      await amber.waitFor();
      await amber.focus();
      await page.keyboard.press("Tab");
      expect(await violet.evaluate((element) => element === document.activeElement)).toBe(true);

      const first = await gateway.deferNext(method);
      await page.keyboard.press("Enter");
      expect((await gateway.waitForRequest(method, { after: first })).params).toEqual({
        name: names[1],
      });
      await expect.poll(() => violet.textContent()).toBe("Checking…");
      await page.evaluate(
        () =>
          new Promise<void>((done) => {
            requestAnimationFrame(() => requestAnimationFrame(() => done()));
          }),
      );
      await page.keyboard.press("Enter");
      await page.keyboard.press("Space");
      expect(await gateway.getRequests(method)).toHaveLength(1);
      await gateway.rejectDeferred(method, { code: "UNAVAILABLE", message: "Violet unavailable" });
      await expectRow(page, names[1], "Violet unavailable");
      expect(await violet.evaluate((element) => element === document.activeElement)).toBe(true);

      const retry = await gateway.deferNext(method);
      await page.keyboard.press("Enter");
      expect((await gateway.waitForRequest(method, { after: retry })).params).toEqual({
        name: names[1],
      });
      await expect.poll(() => violet.textContent()).toBe("Checking…");
      await page.keyboard.press("Shift+Tab");
      await gateway.setMethodResponse(method, { state: "ok", message: "Amber ready" });
      await page.keyboard.press("Enter");
      await expectRow(page, names[0], "Amber ready");
      expect(await violet.textContent()).toBe("Checking…");
      await gateway.resolveDeferred(method, { state: "ok", message: "Violet ready" });
      await expectRow(page, names[1], "Violet ready");
      expect(await amber.evaluate((element) => element === document.activeElement)).toBe(true);
      expect((await gateway.getRequests(method)).map(({ params }) => params)).toEqual([
        { name: names[1] },
        { name: names[1] },
        { name: names[0] },
      ]);
    });
  });

  it("shows one archive policy alongside advanced detachment settings", async () => {
    const { buildConfigSchemaCore } = await import("../../../src/config/schema.ts");
    await suite.withPage({}, async ({ page }) => {
      await openStorage(page, {
        methodResponses: {
          "config.get": configSnapshot({}, "default-storage"),
          "config.schema": buildConfigSchemaCore(),
        },
      });
      await page.getByText("Advanced session settings", { exact: true }).click();
      await page.getByText("Maintenance", { exact: true }).click();
      await page.getByText("Chat cold storage", { exact: true }).click();
      await page.getByRole("spinbutton", { name: "Detach archived chats after days" }).waitFor();
      expect(await archiveSwitch(page).isChecked()).toBe(true);
      expect(await ageInput(page).inputValue()).toBe("30");
      for (const key of ["enabled", "afterDays"]) {
        expect(await page.locator(`[id="session.maintenance.coldStorage.${key}"]`).count()).toBe(1);
      }
    });
  });

  it("resets only the explicit archive cutoff without writing the default", async () => {
    const viewport = { width: 390, height: 844 };
    await suite.withPage(
      { viewport, hasTouch: true, reducedMotion: "reduce" },
      async ({ page }) => {
        const coldStorage = { enabled: false, afterDays: 90, detachArchivedAfterDays: 180 };
        const gateway = await installMockGateway(page, {
          heldMethods: ["sessions.storage.status"],
          methodResponses: {
            "config.get": configSnapshot({ session: { maintenance: { coldStorage } } }, "custom"),
            "config.schema": { schema: { type: "object" }, uiHints: {} },
          },
        });
        const id = "session.maintenance.coldStorage.afterDays";
        await page.goto(`${suite.server.baseUrl}${route}#${id}`);
        await page.locator(`[id="${id}"][data-settings-arrival]`).waitFor();
        await gateway.resolveDeferred("sessions.storage.status", storage);
        await expectRow(page, "Chats", "1200");
        const age = ageInput(page);
        expect(await age.evaluate((input) => input.getBoundingClientRect().bottom)).toBeLessThan(
          viewport.height,
        );
        await expect.poll(() => age.inputValue()).toBe("90");
        expect(await archiveSwitch(page).isChecked()).toBe(false);
        await age.fill("");
        await age.blur();
        expect(await gateway.getRequests("config.set")).toHaveLength(0);
        await button(page, "Use default (30)").tap();
        expect(submittedConfig(await gateway.waitForRequest("config.set"))).toHaveProperty(
          "session.maintenance.coldStorage",
          { enabled: false, detachArchivedAfterDays: 180 },
        );
        await expect.poll(() => age.inputValue()).toBe("30");
      },
    );
  });

  it("uses default archival settings and preserves an explicit opt-out", async () => {
    await suite.withPage({}, async ({ page }) => {
      const config = {};
      const gateway = await openStorage(page, {
        methodResponses: {
          "config.get": {
            ...configSnapshot(config, "default-storage"),
            appliedConfigHash: "default-storage",
          },
        },
      });
      await expectRow(page, "Chats", "1200");
      await expect.poll(() => archiveSwitch(page).isChecked()).toBe(true);
      expect(await ageInput(page).inputValue()).toBe("30");
      await expect.poll(() => button(page, "Run now").isEnabled()).toBe(true);
      await archiveSwitch(page).click();
      const save = await gateway.waitForRequest("config.set");
      expect(submittedConfig(save)).toHaveProperty(
        "session.maintenance.coldStorage.enabled",
        false,
      );
      expect(await archiveSwitch(page).isChecked()).toBe(false);
    });
  });

  it("shows inventory, saves whole-day policy without restart, and runs only applied settings", async () => {
    await suite.withPage(
      { viewport: { width: 1440, height: 1100 }, colorScheme: "dark" },
      async ({ page }) => {
        await page.clock.install();
        const gateway = await openStorage(page);
        const run = button(page, "Run now");
        await expectRow(page, "Chats", "1200");
        await expectRow(page, "Chats", "300 uncompressed · 900 archived");
        await page.getByText("Details by agent", { exact: true }).click();
        await expectRow(page, "research", "140 archived");
        await page.getByText("Details by agent", { exact: true }).click();
        await expect.poll(() => run.isDisabled()).toBe(true);
        await expectRow(page, "Compressed archives in database", "10.0 MiB");
        expect(await row(page, "Compressed archives in database").textContent()).toContain(
          "Included in the database size above.",
        );

        const age = ageInput(page);
        for (const invalid of ["0", "1.5", ""]) {
          await age.fill(invalid);
          await age.blur();
          expect(await age.evaluate((input: HTMLInputElement) => input.validity.valid)).toBe(false);
          expect(await gateway.getRequests("config.set")).toHaveLength(0);
        }
        await age.fill("14");
        await age.blur();
        const firstSave = await gateway.waitForRequest("config.set");
        expect(submittedConfig(firstSave)).toMatchObject({
          session: { maintenance: { coldStorage: { afterDays: 14 } } },
        });
        const indicator = page.locator("openclaw-settings-save-indicator");
        await expect
          .poll(() => page.clock.runFor(1_000).then(() => indicator.textContent()))
          .toContain("Apply changes");
        await page.clock.resume();
        await row(page, "Archive older chats").getByRole("switch").click();
        await expect.poll(async () => (await gateway.getRequests("config.set")).length).toBe(2);
        const saves = await gateway.getRequests("config.set");
        expect(submittedConfig(saves[1]!)).toHaveProperty("session.maintenance.coldStorage", {
          enabled: true,
          afterDays: 14,
        });
        expect(await run.isDisabled()).toBe(true);
        await gateway.setMethodResponse("config.get", snapshot(true, 14, "storage-applied"));
        await expect.poll(() => run.isEnabled()).toBe(true);
        expect(await gateway.getRequests("config.apply")).toHaveLength(0);
        expect(await gateway.getSocketCount()).toBe(1);

        await gateway.deferNext("sessions.storage.run");
        await run.click();
        await gateway.waitForRequest("sessions.storage.run");
        expect(await button(page, "Running").isDisabled()).toBe(true);
        const running = maintenanceStatus({ running: true, lastStartedAt: 1789135190000 });
        await gateway.setMethodResponse("sessions.storage.status", running);
        await gateway.resolveDeferred("sessions.storage.run", running);
        const notice = page.getByRole("status");
        await notice.filter({ hasText: "Maintenance batch started." }).waitFor();
        expect(await page.getByText("Maintenance batch completed", { exact: false }).count()).toBe(
          0,
        );
        await expectRow(page, "Background maintenance", "Running");
        const initialReads = (await gateway.getRequests("sessions.storage.status")).length;
        await page.clock.runFor(3_000);
        await expect
          .poll(async () => (await gateway.getRequests("sessions.storage.status")).length)
          .toBeGreaterThan(initialReads);
        await gateway.setMethodResponse(
          "sessions.storage.status",
          maintenanceStatus({
            archivedTranscripts: 12,
            lastCompletedAt: 1789135200000,
          }),
        );
        await page.clock.runFor(2_000);
        await notice.filter({ hasText: "Batch completed. 12 chats archived." }).waitFor();
        await page.clock.resume();
        await page.setViewportSize({ width: 390, height: 844 });
        const archiveValue = await row(page, "Archive files")
          .locator(".settings-row__value")
          .boundingBox();
        const databaseValue = await row(page, "Databases")
          .locator(".settings-row__value")
          .boundingBox();
        expect(archiveValue).not.toBeNull();
        expect(databaseValue).not.toBeNull();
        expect(Math.abs(archiveValue!.x - databaseValue!.x)).toBeLessThanOrEqual(1);
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
        ).toBe(true);
        await page.reload();
        await expect.poll(() => age.inputValue()).toBe("14");
        await expect.poll(() => archiveSwitch(page).isChecked()).toBe(true);
      },
    );
  });

  it("keeps a failed inventory read inline but expires a rejected Run now notification", async () => {
    await suite.withPage({ reducedMotion: "reduce" }, async ({ page }) => {
      await page.clock.install();
      const gateway = await openStorage(page, {
        methodResponses: {
          "config.get": snapshot(true),
          "sessions.storage.status": {
            __mockError: { code: "UNAVAILABLE", message: "Archive missing" },
          },
        },
      });
      const run = button(page, "Run now");
      await page.getByRole("alert").filter({ hasText: "Archive missing" }).waitFor();
      expect(await row(page, "Chats").count()).toBe(0);
      expect(await run.isDisabled()).toBe(true);
      await gateway.setMethodResponse("sessions.storage.status", storage);
      await button(page, "Refresh").click();
      await expectRow(page, "Chats", "1200");
      const reads = (await gateway.getRequests("sessions.storage.status")).length;
      await gateway.setMethodResponse("sessions.storage.run", {
        __mockError: { code: "INVALID_REQUEST", message: "Not enough disk space" },
      });
      await run.click();
      const toast = page
        .locator("openclaw-toast-host")
        .getByRole("alert")
        .filter({ hasText: "Not enough disk space" });
      await toast.waitFor();
      const settings = page.locator("openclaw-session-storage-settings");
      expect(await settings.getByText("Not enough disk space").count()).toBe(0);
      expect(await toast.getByRole("button", { name: /details|retry/i }).count()).toBe(0);
      await page.clock.runFor(10_400);
      await toast.waitFor({ state: "detached" });
      expect(await settings.getByText("Not enough disk space").count()).toBe(0);
      expect(await run.isEnabled()).toBe(true);
      expect(await gateway.getRequests("sessions.storage.status")).toHaveLength(reads);
      expect(await gateway.getRequests("sessions.storage.run")).toHaveLength(1);
      expect(await page.getByText("Maintenance batch completed", { exact: false }).count()).toBe(0);
    });
  });

  it("shows storage settings as Gateway-managed for a read-only operator", async () => {
    await suite.withPage({}, async ({ page }) => {
      const gateway = await openStorage(page, {
        operatorScopes: ["operator.read"],
      });
      await page
        .getByText("These settings require Gateway admin access. Ask an admin for help.")
        .first()
        .waitFor();
      expect(await ageInput(page).count()).toBe(0);
      expect(await archiveSwitch(page).count()).toBe(0);
      for (const method of ["sessions.storage.status", "config.set"]) {
        expect(await gateway.getRequests(method)).toHaveLength(0);
      }
    });
  });

  it("checks maintenance status without resubmitting when the Gateway never sends a reply", async () => {
    await suite.withPage({ reducedMotion: "reduce" }, async ({ page }) => {
      await page.clock.install();
      const gateway = await openStorage(page, {
        methodResponses: { "config.get": snapshot(true) },
      });
      const run = button(page, "Run now");
      await expect.poll(() => run.isEnabled()).toBe(true);
      const reads = (await gateway.getRequests("sessions.storage.status")).length;
      await gateway.deferNext("sessions.storage.run");
      await run.click();
      await gateway.waitForRequest("sessions.storage.run");
      await gateway.setMethodResponse(
        "sessions.storage.status",
        maintenanceStatus({ running: true }),
      );
      await page.clock.runFor(DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS);
      const toast = page.locator("openclaw-toast-host").getByRole("alert");
      await toast.filter({ hasText: "Refresh to check the current maintenance state." }).waitFor();
      await expectRow(page, "Background maintenance", "Running");
      expect(await button(page, "Running").isDisabled()).toBe(true);
      await page.clock.runFor(10_400);
      await toast.filter({ hasText: "Refresh to check the current maintenance state." }).waitFor({
        state: "detached",
      });
      expect((await gateway.getRequests("sessions.storage.status")).length).toBeGreaterThan(reads);
      expect(await gateway.getRequests("sessions.storage.run")).toHaveLength(1);
    });
  });
});
