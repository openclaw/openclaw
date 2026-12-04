// Control UI tests cover the routed Updates settings page through a mocked Gateway.
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createUpdateRunFixture } from "../test-helpers/update-run.ts";
import {
  createControlUiE2eSuite,
  createControlUiE2eContextOptions,
} from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI Updates settings mocked Gateway E2E",
  startServerBeforeBrowser: true,
  unavailableMessage: (executablePath) =>
    `Playwright Chromium is not installed or cannot start at ${executablePath}. Run \`pnpm --dir ui exec playwright install --with-deps chromium\`.`,
});

const pageOptions = { colorScheme: "dark", ...createControlUiE2eContextOptions() } as const;
const configResponse = (config: object, hash: string) => ({
  config,
  hash,
  issues: [],
  raw: JSON.stringify(config),
  runtimeConfig: config,
  valid: true,
});
async function expectRadiosDisabled(page: Page) {
  expect(
    await page
      .getByRole("radiogroup")
      .getByRole("radio")
      .evaluateAll(
        (radios) => radios.length > 0 && radios.every((radio) => radio.matches(":disabled")),
      ),
  ).toBe(true);
}

suite.define(() => {
  it("keeps the release channel still when build details arrive", async () => {
    await suite.withPage(
      { ...pageOptions, viewport: { width: 390, height: 844 } },
      async ({ page }) => {
        const gateway = await installMockGateway(page, {
          featureMethods: ["config.get", "config.set", "update.status"],
          operatorScopes: ["operator.read", "operator.admin"],
          heldMethods: ["update.status"],
          methodResponses: {
            "config.get": configResponse({ update: { channel: "stable" } }, "build-facts"),
            "update.status": {
              sentinel: null,
              schedule: { channel: "stable", autoEnabled: false, install: { kind: "git" } },
            },
          },
        });
        await page.goto(suite.server.baseUrl + "settings/updates");
        await gateway.waitForRequest("update.status");
        const channel = page.getByRole("radiogroup", { name: "Release channel", exact: true });
        await channel.waitFor();
        await page.evaluate(() => document.fonts.ready);
        const top = () => channel.evaluate((element) => element.getBoundingClientRect().top);
        const before = await top();
        await gateway.resolveDeferred("update.status");
        await page.getByText("Install type", { exact: true }).waitFor();
        expect(await top()).toBeCloseTo(before, 0);
      },
    );
  });

  it("keeps app-managed automatic policy read-only while release channel stays editable", async () => {
    await suite.withPage(
      { ...pageOptions, viewport: { width: 1280, height: 1000 } },
      async ({ page }) => {
        const config = {
          update: { channel: "stable", auto: { enabled: true, schedule: "0 3 * * *" } },
        };
        const gateway = await installMockGateway(page, {
          featureMethods: ["config.get", "config.set", "update.status"],
          operatorScopes: ["operator.read", "operator.admin"],
          methodResponses: {
            "config.get": configResponse(config, "app-managed-updates"),
            "update.status": {
              sentinel: null,
              updateAvailable: null,
              schedule: { channel: "stable", autoEnabled: false },
            },
          },
        });
        expect((await page.goto(`${suite.server.baseUrl}settings/updates`))?.status()).toBe(200);
        await gateway.waitForRequest("update.status");
        const section = page.locator(".settings-section").filter({
          has: page.getByRole("heading", { name: "Update status", exact: true }),
        });
        const policy = page.locator(".settings-section").filter({
          has: page.getByRole("heading", { name: "Update policy", exact: true }),
        });
        const frame = await takeControlUiScreenshotFrame(
          page,
          policy,
          [
            policy.getByText("Automatic updates", { exact: true }),
            section.getByText("Status", { exact: true }),
          ],
          { animations: "disabled", elements: [policy, section], scrollTo: policy },
        );
        await writeFile(path.join(suite.artifactDir, "app-managed-gateway.png"), frame.png);
        await writeFile(
          path.join(suite.artifactDir, "app-managed-gateway-section.png"),
          frame.elements[1]!.png,
        );
        expect
          .soft(
            await policy.getByRole("switch", { name: "Automatic updates", exact: true }).count(),
          )
          .toBe(0);
        expect.soft(await policy.getByText("Update schedule", { exact: true }).count()).toBe(0);
        expect
          .soft(
            await policy.getByRole("radiogroup", { name: "Update schedule", exact: true }).count(),
          )
          .toBe(0);
        expect.soft(await page.getByLabel("Time of day", { exact: true }).count()).toBe(0);
        expect(
          await policy
            .getByRole("radiogroup", { name: "Release channel", exact: true })
            .getByRole("radio")
            .evaluateAll(
              (radios) => radios.length > 0 && radios.every((radio) => !radio.matches(":disabled")),
            ),
        ).toBe(true);
        expect(
          await page.getByRole("button", { name: "Update Gateway…", exact: true }).count(),
        ).toBe(0);
        expect(await policy.textContent()).toContain(
          "Updates are managed by the app or host that runs this Gateway.",
        );
        expect(await gateway.getRequests("update.run")).toHaveLength(0);
        const troubleshoot = page.getByRole("link", { name: "Troubleshoot updates", exact: true });
        expect(await troubleshoot.isVisible()).toBe(true);
        expect(await troubleshoot.getAttribute("href")).toBe(
          "https://docs.openclaw.ai/install/update-troubleshooting",
        );
      },
    );
  });

  it("saves hourly daily weekly and custom automatic update schedules", async () => {
    await suite.withPage(
      { ...pageOptions, viewport: { width: 1280, height: 1000 } },
      async ({ page }) => {
        const config = { update: { auto: { enabled: true }, channel: "stable" } };
        const gateway = await installMockGateway(page, {
          featureMethods: ["config.get", "config.set", "update.status", "update.run"],
          methodResponses: {
            "config.get": configResponse(config, "schedule-config"),
            "update.status": {
              sentinel: null,
              schedule: { channel: "stable", autoEnabled: true, install: { kind: "package" } },
            },
          },
          operatorScopes: ["operator.read", "operator.admin"],
        });
        expect((await page.goto(`${suite.server.baseUrl}settings/updates`))?.status()).toBe(200);
        await gateway.waitForRequest("config.get");
        const automatic = page.getByRole("switch", { name: "Automatic updates", exact: true });
        await expect.poll(() => automatic.isChecked()).toBe(true);
        const policy = page
          .locator(".settings-section")
          .filter({ has: page.getByRole("heading", { name: "Update policy", exact: true }) });
        const capture = async (name: string) => {
          const frame = await takeControlUiScreenshotFrame(
            page,
            policy,
            [policy.getByText("Update schedule", { exact: true })],
            { animations: "disabled", elements: [policy], scrollTo: policy },
          );
          await writeFile(path.join(suite.artifactDir, name + ".png"), frame.png);
          await writeFile(
            path.join(suite.artifactDir, name + "-policy.png"),
            frame.elements[0]!.png,
          );
        };
        const saved = async (schedule: string | undefined) => {
          await expect
            .poll(async () => {
              const requests = await gateway.getRequests("config.set");
              const raw = asNullableRecord(requests.at(-1)?.params)?.raw;
              return typeof raw === "string" ? JSON.parse(raw).update.auto : null;
            })
            .toEqual({ enabled: true, ...(schedule === undefined ? {} : { schedule }) });
        };
        await page.getByRole("radio", { name: "Hourly (default)", exact: true }).waitFor();
        await capture("after-hourly");
        await page.getByRole("radio", { name: "Daily", exact: true }).click();
        await saved("0 3 * * *");
        await page.getByLabel("Time of day", { exact: true }).fill("04:25");
        await page.getByLabel("Time of day", { exact: true }).blur();
        await saved("25 4 * * *");
        await capture("after-daily");
        await page.getByRole("radio", { name: "Weekly", exact: true }).click();
        await saved("25 4 * * 0");
        await page.getByLabel("Day of the week", { exact: true }).selectOption("2");
        await saved("25 4 * * 2");
        await capture("after-weekly");
        await page.getByRole("radio", { name: "Custom cron", exact: true }).click();
        await page.getByLabel("Cron expression", { exact: true }).fill("*/15 2-5 * * 1-5");
        await page.getByLabel("Cron expression", { exact: true }).blur();
        await saved("*/15 2-5 * * 1-5");
        await capture("after-custom");
        await page.getByRole("radio", { name: "Hourly (default)", exact: true }).click();
        await saved(undefined);
      },
    );
  });
  it("locks update policy while an automatic apply runs and shows readable recovery guidance", async () => {
    await suite.withPage(pageOptions, async ({ page }) => {
      const config = { update: { auto: { enabled: true }, channel: "stable" } };
      const schedule = {
        channel: "stable",
        autoEnabled: true,
        install: { kind: "package" },
        target: { kind: "package", version: "2026.8.2" },
      };
      const gateway = await installMockGateway(page, {
        featureMethods: ["config.get", "config.set", "update.run", "update.status"],
        methodResponses: {
          "config.get": configResponse(config, "automatic-update-config"),
          "update.status": { sentinel: null, schedule },
        },
        operatorScopes: ["operator.read", "operator.admin"],
      });
      expect((await page.goto(`${suite.server.baseUrl}settings/updates`))?.status()).toBe(200);
      await gateway.waitForRequest("update.status");
      const policy = page.getByRole("switch", { name: "Automatic updates" });
      const checks = page.getByRole("switch", { name: "Check for updates" });
      await policy.waitFor();
      await expect.poll(() => policy.isDisabled()).toBe(false);

      const now = Date.now();
      await gateway.emitGatewayEvent("update.available", {
        schedule: {
          ...schedule,
          campaign: {
            id: "campaign-automatic",
            state: "applying",
            announcedAtMs: now - 60_000,
            holdUntilMs: now + 3_600_000,
            forceAtMs: now + 4_500_000,
            updatedAtMs: now,
          },
        },
      });
      const status = page.locator("#config-section-update .settings-status");
      await expect.poll(() => status.textContent()).toMatch(/Applying update|Update held/);
      expect(await status.textContent()).toContain("Applying update");
      expect(await policy.isDisabled()).toBe(true);
      expect(await checks.isDisabled()).toBe(true);
      await expectRadiosDisabled(page);
      expect(await page.getByRole("button", { name: "Updating…", exact: true }).isDisabled()).toBe(
        true,
      );

      await gateway.setMethodResponse("update.status", {
        sentinel: {
          kind: "update",
          status: "skipped",
          ts: now,
          stats: { mode: "npm", reason: "managed-service-handoff-unavailable" },
        },
        schedule,
      });
      await gateway.emitGatewayEvent("update.available", { schedule });
      await status.filter({ hasText: "Stop the foreground Gateway" }).waitFor();
      expect(await policy.isDisabled()).toBe(false);
      expect(await checks.isDisabled()).toBe(false);
      expect(await gateway.getRequests("update.run")).toHaveLength(0);
      await status.scrollIntoViewIfNeeded();
      const geometry = await status.evaluate((element) => {
        const row = element.closest(".settings-row");
        const title = row?.querySelector(".settings-row__title");
        if (!row || !title) {
          throw new Error("Missing update status row or title");
        }
        const bounds = element.getBoundingClientRect();
        const rowBounds = row.getBoundingClientRect();
        const titleBounds = title.getBoundingClientRect();
        return {
          insideRow: bounds.left >= rowBounds.left && bounds.right <= rowBounds.right,
          overlapsTitle:
            bounds.left < titleBounds.right &&
            bounds.right > titleBounds.left &&
            bounds.top < titleBounds.bottom &&
            bounds.bottom > titleBounds.top,
          overflows: element.scrollWidth > element.clientWidth,
        };
      });
      expect(geometry).toEqual({ insideRow: true, overlapsTitle: false, overflows: false });
    });
  });

  it("resumes disabled update checks through autosave and renders the live campaign", async () => {
    await suite.withPage(pageOptions, async ({ page }) => {
      const config = {
        update: { auto: { enabled: true }, channel: "stable", checkOnStart: false },
      };
      const gateway = await installMockGateway(page, {
        featureMethods: ["config.get", "config.set", "config.apply", "update.run"],
        methodResponses: {
          "config.get": configResponse(config, "updates-config-1"),
          "update.run": {
            ok: false,
            result: { reason: "restart-disabled", status: "skipped" },
          },
        },
        operatorScopes: ["operator.read", "operator.admin"],
      });

      const response = await page.goto(`${suite.server.baseUrl}settings/updates`);
      expect(response?.status()).toBe(200);
      await gateway.waitForRequest("config.get");
      expect(await gateway.getRequests("config.schema")).toHaveLength(0);

      const content = page.locator("#control-ui-main");
      await content.getByText("Updates", { exact: true }).waitFor();
      const checks = content.getByRole("switch", { name: "Check for updates", exact: true });
      const automatic = content.getByRole("switch", { name: "Automatic updates", exact: true });
      await expect.poll(() => automatic.isChecked()).toBe(true);
      expect(await checks.isChecked()).toBe(false);
      expect(await automatic.isDisabled()).toBe(true);
      await content
        .locator(".settings-row__title")
        .filter({ hasText: /^Check for updates$/ })
        .click();
      const checksSaved = await gateway.waitForRequest("config.set");
      const checksRaw = (checksSaved.params as { raw?: unknown }).raw;
      expect(typeof checksRaw).toBe("string");
      expect(JSON.parse(String(checksRaw))).toMatchObject({
        update: { checkOnStart: true, channel: "stable", auto: { enabled: true } },
      });
      await expect.poll(() => automatic.isDisabled()).toBe(false);
      expect(await automatic.isChecked()).toBe(true);

      await gateway.emitGatewayEvent("update.available", {
        updateAvailable: {
          currentVersion: "2026.8.1",
          latestVersion: "2026.8.2",
          channel: "stable",
        },
        schedule: {
          channel: "stable",
          autoEnabled: true,
          install: { kind: "package" },
          target: { kind: "package", version: "2026.8.2" },
          campaign: {
            id: "campaign-e2e",
            state: "countdown",
            announcedAtMs: Date.now(),
            applyAtMs: Date.now() + 55_000,
            forceAtMs: Date.now() + 15 * 60_000,
            updatedAtMs: Date.now(),
          },
        },
      });

      const timer = content.locator("[role='timer']");
      await expect.poll(() => timer.textContent()).toContain("Updating in 0:");
      const firstCountdown = await timer.textContent();
      await expect.poll(() => timer.textContent()).not.toBe(firstCountdown);
    });
  });

  it("keeps the page readable and controls locked for non-admins", async () => {
    await suite.withPage(pageOptions, async ({ page }) => {
      const config = { update: { auto: { enabled: true }, channel: "beta" } };
      const gateway = await installMockGateway(page, {
        featureMethods: ["config.get", "update.run"],
        methodResponses: {
          "config.get": configResponse(config, "updates-read-only-1"),
        },
        operatorScopes: ["operator.read"],
      });

      const response = await page.goto(`${suite.server.baseUrl}settings/updates`);
      expect(response?.status()).toBe(200);
      await gateway.waitForRequest("config.get");
      await page.getByRole("note").waitFor();
      expect(await page.getByRole("note").textContent()).toContain("You need admin access");
      await expectRadiosDisabled(page);
      expect(await page.getByRole("switch", { name: "Automatic updates" }).isDisabled()).toBe(true);
      expect(await page.getByRole("switch", { name: "Check for updates" }).isDisabled()).toBe(true);
      expect(await page.getByRole("button", { name: "Update Gateway…" }).isDisabled()).toBe(true);
      expect(await page.getByText("Update schedule", { exact: true }).count()).toBe(1);
      expect(
        await page
          .getByText("Updates are managed by the app or host that runs this Gateway.", {
            exact: true,
          })
          .count(),
      ).toBe(0);
      expect(await gateway.getRequests("config.schema")).toHaveLength(0);
    });
  });

  it("lets a named administrator review an update report and receive their browser handoff", async () => {
    await suite.withPage(
      {
        ...pageOptions,
        viewport: { height: 1000, width: 1400 },
      },
      async ({ page }) => {
        const run = createUpdateRunFixture({
          phase: "finished",
          status: "failed",
          reason: "build-failed",
          finishedAtMs: 500,
        });
        const body =
          "# OpenClaw update failure report\n\nFailed phase: build\nNo private logs are included.";
        const title = "Update failure: build-failed";
        const fallbackUrl = `https://github.com/openclaw/openclaw/issues/new?${new URLSearchParams({ body, title })}`;
        const config = { update: { auto: { enabled: false }, channel: "stable" } };
        const gateway = await installMockGateway(page, {
          authMethod: "trusted-proxy",
          presenceUsers: [
            {
              self: true,
              id: "11111111-2222-4333-8444-555555555555",
              name: "Example administrator",
            },
          ],
          operatorScopes: ["operator.read", "operator.write", "operator.admin"],
          methodResponses: {
            "config.get": configResponse(config, "report-config"),
            "update.status": { activeRun: null, lastRun: run },
            "update.report": {
              status: "ready",
              attemptId: run.runId,
              body,
              title,
              previewDigest: "a".repeat(64),
            },
          },
        });
        await page.goto(`${suite.server.baseUrl}settings/updates`);
        await gateway.waitForRequest("update.status");
        const report = page.getByRole("button", { name: "Report update failure", exact: true });
        await report.waitFor();
        expect(await report.isEnabled()).toBe(true);
        await report.click();
        const dialog = page.locator("openclaw-modal-dialog");
        await dialog.getByText(body, { exact: true }).waitFor();
        await gateway.setMethodResponse("update.report", {
          status: "fallback",
          fallbackUrl,
          message:
            "Review and submit the prefilled issue using your own GitHub account in your browser. No issue has been submitted by the Gateway.",
        });
        await dialog.getByRole("button", { name: "Report failure", exact: true }).click();
        const link = page.locator(`a[href="${fallbackUrl}"]`);
        await link.waitFor();
        expect(await link.getAttribute("target")).toBe("_blank");
        expect(await gateway.getRequests("update.run")).toHaveLength(0);
      },
    );
  });
});
