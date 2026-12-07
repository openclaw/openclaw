// Control UI tests cover the Updates history, run breakdown and debug report through a mocked Gateway.
import path from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { createUpdateRunRecordFixture } from "../../../src/infra/update-run-record.test-support.ts";
import type { UpdateRunRecord } from "../../../src/infra/update-run-record.ts";
import { UpdateRunRecordSchema } from "../../../src/infra/update-run-schema.ts";
import type { MockGatewayWindow } from "../test-helpers/control-ui-e2e-contract.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";
import inPlaceFixture from "./updates-history-in-place.fixture.json" with { type: "json" };
import releaseGitFixture from "./updates-history-release-git.fixture.json" with { type: "json" };

const suite = createControlUiE2eSuite({
  name: "Control UI Updates history mocked Gateway E2E",
  startServerBeforeBrowser: true,
  unavailableMessage: (executablePath) =>
    `Playwright Chromium is not installed or cannot start at ${executablePath}. Run \`pnpm --dir ui exec playwright install --with-deps chromium\`.`,
});

const DAY = 24 * 60 * 60 * 1000;
const S = 1000;

// Sanitized copies of two real installs: in-place CLI updates with many Doctor warnings among
// skipped checks, and a release-managed Git install with daily same-version rebuilds and failures.
const inPlaceRuns = UpdateRunRecordSchema.array().parse(inPlaceFixture.runs);
const releaseGitRuns = UpdateRunRecordSchema.array().parse(releaseGitFixture.runs);

function phases(
  start: number,
  durations: Array<[string, number]>,
  status: UpdateRunRecord["steps"][number]["status"] = "completed",
) {
  let at = start;
  return durations.map(([step, ms]) => {
    const entry = { step, status, startedAtMs: at, endedAtMs: at + ms };
    at += ms;
    return entry;
  });
}

