// Control UI tests cover the Updates history, run breakdown and debug report through a mocked Gateway.
import path from "node:path";
import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import { createUpdateRunRecordFixture } from "../../../src/infra/update-run-record.test-support.ts";
import type { UpdateRunRecord } from "../../../src/infra/update-run-record.ts";
import { UpdateRunRecordSchema } from "../../../src/infra/update-run-schema.ts";
import type { MockGatewayWindow } from "../test-helpers/control-ui-e2e-contract.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { observeLayoutShifts } from "../test-helpers/control-ui-layout-shift.ts";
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

type UpdatesScenario = Pick<
  Parameters<typeof installMockGateway>[1] & object,
  "serverVersion" | "updateAvailable" | "updateSchedule"
>;

async function openUpdates(
  page: Page,
  runs: UpdateRunRecord[],
  latest: UpdateRunRecord | null,
  scenario: UpdatesScenario = {},
  route = "settings/updates",
) {
  const running = latest?.status === "running";
  const gateway = await installMockGateway(page, {
    ...scenario,
    featureMethods: [
      "config.get",
      "update.status",
      "update.run",
      "update.runs.list",
      "update.runs.get",
    ],
    operatorScopes: ["operator.read", "operator.admin"],
    methodResponses: {
      "update.status": {
        ...(running ? { activeRun: latest } : { lastRun: latest }),
        ...(scenario.updateAvailable ? { updateAvailable: scenario.updateAvailable } : {}),
        ...(scenario.updateSchedule ? { schedule: scenario.updateSchedule } : {}),
      },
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
  expect((await page.goto(`${suite.server.baseUrl}${route}`))?.status()).toBe(200);
  await gateway.waitForRequest("update.runs.list");
  return gateway;
}

const pageOptions = (width: number, colorScheme: "dark" | "light" = "dark") => ({
  colorScheme,
  ...createControlUiE2eContextOptions(),
  viewport: { width, height: 1400 },
});
const available = { channel: "stable", currentVersion: "2026.12.2", latestVersion: "2026.12.3" };
const shot = (page: Page, name: string) =>
  page.locator("main").screenshot({ path: path.join(suite.artifactDir, `${name}.png`) });
const steps = (root: Locator) =>
  root
    .locator(".updates-steps [data-step]")
    .evaluateAll((items) =>
      items.map(
        (item) =>
          `${item.getAttribute("data-step")}:${item.getAttribute("data-status")}:${item.querySelector(".updates-steps__detail")?.textContent}`,
      ),
    );

suite.define(() => {
  it("restores the independently scrolled Updates history on browser Forward", async () => {
    await suite.withPage(
      { ...pageOptions(390), viewport: { width: 390, height: 844 } },
      async ({ page }) => {
        const gateway = await openUpdates(page, releaseGitRuns, releaseGitRuns[0]!, {
          serverVersion: "2026.12.2",
        });
        const pane = page.locator("main#control-ui-main");
        const showAll = pane.getByRole("link", { name: "Show all updates" });
        const rows = pane.locator("[data-run-id]");
        const readRows = () =>
          rows.evaluateAll((items) => items.map((item) => item.getAttribute("data-run-id")));
        const readTop = () => pane.evaluate((element) => element.scrollTop);
        await showAll.click();
        await page.waitForURL((url) => url.searchParams.get("tab") === "history");
        await expect.poll(() => rows.count()).toBeGreaterThanOrEqual(18);
        const orderedHistory = await readRows();
        const bounds = await pane.boundingBox();
        if (!bounds) {
          throw new Error("Updates main pane is not visible");
        }
        await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
        await page.mouse.wheel(0, 825);
        await expect.poll(readTop).toBe(825);

        await page.goBack();
        await showAll.waitFor();
        expect(await readTop()).not.toBe(825);
        await page.goForward();
        await page.waitForURL((url) => url.searchParams.get("tab") === "history");
        await expect.poll(readRows).toEqual(orderedHistory);
        await expect.poll(readTop).toBe(825);
        expect(await gateway.getRequests("update.runs.list")).toContainEqual(
          expect.objectContaining({ params: { limit: 100 } }),
        );
      },
    );
  });

  it.each([1280, 820, 400])(
    "shows the timeline, past update details and the debug report at %i px",
    async (width) => {
      await suite.withPage(pageOptions(width), async ({ page }) => {
        const runs = seededRuns(Date.now());
        const gateway = await openUpdates(page, runs, runs[0]!, {
          serverVersion: "2026.12.2",
          updateAvailable: available,
        });
        // From the first paint: the ledger and the status read settle without moving content.
        await page.locator(".updates-facts").waitFor();
        const shifts = await observeLayoutShifts(page);
        const timeline = page.locator(".updates-timeline");
        const current = timeline.locator("> .updates-event").first();
        await expect
          .poll(() => current.locator(".updates-event__title").textContent())
          .toBe("2026.12.3 is available");
        expect(
          await current
            .getByRole("button", { name: "Update and restart", exact: true })
            .getAttribute("class"),
        ).toContain("primary");
        // The three newest updates; the older in-place one waits behind Show all.
        await expect.poll(() => timeline.locator("[data-run-id]").count()).toBe(3);
        expect(
          await timeline.locator("[data-run-id] .updates-event__title").allTextContents(),
        ).toEqual([
          "Updated to 2026.12.2",
          "Update to 2026.12.1 didn’t finish",
          "Update to 2026.11.4-beta.2 rolled back",
        ]);
        const success = timeline.locator(`[data-run-id="${runs[0]!.runId}"]`);
        expect(await success.locator(".updates-event__meta span").allTextContents()).toEqual([
          "from 2026.12.1",
          "2m 10s",
          "Gateway offline 26s",
          "Control UI",
        ]);
        // The estimate is shown once, in the facts, in whole minutes.
        expect(await page.locator(".updates-facts").textContent()).toContain(
          "Typical updateAbout 3m",
        );
        await success.getByText("Show details", { exact: true }).click();
        // A release update's launcher ready check ends the restart, so Verify reads Done.
        expect(await steps(success)).toEqual([
          "prepare:done:1m 32s",
          "check:done:8s",
          "restart:done:Offline 26s",
          "verify:done:Done",
        ]);
        await shot(page, `updates-available-${width}`);

        const failed = timeline.locator(`[data-run-id="${runs[1]!.runId}"]`);
        expect(await failed.locator(".updates-event__body").textContent()).toBe(
          "The update stopped before it finished. Nothing changed, and your chats kept running.",
        );
        await failed.getByText("Show details", { exact: true }).click();
        expect((await steps(failed))[0]).toBe("prepare:failed:Failed after 1m 9s");
        // An older failure is history: it offers no retry.
        expect(
          await failed.getByRole("button", { name: "Retry update", exact: true }).count(),
        ).toBe(0);
        await failed.getByText("Error output", { exact: true }).click();
        expect(await failed.locator(".updates-output pre").textContent()).toContain(
          "npm error network aborted",
        );
        // A failed read (for example during a restart) leaves a working retry.
        const match = { debugReport: true };
        const after = await gateway.deferNext("update.runs.get", match);
        await failed.getByRole("button", { name: "Copy debug report", exact: true }).click();
        await gateway.waitForRequest("update.runs.get", { after, match });
        await gateway.rejectDeferred(
          "update.runs.get",
          { code: "UNAVAILABLE", message: "update.runs.get unavailable during gateway restart" },
          { match },
        );
        const reportAlert = failed.locator(".updates-report [role=alert]");
        await expect.poll(() => reportAlert.textContent()).toContain("gateway restart");
        await reportAlert.getByRole("button", { name: "Retry", exact: true }).click();
        const preview = failed.getByLabel("Debug report", { exact: true });
        await expect.poll(() => preview.inputValue()).toBe(DEBUG_REPORT);
        expect((await gateway.getRequests("update.runs.get")).at(-1)?.params).toEqual({
          runId: runs[1]!.runId,
          debugReport: true,
        });
        await shot(page, `updates-past-failure-${width}`);

        const result = await shifts.evaluate((probe) => probe.read());
        await import("node:fs/promises").then((fs) =>
          fs.writeFile(
            path.join(suite.artifactDir, `shifts-${width}.json`),
            JSON.stringify(result, null, 1),
          ),
        );
        // Below 900 px the facts sit under the timeline and stay usable while past updates load,
        // so they move down once when the history arrives; beside the timeline nothing moves.
        if (width > 900) {
          expect(result.value, `layout shift at ${width}px`).toBeLessThan(0.01);
        }

        // Show all: every update grouped by month, including the older in-place one.
        await timeline.getByRole("link", { name: "Show all updates" }).click();
        await page.waitForURL("**/settings/updates?tab=history");
        await expect.poll(() => timeline.locator("[data-run-id]").count()).toBe(4);
        expect(await timeline.locator(".updates-month").count()).toBeGreaterThan(0);
        expect((await gateway.getRequests("update.runs.list")).at(-1)?.params).toEqual({
          limit: 100,
        });
        await shot(page, `updates-history-${width}`);
      });
    },
  );

  it("leads a current failure with its recovery and stays responsive", async () => {
    const now = Date.now();
    const runs = seededRuns(now);
    await suite.withPage(pageOptions(1280), async ({ page }) => {
      await openUpdates(page, [runs[1]!, runs[0]!], runs[1]!);
      const current = page.locator(".updates-timeline > .updates-event").first();
      await expect
        .poll(() => current.locator(".updates-event__title").textContent())
        .toBe("Couldn’t update to 2026.12.1");
      // A network failure leads with Retry.
      const retry = current.getByRole("button", { name: "Retry update", exact: true });
      expect(await retry.getAttribute("class")).toContain("primary");
      expect(await retry.isEnabled()).toBe(true);
      await current.getByText("Show details", { exact: true }).click();
      expect((await steps(current))[0]).toBe("prepare:failed:Failed after 1m 9s");
      // Internal step names and codes stay in the debug report.
      expect(await current.textContent()).not.toMatch(/prepare:install|install-failed/u);
      await shot(page, "updates-failed-1280");
    });
    // A plugin failure leads with Ask OpenClaw: a retry runs into the same plugin.
    const pluginRun = createUpdateRunRecordFixture("6f0c3a1e-1d2b-4c3d-8e4f-5a6b7c8d9e06", {
      trigger: "control-ui",
      status: "failed",
      reason: "plugin-failed",
      origin: { cause: "plugin-failed" },
      createdAtMs: now - 200 * S,
      updatedAtMs: now - 60 * S,
      finishedAtMs: now - 60 * S,
      target: { channel: "stable", kind: "package", version: "2026.12.3" },
      before: { version: "2026.12.2" },
      steps: [
        ...phases(now - 200 * S, [
          ["requested", S],
          ["staging", 90 * S],
          ["validating", 9 * S],
        ]),
        {
          step: "plugins",
          status: "failed",
          startedAtMs: now - 100 * S,
          endedAtMs: now - 60 * S,
          failureFacts: [
            {
              check: "plugins",
              code: "plugin-load-failed",
              pluginId: "acme-widgets",
              message: "acme-widgets didn’t load.",
            },
          ],
        },
      ],
    });
    await suite.withPage(pageOptions(1280, "light"), async ({ page }) => {
      const gateway = await installMockGateway(page, {
        featureMethods: [
          "config.get",
          "update.status",
          "update.run",
          "update.runs.list",
          "update.runs.get",
          "openclaw.chat",
        ],
        operatorScopes: ["operator.read", "operator.write", "operator.admin"],
        methodResponses: {
          "update.status": { lastRun: pluginRun },
          "update.runs.list": { runs: [pluginRun] },
          "update.runs.get": { run: pluginRun },
        },
      });
      expect((await page.goto(`${suite.server.baseUrl}settings/updates`))?.status()).toBe(200);
      await gateway.waitForRequest("update.runs.list");
      const current = page.locator(".updates-timeline > .updates-event").first();
      await expect
        .poll(() => current.locator(".updates-event__body").first().textContent())
        .toContain("The acme-widgets plugin didn’t load in the new version.");
      const ask = current.getByRole("button", { name: "Ask OpenClaw", exact: true });
      await expect.poll(() => ask.getAttribute("class")).toContain("primary");
      expect(
        await current
          .getByRole("button", { name: "Retry update", exact: true })
          .getAttribute("class"),
      ).not.toContain("primary");
      expect(await gateway.getRequests("update.run")).toHaveLength(0);
      await shot(page, "updates-plugin-failure-light-1280");
    });
  });

  it("shows a running update, then the restart", async () => {
    const now = Date.now();
    const running = createUpdateRunRecordFixture("6f0c3a1e-1d2b-4c3d-8e4f-5a6b7c8d9e05", {
      trigger: "control-ui",
      phase: "staging",
      status: "running",
      createdAtMs: now - 75 * S,
      updatedAtMs: now,
      finishedAtMs: null,
      target: { channel: "stable", kind: "package", version: "2026.12.3" },
      before: { version: "2026.12.2" },
      steps: [
        ...phases(now - 75 * S, [["requested", S]]),
        { step: "staging", status: "in_progress", startedAtMs: now - 74 * S },
      ],
    });
    const restarting = createUpdateRunRecordFixture(running.runId, {
      ...running,
      phase: "restarting",
      steps: [
        ...phases(now - 75 * S, [
          ["requested", S],
          ["staging", 60 * S],
          ["validating", 5 * S],
          ["activating", S],
        ]),
        { step: "restarting", status: "in_progress", startedAtMs: now - 8 * S },
      ],
    });
    for (const [run, title, current, note] of [
      [running, "Updating to 2026.12.3", "prepare:current", "You can leave this page."],
      [restarting, "Gateway is restarting", "restart:current", "reconnects on its own"],
    ] as const) {
      await suite.withPage(pageOptions(1280), async ({ page }) => {
        await openUpdates(page, [run, ...seededRuns(now)], run);
        const event = page.locator(".updates-timeline > .updates-event").first();
        await expect.poll(() => event.locator(".updates-event__title").textContent()).toBe(title);
        await expect
          .poll(async () => (await steps(event)).find((step) => step.includes(":current")))
          .toMatch(new RegExp(`^${current}:`, "u"));
        expect(await event.textContent()).toContain(note);
        expect(await event.getByRole("button").count()).toBe(0);
        await shot(page, `updates-${run.phase}-1280`);
      });
    }
  });

  it("names the install and channel for Git, immutable and extended-stable installs", async () => {
    const runs = seededRuns(Date.now());
    const git = {
      channel: "dev",
      currentVersion: "2026.12.2",
      latestVersion: "2026.12.2",
      currentSha: "a".repeat(40),
      repositoryUrl: "https://github.com/example/openclaw",
    };
    await suite.withPage(pageOptions(1280, "light"), async ({ page }) => {
      await openUpdates(page, runs, runs[0]!, {
        serverVersion: "2026.12.2",
        updateAvailable: git,
        updateSchedule: {
          channel: "dev",
          autoEnabled: false,
          install: {
            kind: "git",
            git: { status: "behind", ...git, upstreamSha: "c".repeat(40), commitsBehind: 5 },
          },
        },
      });
      const current = page.locator(".updates-timeline > .updates-event").first();
      await expect
        .poll(() => current.locator(".updates-event__title").textContent())
        .toBe("5 new commits on main");
      expect(
        await current.getByRole("link", { name: "Compare on GitHub" }).getAttribute("target"),
      ).toBe("_blank");
      expect(await page.locator(".updates-facts").textContent()).toContain(
        "Installed asGit checkout on main",
      );
      await shot(page, "updates-git-light-1280");
    });
    await suite.withPage(pageOptions(390), async ({ page }) => {
      await openUpdates(page, runs, runs[0]!, {
        serverVersion: "2026.12.2",
        updateSchedule: {
          channel: "extended-stable",
          autoEnabled: false,
          install: { kind: "immutable" },
        },
      });
      const facts = page.locator(".updates-facts");
      await expect.poll(() => facts.textContent()).toContain("Installed asImmutable release");
      expect(await facts.textContent()).toContain(
        "Extended stable reports available releases but never installs",
      );
      // The facts column drops below the timeline on a phone.
      const timelineBox = await page.locator(".updates-timeline").boundingBox();
      const factsBox = await facts.boundingBox();
      expect(factsBox!.y).toBeGreaterThan(timelineBox!.y + timelineBox!.height - 1);
      await shot(page, "updates-immutable-390");
    });
  });

  it.each([1280, 1024, 390])(
    "keeps long plugin output inside the timeline at %i px",
    async (width) => {
      const now = Date.now();
      const source = `/var/lib/openclaw-team-example/${"workspaces/shared/plugins/".repeat(6)}dist`;
      const run = createUpdateRunRecordFixture("6f0c3a1e-1d2b-4c3d-8e4f-5a6b7c8d9e09", {
        trigger: "api",
        status: "succeeded",
        createdAtMs: now - 600 * S,
        updatedAtMs: now,
        finishedAtMs: now,
        target: { kind: "git", version: "2026.12.3", sha: "b".repeat(40) },
        before: { version: "2026.12.3", sha: "a".repeat(40) },
        after: { version: "2026.12.3" },
        steps: [
          ...phases(now - 600 * S, [
            ["requested", S],
            ["staging", 190 * S],
            ["validating", S],
          ]),
          {
            step: "plugins",
            status: "failed",
            detail: [
              `Plugin "team-birdclaw" is operator-managed by plugins.load.paths. Source: ${source}.`,
              'Plugin "linear" requires capability consent. Re-run the same "openclaw plugins update" command with --accept-capabilities, keeping its source and other options.',
            ].join("\n"),
            failureFacts: [
              {
                check: "plugins",
                code: "plugin-maintenance-retry",
                message: "Run `openclaw plugins update linear` to retry.",
              },
            ],
          },
        ],
      });
      await suite.withPage(pageOptions(width), async ({ page }) => {
        const commits = [
          "fix: restore New Agent and prompt-cache CI fixtures (#214642)",
          "chore(workers): log large startup frame writes so a slow gateway boot points at the frame that held it (#214777)",
        ].map((subject, index) => ({ sha: `${index}4481bf3`.padEnd(40, "0"), subject }));
        const git = {
          channel: "dev",
          currentVersion: "2026.12.3",
          latestVersion: "2026.12.3",
          currentSha: "a".repeat(40),
          upstreamSha: "c".repeat(40),
          commitsBehind: 15,
        };
        await openUpdates(page, [run, ...seededRuns(now)], run, {
          serverVersion: "2026.12.3",
          updateAvailable: { ...git, commits },
          updateSchedule: {
            channel: "dev",
            autoEnabled: true,
            install: { kind: "git", git: { status: "behind", ...git } },
          },
        });
        const entry = page.locator(`[data-run-id="${run.runId}"]`);
        await entry.getByText("Show details", { exact: true }).click();
        await entry.getByText("Plugin messages", { exact: true }).click();
        expect(await entry.locator(".updates-event__title").textContent()).toBe(
          "Updated to 2026.12.3 (bbbbbbb), but some plugins need attention",
        );
        expect(await entry.textContent()).not.toContain("plugin-maintenance-retry");
        const layout = await page.evaluate(() => {
          const right = document.querySelector(".updates-layout")!.getBoundingClientRect().right;
          return {
            overflow: Math.max(
              ...[...document.querySelectorAll(".updates-layout *")].map(
                (element) => element.getBoundingClientRect().right - right,
              ),
            ),
            // Each short commit hash renders as one line box beside its subject.
            hashLines: [...document.querySelectorAll(".updates-commits code")].map((element) => {
              const range = document.createRange();
              range.selectNodeContents(element);
              return new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size;
            }),
            factTitles: Math.min(
              ...[...document.querySelectorAll(".updates-facts .settings-row__text")].map(
                (element) => element.getBoundingClientRect().width,
              ),
            ),
          };
        });
        expect(layout.overflow).toBeLessThanOrEqual(0);
        expect(layout.hashLines).toEqual([1, 1]);
        // A fact's title keeps its words on one line instead of one letter per line.
        expect(layout.factTitles).toBeGreaterThan(40);
        await shot(page, `updates-long-output-${width}`);
      });
    },
  );

  it("folds checks and same-version rebuilds in real-shaped histories", async () => {
    await suite.withPage(pageOptions(1280), async ({ page }) => {
      await openUpdates(page, inPlaceRuns, inPlaceRuns[0]!);
      const timeline = page.locator(".updates-timeline");
      await expect.poll(() => timeline.locator("[data-run-id]").count()).toBe(3);
      expect(await timeline.textContent()).toContain("6 checks with no new version");
      // In-place CLI updates record only a total.
      const latest = timeline.locator(`[data-run-id="${inPlaceRuns[0]!.runId}"]`);
      expect(await latest.locator(".updates-event__meta").textContent()).toContain("52m 6s");
      await shot(page, "updates-real-in-place-1280");
    });
    await suite.withPage(pageOptions(1280), async ({ page }) => {
      await openUpdates(
        page,
        releaseGitRuns,
        releaseGitRuns[0]!,
        {},
        "settings/updates?tab=history",
      );
      const timeline = page.locator(".updates-timeline");
      await expect.poll(() => timeline.locator("[data-run-id]").count()).toBe(18);
      expect(await timeline.locator(".updates-month").allTextContents()).toEqual([
        "December 2026",
        "November 2026",
      ]);
      expect(await timeline.textContent()).toContain("12 checks with no new version");
      expect(await page.locator(".updates-facts").textContent()).toContain("Typical update");
      await shot(page, "updates-real-release-git-history-1280");
    });
  });
});
