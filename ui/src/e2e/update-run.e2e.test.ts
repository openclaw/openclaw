import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { installMockGateway, pauseVirtualClock } from "../test-helpers/control-ui-e2e.ts";
import { openChatTaskProgress } from "./chat-details.test-support.ts";
import { configResponse } from "./chat-flow-fixtures.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { createUpdateRunFixture } from "./update-run.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Control UI update run E2E" });

function text(root: Page | Locator, value: string, exact = true) {
  return root.getByText(value, { exact });
}

suite.define(() => {
  it.each([390, 1280])("keeps one update summary in the Inbox at %i px", async (width) => {
    await suite.withPage(
      {
        locale: "en-US",
        colorScheme: "dark",
        deviceScaleFactor: 2,
        reducedMotion: "reduce",
        serviceWorkers: "block",
        viewport: { width, height: 844 },
      },
      async ({ page }) => {
        const now = Date.now();
        const run = {
          ...createUpdateRunFixture(),
          phase: "finished",
          status: "failed",
          reason: "preflight-no-good-commit",
          target: { kind: "git", channel: "dev" },
          finishedAtMs: now,
          steps: [
            { step: "requested", status: "completed" },
            { step: "staging", status: "completed" },
            { step: "validating", status: "failed" },
          ],
        } as const;
        const gateway = await installMockGateway(page, {
          updateAvailable: null,
          methodResponses: {
            "update.status": { lastRun: run },
            "update.runs.get": { run },
          },
        });
        await page.goto(`${suite.server.baseUrl}new`);
        await gateway.waitForRequest("update.status");
        if (width === 390) {
          await page.getByRole("button", { name: "Expand sidebar" }).click();
        }
        await page.locator(".sidebar-issues-button:visible").click();
        const panel = page.locator("#sidebar-issues-panel");
        const row = panel.locator(
          'openclaw-sidebar-update-card[data-attention-kind="updateAvailable"]',
        );
        const summary = row.locator("summary");
        await summary.click();
        const capture = panel.locator(
          ".sidebar-issues-panel__tabs, .sidebar-issues-panel__list-wrap",
        );
        const frame = await takeControlUiScreenshotFrame(
          page,
          panel,
          [capture.first(), row.locator("details")],
          {
            animations: "disabled",
          },
        );
        await writeFile(path.join(suite.artifactDir, `update-inbox-${width}.png`), frame.png);
        expect(await text(row, "2 of 4 phases complete").count()).toBe(1);
        expect(
          await row
            .locator("details")
            .evaluate((element) => element.scrollWidth <= element.clientWidth),
        ).toBe(true);
        const review = row.getByRole("button", { name: "View update details", exact: true });
        await review.press("Enter");
        const dialog = page.locator("openclaw-modal-dialog");
        await dialog
          .getByText(/OpenClaw couldn't finish updating/)
          .first()
          .waitFor();
        expect(await dialog.textContent()).toContain("preflight-no-good-commit");
        expect(await gateway.getRequests("update.run")).toHaveLength(0);
      },
    );
  });

  it("keeps a successful app update in the Inbox without a toast", async () => {
    await suite.withPage(
      {
        locale: "en-US",
        colorScheme: "dark",
        reducedMotion: "reduce",
        serviceWorkers: "block",
        viewport: { height: 820, width: 1360 },
      },
      async ({ page }) => {
        const initial = createUpdateRunFixture();
        const run = { ...initial, origin: { ...initial.origin, noticeSurface: "app" as const } };
        const gateway = await installMockGateway(page, {
          serverVersion: "2.0.0",
          updateAvailable: null,
          methodResponses: {
            "update.status": { activeRun: run },
            "update.runs.get": { run },
          },
        });
        await page.goto(`${suite.server.baseUrl}chat`);
        const toast = page.locator(".app-toast-lane--top-right .app-toast");
        await text(toast, "Updating OpenClaw…").waitFor();
        const finishedAtMs = Date.now();
        const completed = {
          ...run,
          phase: "finished",
          status: "succeeded",
          updatedAtMs: finishedAtMs,
          finishedAtMs,
          after: { version: "2.0.0" },
          steps: run.steps.map(({ step }) => ({ step, status: "completed" as const })),
        } as const;
        await gateway.setMethodResponse("update.runs.get", { run: completed });
        await gateway.setMethodResponse("update.status", { lastRun: completed });
        await gateway.emitGatewayEvent("update.run.changed", completed);
        await page.locator(".sidebar-issues-button:visible").click();
        const panel = page.locator("#sidebar-issues-panel");
        const result = panel.getByText(/OpenClaw updated to 2\.0\.0/);
        await result.waitFor();
        expect(await result.count()).toBe(1);
        expect(await toast.count()).toBe(0);
      },
    );
  });

  it("keeps an app update in the top-right toast across phases and reconnect", async () => {
    await suite.withPage(
      { locale: "en-US", serviceWorkers: "block", viewport: { height: 900, width: 1440 } },
      async ({ page }) => {
        const initial = createUpdateRunFixture();
        const run = {
          ...initial,
          origin: { ...initial.origin, noticeSurface: "app" as const },
          phase: "requested" as const,
        } satisfies typeof initial;
        const gateway = await installMockGateway(page, {
          communityInvite: false,
          methodResponses: {
            "update.status": { activeRun: run },
            "update.runs.get": { run },
            "progressCard.get": {
              card: {
                sessionKey: "agent:main:main",
                revision: 1,
                updatedAt: 1,
                markdown: "Finished yesterday.",
              },
            },
          },
        });
        await page.goto(`${suite.server.baseUrl}chat`);
        const toast = page.locator(".app-toast-lane--top-right .app-toast");
        await toast.getByText("Preparing OpenClaw update…").waitFor();
        await page.screenshot({
          path: path.join(suite.artifactDir, "update-toast-waiting.png"),
          animations: "disabled",
        });
        const running = { ...run, phase: "staging", updatedAtMs: run.updatedAtMs + 1 } as const;
        await gateway.setMethodResponse("update.runs.get", { run: running });
        await gateway.emitGatewayEvent("update.run.changed", running);
        await toast.getByText("Staging", { exact: true }).waitFor();
        const card = await openChatTaskProgress(page);
        await card.getByRole("button", { name: "Task progress options" }).click();
        await page.keyboard.press("Escape");
        await page.screenshot({
          path: path.join(suite.artifactDir, "update-toast-processing.png"),
          animations: "disabled",
        });
        const failed = {
          ...running,
          phase: "finished",
          status: "failed",
          reason: "deps-install-failed",
          origin: {
            ...running.origin,
            cause: "install-failed",
            nextAction: "Synthetic unstructured next action",
          },
          steps: [{ step: "staging", status: "failed", detail: "Synthetic installer output" }],
          updatedAtMs: running.updatedAtMs + 1,
        } as const;
        await gateway.setMethodResponse("update.runs.get", { run: failed });
        await gateway.setMethodResponse("update.status", { lastRun: failed });
        await gateway.closeLatest();
        await toast.getByText("OpenClaw couldn’t finish the update.").waitFor();
        await page.screenshot({
          path: path.join(suite.artifactDir, "update-toast-failed.png"),
          animations: "disabled",
        });
        expect(await toast.locator(".app-toast__description").textContent()).toBe(
          "Couldn’t install dependencies. Fix the install error and retry.",
        );
        expect(await toast.locator(".app-toast__action, details, summary").count()).toBe(0);
        expect(await toast.textContent()).not.toMatch(/Synthetic|deps-install-failed/);
        await toast.getByRole("button", { name: "Dismiss" }).click();
        await toast.waitFor({ state: "detached" });
        await page.goto(`${suite.server.baseUrl}settings/updates`);
        const report = page.locator(".updates-timeline > .updates-event").first();
        await report.getByText("Couldn’t update to", { exact: false }).waitFor();
        await report.getByText("The new version didn’t install.", { exact: false }).waitFor();
        expect(await toast.count()).toBe(0);
      },
    );
  });

  it("expires an app update failure after ten unpaused seconds without acknowledging its report", async () => {
    await suite.withPage(
      {
        locale: "en-US",
        reducedMotion: "reduce",
        serviceWorkers: "block",
        viewport: { height: 900, width: 1440 },
      },
      async ({ page }) => {
        const initial = createUpdateRunFixture();
        const run = { ...initial, origin: { ...initial.origin, noticeSurface: "app" as const } };
        const gateway = await installMockGateway(page, {
          methodResponses: {
            "update.status": { activeRun: run },
            "update.runs.get": { run },
          },
        });
        await page.clock.install();
        await page.goto(suite.server.baseUrl + "chat");
        const toast = page.locator(".app-toast-lane--top-right .app-toast");
        await toast.getByText("Updating OpenClaw…").waitFor();
        await pauseVirtualClock(page);
        await page.clock.fastForward(12_000);
        expect(await toast.getByText("Updating OpenClaw…").isVisible()).toBe(true);

        const failed = {
          ...run,
          phase: "finished",
          status: "failed",
          reason: "deps-install-failed",
          origin: { ...run.origin, cause: "install-failed" },
          steps: [{ step: "staging", status: "failed", detail: "Synthetic installer output" }],
          updatedAtMs: run.updatedAtMs + 1,
          finishedAtMs: run.updatedAtMs + 1,
        } as const;
        await gateway.setMethodResponse("update.runs.get", { run: failed });
        await gateway.setMethodResponse("update.status", { lastRun: failed });
        const after = await gateway.deferNext("update.runs.get");
        await gateway.emitGatewayEvent("update.run.changed", {
          runId: failed.runId,
          phase: failed.phase,
          status: failed.status,
          updatedAtMs: failed.updatedAtMs,
        });
        const refresh = await gateway.waitForRequest("update.runs.get", { after });
        expect(refresh.params).toEqual({ runId: failed.runId });
        await gateway.resolveDeferred("update.runs.get", { run: failed });
        const error = toast.getByText("OpenClaw couldn’t finish the update.");
        await error.waitFor();
        await page.clock.fastForward(4_000);
        await toast.hover();
        await page.clock.fastForward(12_000);
        expect(await error.isVisible()).toBe(true);
        await toast.focus();
        await page.mouse.move(8, 8);
        await page.clock.fastForward(12_000);
        expect(await error.isVisible()).toBe(true);
        await toast.blur();

        const phone = { width: 390, height: 710 };
        const desktop = { width: 1440, height: 900 };
        const dismiss = page.locator(".mobile-update").getByRole("button", { name: "Dismiss" });
        await page.setViewportSize(phone);
        await dismiss.focus();
        await page.clock.fastForward(12_000);
        expect(await dismiss.isVisible()).toBe(true);
        await dismiss.blur();
        await page.setViewportSize(desktop);
        await error.waitFor();
        await page.clock.fastForward(5_999);
        const screenshot = (name: string) =>
          page.screenshot({ path: path.join(suite.artifactDir, name), animations: "disabled" });
        await screenshot("update-expiry-09999ms.png");
        expect(await error.isVisible()).toBe(true);
        await page.clock.fastForward(2);
        await screenshot("update-expiry-10001ms.png");
        expect(await toast.count()).toBe(0);

        await page.clock.resume();
        await page.setViewportSize(phone);
        await page.getByRole("button", { name: "Expand sidebar" }).waitFor();
        expect(await dismiss.count()).toBe(0);
        await page.setViewportSize(desktop);
        const connections = (await gateway.getRequests("connect")).length;
        const statusReads = (await gateway.getRequests("update.status")).length;
        await gateway.closeLatest();
        await gateway.waitForRequest("connect", { after: connections });
        await gateway.waitForRequest("update.status", { after: statusReads });
        await page.locator(".sidebar-issues-button:visible").click();
        const card = page.locator('[data-attention-kind="updateAvailable"]');
        await card.locator("summary").click();
        await card.getByRole("button", { name: "View update details", exact: true }).click();
        const inboxReport = page.locator('openclaw-modal-dialog [data-run-status="failed"]');
        await inboxReport.waitFor();
        expect(await inboxReport.getAttribute("data-run-id")).toBe(failed.runId);
        expect(await inboxReport.textContent()).toContain("Synthetic installer output");
        expect(await toast.count()).toBe(0);
        await screenshot("update-expiry-inbox-report.png");
        await page.goto(suite.server.baseUrl + "settings/updates");
        const settingsFailure = page.locator(".updates-timeline > .updates-event").first();
        await settingsFailure
          .getByText("The new version didn’t install.", { exact: false })
          .waitFor();
        expect(await settingsFailure.getAttribute("data-run-id")).toBe(failed.runId);
      },
    );
  });

  it.each([
    ["rolled-back", "OpenClaw update rolled back", "Update to 2.0.0 rolled back"],
    ["skipped", "OpenClaw update skipped", "1 check with no new version"],
  ] as const)(
    "expires an app update warning (%s) without removing its report",
    async (status, message, report) => {
      await suite.withPage(
        {
          locale: "en-US",
          reducedMotion: "reduce",
          serviceWorkers: "block",
          viewport: { height: 900, width: 1440 },
        },
        async ({ page }) => {
          const initial = createUpdateRunFixture();
          const run = { ...initial, origin: { ...initial.origin, noticeSurface: "app" as const } };
          const gateway = await installMockGateway(page, {
            featureMethods: ["update.status", "update.runs.get", "update.runs.list"],
            operatorScopes: ["operator.read", "operator.admin"],
            methodResponses: {
              "update.status": { activeRun: run },
              "update.runs.get": { run },
              "update.runs.list": { runs: [] },
            },
          });
          await page.clock.install();
          await page.goto(suite.server.baseUrl + "chat");
          const toast = page.locator(".app-toast-lane--top-right .app-toast");
          await toast.getByText("Updating OpenClaw…").waitFor();
          await pauseVirtualClock(page);
          const finished = {
            ...run,
            phase: "finished",
            status,
            steps: [],
            updatedAtMs: run.updatedAtMs + 1,
            finishedAtMs: run.updatedAtMs + 1,
          } as const;
          await gateway.setMethodResponse("update.runs.get", { run: finished });
          await gateway.setMethodResponse("update.status", { lastRun: finished });
          await gateway.setMethodResponse("update.runs.list", { runs: [finished] });
          const after = await gateway.deferNext("update.runs.get");
          await gateway.emitGatewayEvent("update.run.changed", {
            runId: finished.runId,
            phase: finished.phase,
            status: finished.status,
            updatedAtMs: finished.updatedAtMs,
          });
          const refresh = await gateway.waitForRequest("update.runs.get", { after });
          expect(refresh.params).toEqual({ runId: finished.runId });
          await gateway.resolveDeferred("update.runs.get", { run: finished });
          const warning = toast.getByText(message, { exact: true });
          await warning.waitFor();
          await page.clock.fastForward(9_999);
          expect(await warning.isVisible()).toBe(true);
          await page.clock.fastForward(2);
          if (status === "rolled-back") {
            await page.screenshot({
              path: path.join(suite.artifactDir, "update-rollback-after-ten-seconds.png"),
              animations: "disabled",
            });
          }
          expect(await toast.count()).toBe(0);

          await page.clock.resume();
          await page.goto(suite.server.baseUrl + "settings/updates?tab=history");
          await page.locator(".updates-timeline").getByText(report, { exact: true }).waitFor();
        },
      );
    },
  );

  it("keeps an unread update failure in the Inbox after the Gateway build changes", async () => {
    await suite.withPage(
      { locale: "en-US", serviceWorkers: "block", viewport: { height: 900, width: 1440 } },
      async ({ page }) => {
        const run = {
          ...createUpdateRunFixture(),
          phase: "finished",
          status: "failed",
          reason: "post-update-failed",
          target: { kind: "git", channel: "dev", sha: "b".repeat(40) },
          before: { version: "2026.11.5", buildId: "before-build" },
          after: { version: "2026.11.5", buildId: "after-build", sha: "b".repeat(40) },
          steps: [{ step: "verifying", status: "failed" }],
          verification: {
            versionMatch: false,
            serviceRunning: true,
            runningVersion: "2026.11.5",
            runningBuildId: "before-build",
          },
          finishedAtMs: Date.now(),
        } as const;
        const gateway = await installMockGateway(page, {
          communityInvite: false,
          serverVersion: "2026.11.5",
          serverBuildId: "before-build",
          gatewayBootId: "gateway-boot",
          presenceUsers: [{ self: true, id: "alice", name: "Alice" }],
          controlUiBuildSource: "configured",
          updateAvailable: null,
          methodResponses: {
            "update.status": { lastRun: run },
            "update.runs.get": { run },
          },
        });
        await page.goto(`${suite.server.baseUrl}chat`);
        await gateway.waitForRequest("update.status");
        const inbox = page.locator(".sidebar-issues-button:visible");
        const card = page.locator('[data-attention-kind="updateAvailable"]');
        await inbox.click();
        await card
          .getByText(/OpenClaw couldn't finish updating/)
          .first()
          .waitFor();

        const connections = (await gateway.getRequests("connect")).length;
        await gateway.setServerBuildId("after-build");
        await gateway.closeLatest();
        await gateway.waitForRequest("connect", { after: connections });
        const historical = page.getByRole("link", {
          name: /Last update run failed.*serving build after-build/,
        });
        await historical.waitFor();

        await gateway.emitGatewayEvent("update.available", {
          updateAvailable: {
            channel: "stable",
            currentVersion: "2026.11.5",
            latestVersion: "2026.11.6",
          },
        });
        const release = page.locator(
          'openclaw-sidebar-update-card[data-attention-kind="updateAvailable"]',
        );
        await release.getByText("Update available", { exact: true }).waitFor();
        await release.locator("summary").hover();
        await release
          .getByRole("button", { name: "Dismiss Update available", exact: true })
          .click();
        await release.waitFor({ state: "detached" });
        await historical.click();
        await page.waitForURL("**/settings/updates");
        const report = page.locator(".updates-timeline > .updates-event").first();
        await expect.poll(() => report.textContent()).toMatch(/Last update run failed/u);
        expect(await page.getByRole("button", { name: "Retry update", exact: true }).count()).toBe(
          0,
        );
        expect(await gateway.getRequests("update.run")).toHaveLength(0);
      },
    );
  });

  it.each([
    ["installed ahead", "2026.10.1", "2026.9.4", "2026.9.4", false],
    ["serving moved", "2026.9.4", "2026.10.1", "2026.9.4", true],
    ["installed ahead, no observation", "2026.10.1", "2026.9.4", undefined, false],
    ["newer Gateway, no observation", "2026.9.4", "2026.10.1", undefined, false],
  ] as const)(
    "projects saved update failures: %s",
    async (_name, installed, serverVersion, recorded, historical) => {
      await suite.withPage(
        { locale: "en-US", serviceWorkers: "block", viewport: { height: 1200, width: 1440 } },
        async ({ page }) => {
          const run = {
            ...createUpdateRunFixture(),
            phase: "finished",
            status: "failed",
            reason: "preflight-no-good-commit",
            before: { version: installed, sha: "37ea9f110bad" },
            after: {},
            verification: recorded ? { serviceRunning: true, runningVersion: recorded } : {},
            target: { kind: "git", channel: "dev" },
            finishedAtMs: Date.now(),
            origin: { nextAction: "Run openclaw update." },
          } as const;
          const schedule = {
            channel: "dev",
            autoEnabled: false,
            install: { kind: "git", git: { status: "current" } },
          } as const;
          const gateway = await installMockGateway(page, {
            communityInvite: false,
            serverVersion,
            controlUiBuildSource: "configured",
            updateAvailable: null,
            updateSchedule: schedule,
            methodResponses: {
              "config.get": configResponse(
                { update: { channel: "dev", auto: { enabled: false } } },
                "historical-update",
              ),
              "update.status": { lastRun: run, schedule },
              "update.runs.get": { run },
            },
          });
          await page.goto(`${suite.server.baseUrl}settings/updates`);
          await gateway.waitForRequest("update.status");
          const surface = page.locator(".updates-timeline > .updates-event").first();
          await expect
            .poll(() => surface.textContent())
            .toMatch(historical ? /Last update run failed/u : /Update didn’t finish/u);
          expect(
            await page.getByRole("button", { name: "Retry update", exact: true }).count(),
          ).toBe(historical ? 0 : 1);
          if (historical) {
            expect(await surface.textContent()).not.toContain("Run openclaw update.");
          }
          expect(await gateway.getRequests("update.run")).toHaveLength(0);
          const frame = await takeControlUiScreenshotFrame(page, surface, [surface], {
            animations: "disabled",
            scrollTo: surface,
          });
          await writeFile(
            path.join(
              suite.artifactDir,
              `${installed}-${serverVersion}-${recorded ?? "unknown"}.png`,
            ),
            frame.png,
          );
        },
      );
    },
  );

  it("labels a standalone repair and keeps the failed update it repaired visible", async () => {
    await suite.withPage(
      { locale: "en-US", serviceWorkers: "block", viewport: { height: 1200, width: 1440 } },
      async ({ page }) => {
        const now = Date.now();
        const failure =
          "Update 2b6f7c1e-9a41-4c2d-8f3e-5d6a7b8c9d0e to 2026.11.5 failed at activating: post-update-failed. finalize:doctor: SQLite migration publication could not be verified: database is locked";
        const run = {
          ...createUpdateRunFixture(),
          trigger: "cli",
          phase: "finished",
          status: "succeeded",
          reason: null,
          target: { kind: "package", version: "2026.11.5" },
          before: {},
          after: { version: "2026.11.5" },
          verification: {},
          finishedAtMs: now,
          steps: [
            {
              step: "requested",
              status: "completed",
              startedAtMs: now - 60_000,
              endedAtMs: now - 59_000,
            },
            {
              step: "repairing",
              status: "completed",
              startedAtMs: now - 59_000,
              endedAtMs: now - 1_000,
            },
            {
              step: "finalize:repaired-run",
              status: "completed",
              endedAtMs: now - 59_000,
              detail: failure,
            },
            { step: "finalize:doctor", status: "completed", endedAtMs: now - 2_000 },
          ],
        } as const;
        const schedule = {
          channel: "stable",
          autoEnabled: false,
          install: { kind: "package" },
        } as const;
        const gateway = await installMockGateway(page, {
          communityInvite: false,
          serverVersion: "2026.11.5",
          updateAvailable: null,
          updateSchedule: schedule,
          methodResponses: {
            "config.get": configResponse(
              { update: { channel: "stable", auto: { enabled: false } } },
              "repair-run",
            ),
            "update.status": { lastRun: run, schedule },
            "update.runs.get": { run },
            "update.runs.list": { runs: [run] },
          },
        });
        await page.goto(`${suite.server.baseUrl}settings/updates`);
        await gateway.waitForRequest("update.status");
        await gateway.waitForRequest("update.runs.list");
        const surface = page.locator(`.updates-timeline [data-run-id="${run.runId}"]`);
        await expect
          .poll(() => surface.locator(".updates-event__title").textContent())
          .toBe("Repaired 2026.11.5");
        await surface.getByText("Show details", { exact: true }).click();
        expect(
          await surface
            .locator(".updates-steps [data-step]")
            .evaluateAll((items) =>
              items.map(
                (item) => `${item.getAttribute("data-step")}:${item.getAttribute("data-status")}`,
              ),
            ),
        ).toEqual(["prepare:done", "check:done", "restart:todo", "verify:todo"]);
        const frame = await takeControlUiScreenshotFrame(page, surface, [surface], {
          animations: "disabled",
          scrollTo: surface,
        });
        await writeFile(path.join(suite.artifactDir, "repair-run.png"), frame.png);
      },
    );
  });

  it("requires confirmation and keeps long update output keyboard accessible", async () => {
    await suite.withPage(
      {
        locale: "en-US",
        serviceWorkers: "block",
        viewport: { height: 1100, width: 1440 },
      },
      async ({ page }) => {
        let run = createUpdateRunFixture();
        run.steps.push(
          ...Array.from({ length: 24 }, (_, index) => ({
            step: `verify-plugin-example-${index + 1}`,
            status: "completed" as const,
          })),
        );
        const config = { update: { auto: { enabled: false }, channel: "stable" } };
        const settings = configResponse(config, "update-run-config");
        const gateway = await installMockGateway(page, {
          communityInvite: false,
          agentModel: "openai/gpt-5.6-luna",
          models: [{ id: "gpt-5.6-luna", name: "GPT-5.6 Luna", provider: "openai" }],
          updateAvailable: { channel: "stable", currentVersion: "1.0.0", latestVersion: "2.0.0" },
          methodResponses: {
            "config.get": settings,
            "update.run": { ok: true, runId: run.runId, result: { status: "ok" } },
            "update.runs.get": { run },
            "update.status": { activeRun: null, lastRun: null },
            "update.runs.list": { runs: [] },
          },
        });
        await page.goto(`${suite.server.baseUrl}settings/updates`);
        await gateway.waitForRequest("config.get");
        await page
          .locator(".updates-timeline")
          .getByRole("button", { name: "Update and restart", exact: true })
          .click();
        const dialog = page.locator("openclaw-modal-dialog");
        await dialog.getByRole("button", { name: "Update and restart", exact: true }).waitFor();
        expect(await gateway.getRequests("update.run")).toHaveLength(0);

        await dialog.getByRole("button", { name: "Update and restart", exact: true }).click();
        await gateway.waitForRequest("update.run");
        expect((await gateway.waitForRequest("update.runs.get")).params).toEqual({
          runId: run.runId,
        });
        const runView = dialog.locator("openclaw-update-run-view");
        const runDetails = runView.locator(".update-run-view__details");
        await text(runView, "⬆️ OpenClaw update in progress: staging.").waitFor();
        await text(runDetails, "Downloading the update package.", false).waitFor();
        const installationSteps = runView.locator(".update-run-view__step-list");
        await installationSteps.locator(":scope > summary").click();

        const stepList = installationSteps.locator("ol");
        await page.waitForFunction(
          (list) => list && list.scrollHeight - list.scrollTop - list.clientHeight < 2,
          await stepList.elementHandle(),
        );
        const summaryBox = await installationSteps.locator(":scope > summary").boundingBox();
        const listBox = await stepList.boundingBox();
        expect(summaryBox!.y + summaryBox!.height).toBeLessThanOrEqual(listBox!.y + 1);
        await installationSteps.locator(":scope > summary").click();
        expect(await installationSteps.getAttribute("open")).toBeNull();
        await installationSteps.locator(":scope > summary").press("Enter");
        expect(await installationSteps.getAttribute("open")).not.toBeNull();
        const details = runView.locator(".update-run-view__diagnostics");
        await details.locator("summary").click();
        expect(await details.getAttribute("open")).toBeNull();
        await details.locator("summary").press("Enter");
        expect(await details.getAttribute("open")).not.toBeNull();

        const finishedAtMs = run.updatedAtMs + 1000;
        run = {
          ...run,
          phase: "finished",
          status: "succeeded",
          updatedAtMs: finishedAtMs,
          finishedAtMs,
          confirmedAtMs: finishedAtMs,
          downtimeMs: 1000,
          after: { version: "2.0.0" },
          steps: [
            ...run.steps.map((step) => ({ ...step, status: "completed" as const })),
            ...Array.from({ length: 3 }, (_, index) => ({
              step: `warning:doctor:${index + 1}`,
              status: "completed" as const,
              detail: `Integration ${index + 1}: ${"An optional integration needs attention. Review its configuration in Settings. ".repeat(6)}`,
            })),
          ],
          verification: {
            booted: true,
            serviceRunning: true,
            runningVersion: "2.0.0",
            versionMatch: true,
            pluginErrors: [],
            channelsReady: true,
          },
        };
        await gateway.setMethodResponse("update.runs.get", { run });
        await gateway.setMethodResponse("update.status", { activeRun: null, lastRun: run });
        await gateway.emitGatewayEvent("update.run.changed", {
          runId: run.runId,
          phase: run.phase,
          status: run.status,
          updatedAtMs: run.updatedAtMs,
        });
        const headline = "✅ OpenClaw updated to 2.0.0.";
        await text(runView, headline).first().waitFor();
        await text(runView, "Gateway downtime: 1s.", false).waitFor();
        await text(
          runView.locator(".update-run-view__report-body"),
          "Integration 1: An optional integration needs attention. Review its configuration in Settings.",
          false,
        ).waitFor();
        expect(await runView.locator('[data-oracle][data-state="pass"]').count()).toBe(4);

        const reportBody = runView.locator(".update-run-view__report-body");
        const reportMetrics = await reportBody.evaluate((element) => ({
          height: element.clientHeight,
          contentHeight: element.scrollHeight,
          lineHeight: Number.parseFloat(getComputedStyle(element).lineHeight),
        }));
        expect(reportMetrics.height).toBeCloseTo(reportMetrics.lineHeight * 6, 0);
        expect(reportMetrics.contentHeight).toBeGreaterThan(reportMetrics.height);
        await reportBody.focus();
        await reportBody.press("End");
        await page.waitForFunction(
          (report) => report && report.scrollTop > 0,
          await reportBody.elementHandle(),
        );
        expect(await gateway.getRequests("update.run")).toHaveLength(1);

        await dialog
          .locator("openclaw-modal-actions")
          .getByRole("button", { name: "Close", exact: true })
          .click();
        await dialog.waitFor({ state: "detached" });
        await page
          .locator(".updates-timeline [data-run-id] .updates-event__title", {
            hasText: "Updated to 2.0.0",
          })
          .first()
          .waitFor();
      },
    );
  });
});