function seededRuns(now: number): UpdateRunRecord[] {
  const release = now - DAY;
  const releaseRun = createUpdateRunRecordFixture("6f0c3a1e-1d2b-4c3d-8e4f-5a6b7c8d9e01", {
    trigger: "control-ui",
    status: "succeeded",
    createdAtMs: release,
    updatedAtMs: release + 131 * S,
    finishedAtMs: release + 130 * S,
    downtimeMs: 26 * S,
    target: {
      channel: "stable",
      kind: "package",
      version: "2026.12.2",
      installationMethod: "npm-global",
    },
    before: { version: "2026.12.1" },
    after: { version: "2026.12.2" },
    admission: {
      owner: "candidate",
      checks: [
        { name: "config", status: "ok" },
        { name: "database-schema", status: "ok" },
        { name: "node-runtime", status: "ok" },
        { name: "plugin-availability", status: "warn" },
      ],
    },
    steps: [
      ...phases(release, [
        ["requested", S],
        ["staging", 91 * S],
        ["validating", 8 * S],
        ["activating", S],
        ["restarting", 28 * S],
      ]),
      ...phases(release + S, [
        ["prepare:pack", 48 * S],
        ["prepare:install", 43 * S],
      ]),
      {
        step: "plugins",
        status: "completed",
        startedAtMs: release + 131 * S,
        endedAtMs: release + 140 * S,
      },
    ],
  });
  const failedAt = now - 3 * DAY;
  const failedRun = createUpdateRunRecordFixture("6f0c3a1e-1d2b-4c3d-8e4f-5a6b7c8d9e02", {
    trigger: "campaign",
    status: "failed",
    reason: "install-failed",
    createdAtMs: failedAt,
    updatedAtMs: failedAt + 70 * S,
    finishedAtMs: failedAt + 70 * S,
    target: {
      channel: "stable",
      kind: "package",
      version: "2026.12.1",
      installationMethod: "npm-global",
    },
    before: { version: "2026.11.4" },
    steps: [
      ...phases(failedAt, [["requested", S]]),
      // Finishing a failed run also fails the enclosing phase, ahead of its command.
      ...phases(failedAt + S, [["staging", 68 * S]], "failed"),
      {
        step: "prepare:install",
        status: "failed",
        startedAtMs: failedAt + 20 * S,
        endedAtMs: failedAt + 69 * S,
        exitCode: 1,
        termination: "exit",
        failureFacts: [
          {
            check: "npm",
            code: "install-failed",
            npmErrorCode: "ECONNRESET",
            packageSpec: "openclaw@2026.12.1",
            message: "npm could not download the package.",
          },
        ],
      },
      // The release updater saves the failed command's output as the outcome step's detail.
      {
        step: "outcome",
        status: "failed",
        detail: "npm error code ECONNRESET\nnpm error network aborted",
      },
    ],
  });
  const rollbackAt = now - 5 * DAY;
  const rollbackRun = createUpdateRunRecordFixture("6f0c3a1e-1d2b-4c3d-8e4f-5a6b7c8d9e03", {
    trigger: "cli",
    status: "rolled-back",
    reason: "post-update-failed",
    createdAtMs: rollbackAt,
    updatedAtMs: rollbackAt + 150 * S,
    finishedAtMs: rollbackAt + 150 * S,
    downtimeMs: 41 * S,
    target: { channel: "beta", kind: "package", version: "2026.11.4-beta.2" },
    before: { version: "2026.11.3" },
    verification: { rollbackOutcome: { status: "succeeded", reason: "restored" } },
    steps: [
      ...phases(rollbackAt, [
        ["requested", S],
        ["staging", 70 * S],
        ["validating", 9 * S],
        ["activating", S],
        ["restarting", 30 * S],
      ]),
      {
        step: "prepare:pack",
        status: "completed",
        startedAtMs: rollbackAt + 2 * S,
        endedAtMs: rollbackAt + 40 * S,
      },
      {
        step: "verifying",
        status: "failed",
        startedAtMs: rollbackAt + 111 * S,
        endedAtMs: rollbackAt + 149 * S,
      },
    ],
  });
  const legacyAt = now - 9 * DAY;
  const legacyRun = createUpdateRunRecordFixture("6f0c3a1e-1d2b-4c3d-8e4f-5a6b7c8d9e04", {
    trigger: "cli",
    status: "succeeded",
    createdAtMs: legacyAt,
    updatedAtMs: legacyAt + 210 * S,
    finishedAtMs: legacyAt + 210 * S,
    target: { channel: "stable", kind: "package", version: "2026.11.3" },
    before: { version: "2026.11.2" },
    after: { version: "2026.11.3" },
    steps: [
      ...phases(legacyAt, [
        ["requested", S],
        ["staging", 150 * S],
        ["restarting", 45 * S],
        ["verifying", 10 * S],
      ]),
      {
        step: "global update",
        status: "completed",
        startedAtMs: legacyAt + 2 * S,
        endedAtMs: legacyAt + 150 * S,
      },
    ],
  });
  return [releaseRun, failedRun, rollbackRun, legacyRun];
}

const DEBUG_REPORT = [
  "## OpenClaw update debug report",
  "",
  "- Run ID: `6f0c3a1e-1d2b-4c3d-8e4f-5a6b7c8d9e02`",
  "- Trigger: campaign",
].join("\n");

async function openUpdates(
  page: Page,
  runs: UpdateRunRecord[],
  latest: UpdateRunRecord,
  serverVersion?: string,
) {
  const running = latest.status === "running";
  const gateway = await installMockGateway(page, {
    serverVersion,
    featureMethods: [
      "config.get",
      "update.status",
      "update.run",
      "update.runs.list",
      "update.runs.get",
    ],
    operatorScopes: ["operator.read", "operator.admin"],
    methodResponses: {
      "update.status": running ? { activeRun: latest } : { lastRun: latest },
      "update.runs.list": { runs },
      "update.runs.get": { run: runs[1], debugReport: DEBUG_REPORT },
    },
  });
  // The Gateway returns the newest `limit` runs, as the history list and the older table rely on.
  await page.addInitScript((ledger) => {
    const mock = (window as MockGatewayWindow).openclawControlUiE2eGateway!;
    mock.setRequestHandler("update.runs.list", ({ params, respond }) => {
      const limit =
        params &&
        typeof params === "object" &&
        "limit" in params &&
        typeof params.limit === "number"
          ? params.limit
          : ledger.length;
      respond({ runs: ledger.slice(0, limit) });
    });
  }, runs);
  expect((await page.goto(`${suite.server.baseUrl}settings/updates`))?.status()).toBe(200);
  await gateway.waitForRequest("update.runs.list");
  return gateway;
}

suite.define(() => {
  it.each([1280, 420])(
    "shows update history, breakdown and debug report at %i px",
    async (width) => {
      await suite.withPage(
        {
          colorScheme: "dark",
          ...createControlUiE2eContextOptions(),
          viewport: { width, height: 1000 },
        },
        async ({ page }) => {
          const runs = seededRuns(Date.now());
          const gateway = await openUpdates(page, runs, runs[0]!);
          const history = page.locator(".updates-history");
          await expect
            .poll(() => history.getByTestId("updates-history-summary").textContent())
            .toBe("Updated to 2026.12.2 in 2m 10s · Gateway was down 26s.");
          // The launcher's ready check, which ends the restart, is the release update's verification.
          const attempt = page.locator("openclaw-update-run-view").first();
          const checklist = attempt.locator(".update-run-view__phases");
          await expect
            .poll(() => checklist.locator('[data-step="restarting"]').getAttribute("data-status"))
            .toBe("completed");
          await attempt.screenshot({
            path: path.join(suite.artifactDir, `updates-latest-attempt-${width}.png`),
          });
          expect(await checklist.locator('[data-step="verifying"]').count()).toBe(0);
          expect(await history.locator(".updates-history__row").count()).toBe(4);
          // Dividers separate side-by-side updates from the older in-place one.
          expect(await history.locator(".updates-history__divider").allTextContents()).toEqual([
            "Side-by-side updates",
            "In-place updates",
          ]);
          const breakdown = history.locator(".updates-history__breakdown");
          expect(
            await breakdown
              .locator('[data-step="prepare:pack"] .updates-history__duration')
              .textContent(),
          ).toBe("48s");
          expect(
            await breakdown.locator('[data-step="other"] .updates-history__duration').textContent(),
          ).toBe("1s");
          expect(await breakdown.locator('[data-segment="restarting"]').count()).toBe(1);
          await history.screenshot({
            path: path.join(suite.artifactDir, `updates-history-success-${width}.png`),
          });

          await history.locator('[data-run-id="6f0c3a1e-1d2b-4c3d-8e4f-5a6b7c8d9e04"]').click();
          await expect.poll(() => breakdown.textContent()).toContain("Downtime not recorded");

          await history.locator('[data-run-id="6f0c3a1e-1d2b-4c3d-8e4f-5a6b7c8d9e03"]').click();
          const failure = history.locator(".updates-history__failure");
          await expect
            .poll(() => failure.textContent())
            .toContain("This update rolled back to 2026.11.3.");

          await history.locator('[data-run-id="6f0c3a1e-1d2b-4c3d-8e4f-5a6b7c8d9e02"]').click();
          await expect.poll(() => failure.textContent()).toContain("Failed at prepare:install.");
          expect(await failure.textContent()).toContain("ECONNRESET");
          // An older failure is history: it offers no retry or retry advice.
          expect(
            await failure.getByRole("button", { name: "Retry update", exact: true }).count(),
          ).toBe(0);
          expect(await failure.textContent()).not.toContain("Retry the update.");
          await failure.getByText("Error output", { exact: true }).click();
          expect(await failure.locator(".updates-history__stderr pre").textContent()).toContain(
            "npm error network aborted",
          );
          // A failed read (for example during a restart) leaves a working retry.
          const match = { debugReport: true };
          const after = await gateway.deferNext("update.runs.get", match);
          await history.getByRole("button", { name: "Copy debug report", exact: true }).click();
          await gateway.waitForRequest("update.runs.get", { after, match });
          await gateway.rejectDeferred(
            "update.runs.get",
            { code: "UNAVAILABLE", message: "update.runs.get unavailable during gateway restart" },
            { match },
          );
          const reportAlert = history.locator(".updates-history__report [role=alert]");
          await expect.poll(() => reportAlert.textContent()).toContain("gateway restart");
          await reportAlert.getByRole("button", { name: "Retry", exact: true }).click();
          const preview = history.getByLabel("Debug report", { exact: true });
          await expect.poll(() => preview.inputValue()).toBe(DEBUG_REPORT);
          const requests = await gateway.getRequests("update.runs.get");
          expect(requests.at(-1)?.params).toEqual({
            runId: "6f0c3a1e-1d2b-4c3d-8e4f-5a6b7c8d9e02",
            debugReport: true,
          });
          await history.screenshot({
            path: path.join(suite.artifactDir, `updates-history-failure-${width}.png`),
          });
        },
      );
    },
  );

  it("offers plugin advice for a plugin failure and names the live version after a rollback", async () => {
    const options = {
      colorScheme: "dark" as const,
      ...createControlUiE2eContextOptions(),
      viewport: { width: 1280, height: 1000 },
    };
    const now = Date.now();
    const pluginRun = createUpdateRunRecordFixture("6f0c3a1e-1d2b-4c3d-8e4f-5a6b7c8d9e06", {
      trigger: "control-ui",
      status: "succeeded",
      createdAtMs: now - 200 * S,
      updatedAtMs: now - 60 * S,
      finishedAtMs: now - 70 * S,
      target: { channel: "stable", kind: "package", version: "2026.12.2" },
      before: { version: "2026.12.1" },
      after: { version: "2026.12.2" },
      steps: [
        ...phases(now - 200 * S, [
          ["requested", S],
          ["staging", 90 * S],
          ["activating", S],
          ["restarting", 30 * S],
        ]),
        {
          step: "plugins",
          status: "failed",
          startedAtMs: now - 70 * S,
          endedAtMs: now - 60 * S,
          failureFacts: [
            {
              check: "plugins",
              code: "plugin-maintenance-retry",
              message: "Run `openclaw plugins update acme-widgets` to retry.",
            },
          ],
        },
      ],
    });
    // An interrupted preview settles as skipped, but it is a failed update, not a quiet check.
    const interruptedPreview = createUpdateRunRecordFixture(
      "6f0c3a1e-1d2b-4c3d-8e4f-5a6b7c8d9e07",
      {
        trigger: "control-ui",
        status: "skipped",
        reason: "interrupted",
        createdAtMs: now - 3600 * S,
        updatedAtMs: now - 3590 * S,
        finishedAtMs: now - 3590 * S,
        target: { channel: "stable", kind: "package", version: "2026.12.2" },
        before: { version: "2026.12.1" },
        steps: phases(now - 3600 * S, [["requested", 10 * S]], "skipped"),
      },
    );
    await suite.withPage(options, async ({ page }) => {
      // The newest in-place run's plugin failure stays selected over an older staged release.
      await openUpdates(page, [pluginRun, interruptedPreview, seededRuns(now)[0]!], pluginRun);
      const failure = page.locator(".updates-history .updates-history__failure");
      await expect
        .poll(() => failure.textContent())
        .toContain("Next: Run `openclaw plugins update acme-widgets` to retry.");
      expect(await page.locator(".updates-history__row").count()).toBe(3);
      expect(await page.locator(".updates-history__quiet").count()).toBe(0);
      expect(await failure.textContent()).toContain("Failed at plugins.");
      expect(await failure.textContent()).not.toContain("Retry the update.");
      // The core update finished; a core retry would not repair the plugin.
      expect(await failure.getByRole("button", { name: "Retry update", exact: true }).count()).toBe(
        0,
      );
      await page.locator(".updates-history").screenshot({
        path: path.join(suite.artifactDir, "updates-history-plugin-failure-1280.png"),
      });
    });

    const rollbackRun = seededRuns(now)[2]!;
    await suite.withPage(options, async ({ page }) => {
      // The latest run rolled back to 2026.11.3, but the live Gateway now runs another version.
      await openUpdates(page, [rollbackRun], rollbackRun, "2026.11.5");
      const failure = page.locator(".updates-history .updates-history__failure");
      await expect
        .poll(() => failure.textContent())
        .toContain("This update rolled back to 2026.11.3. Gateway is now running 2026.11.5.");
      expect(await failure.textContent()).not.toContain("Gateway is running 2026.11.3 again.");
      await page.locator(".updates-history").screenshot({
        path: path.join(suite.artifactDir, "updates-history-rollback-serving-1280.png"),
      });
    });
    await suite.withPage(options, async ({ page }) => {
      await openUpdates(page, [rollbackRun], rollbackRun, "2026.11.3");
      await expect
        .poll(() => page.locator(".updates-history .updates-history__failure").textContent())
        .toContain("Gateway is running 2026.11.3 again.");
    });
  });

  it("shows live elapsed time for the running update and hides the strip with one run", async () => {
    await suite.withPage(
      {
        colorScheme: "dark",
        ...createControlUiE2eContextOptions(),
        viewport: { width: 1280, height: 1000 },
      },
      async ({ page }) => {
        const now = Date.now();
        const running = createUpdateRunRecordFixture("6f0c3a1e-1d2b-4c3d-8e4f-5a6b7c8d9e05", {
          trigger: "control-ui",
          phase: "staging",
          status: "running",
          createdAtMs: now - 75 * S,
          updatedAtMs: now,
          finishedAtMs: null,
          target: { channel: "stable", kind: "package", version: "2026.12.2" },
          before: { version: "2026.12.1" },
          steps: [
            ...phases(now - 75 * S, [["requested", S]]),
            { step: "staging", status: "in_progress", startedAtMs: now - 74 * S },
            { step: "prepare:pack", status: "in_progress", startedAtMs: now - 60 * S },
          ],
        });
        await openUpdates(page, [running], running);
        const history = page.locator(".updates-history");
        await expect
          .poll(() =>
            history.locator('[data-step="prepare:pack"] .updates-history__duration').textContent(),
          )
          .toMatch(/^1m( \d+s)?$/u);
        expect(await history.locator(".updates-history__rows").count()).toBe(0);
        await expect
          .poll(() =>
            page
              .locator(
                '.update-run-view__phases [data-step="staging"] .update-run-view__step-status',
              )
              .textContent(),
          )
          .toMatch(/^In progress · 1m 1\ds$/u);
        await page.locator("main").screenshot({
          path: path.join(suite.artifactDir, "updates-history-running-1280.png"),
        });
      },
    );
  });

  it.each([1280, 420])("shows real-shaped update histories at %i px", async (width) => {
    const options = {
      colorScheme: "dark" as const,
      ...createControlUiE2eContextOptions(),
      // Tall enough that each history screenshot fits without scrolling the app's main pane.
      viewport: { width, height: 3200 },
    };
    const shot = (page: Page, name: string) =>
      page.locator(".updates-history").screenshot({
        path: path.join(suite.artifactDir, `updates-real-${name}-${width}.png`),
      });
    // In-place CLI updates with Doctor warnings among skipped dry runs and Control UI checks.
    await suite.withPage(options, async ({ page }) => {
      await openUpdates(page, inPlaceRuns, inPlaceRuns[0]!);
      const history = page.locator(".updates-history");
      await expect
        .poll(() => history.getByTestId("updates-history-summary").textContent())
        .toBe("Updated to 2026.11.10 in 52m 6s.");
      expect(await history.locator(".updates-history__row").count()).toBe(3);
      const quiet = history.locator(".updates-history__quiet");
      expect(await quiet.textContent()).toMatch(
        /^\+ Checks and rebuilds with no version change \(6\) · Sep \d+ – Sep \d+$/u,
      );
      const breakdown = history.locator(".updates-history__breakdown");
      expect(await breakdown.getAttribute("data-run-id")).toBe(inPlaceRuns[0]!.runId);
      // Only a total was recorded: no stage bar, step list, admission chips or "Other".
      expect(await breakdown.locator(".updates-history__unstaged").textContent()).toBe(
        "Total 52m 6s. Stage timings weren't recorded for this update.",
      );
      expect(
        await breakdown
          .locator(".updates-history__stack, .updates-history__step, .updates-history__chip")
          .count(),
      ).toBe(0);
      const warningCount = inPlaceRuns[0]!.steps.filter((step) =>
        step.step.startsWith("warning:"),
      ).length;
      const warnings = breakdown.locator(".updates-history__warnings");
      expect(await warnings.locator("> summary").textContent()).toBe(`Warnings (${warningCount})`);
      // The automation warnings differ only in name and id: one line with their count.
      await warnings.locator("> summary").click();
      expect(await warnings.locator(".updates-history__warning-count").allTextContents()).toEqual([
        `${warningCount - 1}×`,
        "1×",
      ]);
      expect(await warnings.locator(".updates-history__warning-text").first().textContent()).toBe(
        "Inference account was not migrated: The saved account no longer matches and no usable upgrade receipt proves it is the same account.",
      );
      expect(await history.textContent()).not.toMatch(/an unknown version|—/u);
      await shot(page, "in-place");
      await quiet.click();
      expect(await history.locator(".updates-history__row").count()).toBe(9);
      await shot(page, "in-place-quiet");
    });
    // A release-managed Git install: daily same-version rebuilds, failed runs, and ledger notes.
    await suite.withPage(options, async ({ page }) => {
      await openUpdates(page, releaseGitRuns, releaseGitRuns[0]!);
      const history = page.locator(".updates-history");
      await expect
        .poll(() => history.getByTestId("updates-history-summary").textContent())
        .toBe("Updated to 2026.12.2 in 17m 23s.");
      // The newest 25 runs hold 10 same-version rebuilds or skipped checks and 15 version changes
      // or failures (a same-version rebuild whose plugin step failed counts); the list shows 10.
      expect(await history.locator(".updates-history__quiet").textContent()).toContain("(10)");
      expect(await history.locator(".updates-history__row").count()).toBe(10);
      const breakdown = history.locator(".updates-history__breakdown");
      expect(await breakdown.getAttribute("data-run-id")).toBe(releaseGitRuns[0]!.runId);
      // Ledger notes leave the stage list: only timed stages and their sub-steps remain.
      expect(
        await breakdown
          .locator(
            '[data-step^="warning:"], [data-step^="notice:"], [data-step^="diagnostic:"], [data-step^="finalize:"], [data-step="post-activation doctor inspections"]',
          )
          .count(),
      ).toBe(0);
      expect(await breakdown.locator(".updates-history__step").count()).toBeGreaterThan(3);
      await shot(page, "release-git");

      const failedRelease = releaseGitRuns.find(
        (run) =>
          run.status === "failed" && run.steps.some((step) => step.step.startsWith("prepare:")),
      )!;
      await history.locator(`button[data-run-id="${failedRelease.runId}"]`).click();
      await expect.poll(() => breakdown.getAttribute("data-run-id")).toBe(failedRelease.runId);
      expect(await history.locator(".updates-history__failure").textContent()).toContain(
        "Failed at restarting.",
      );
      await shot(page, "release-failed");

      // The older table lists every remaining update, including runs past the first read.
      await history.getByRole("button", { name: "Show older updates", exact: true }).click();
      await expect.poll(() => history.locator(".updates-history__older tbody tr").count()).toBe(8);
      // An older in-place update, selected from that table, keeps its recorded stages.
      const legacy = releaseGitRuns.find(
        (run) =>
          run.status === "succeeded" &&
          !run.before.version &&
          !run.steps.some((step) => step.step.startsWith("prepare:")),
      )!;
      await history.locator(`tr[data-run-id="${legacy.runId}"] button`).click();
      await expect.poll(() => breakdown.getAttribute("data-run-id")).toBe(legacy.runId);
      expect(await breakdown.locator(".updates-history__step").count()).toBeGreaterThan(1);
      await shot(page, "release-legacy");
    });
  });
});
