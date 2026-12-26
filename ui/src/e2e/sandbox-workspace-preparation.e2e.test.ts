import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import type { SandboxWorkspacePreparation } from "../../../src/shared/sandbox-workspace-preparation.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { installMockGateway, startControlUiE2eServer } from "../test-helpers/control-ui-e2e.ts";
import { observeLayoutShifts } from "../test-helpers/control-ui-layout-shift.ts";
import { openChatSidePanelType } from "./chat-side-panel.test-support.ts";
import {
  createControlUiE2eSuite,
  createControlUiE2eContextOptions,
} from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Sandbox workspace preparation visibility",
  startServer: () => startControlUiE2eServer(undefined, { source: true }),
  startServerBeforeBrowser: true,
});
const updateStatus = {
  sentinel: null,
  updateAvailable: null,
  schedule: { channel: "stable", autoEnabled: false, install: { kind: "package" } },
};
const updateMethods = ["config.get", "update.status", "update.runs.list", "status"];
const states: SandboxWorkspacePreparation[] = [
  { state: "pending", completed: 0, remaining: 3, warnings: [] },
  {
    state: "running",
    completed: 1,
    remaining: 2,
    operation: "Preparing workspace files",
    warnings: [],
  },
  {
    state: "blocked",
    completed: 2,
    remaining: 1,
    warnings: ["Restore the original sandbox engine for workspace /example/sandboxes."],
  },
  { state: "completed", completed: 3, remaining: 0, warnings: [] },
];

async function saveFrame(
  name: string,
  page: Page,
  frame: Awaited<ReturnType<typeof takeControlUiScreenshotFrame>>,
) {
  await writeFile(path.join(suite.artifactDir, `${name}.png`), frame.png);
  await writeFile(
    path.join(suite.artifactDir, `${name}.json`),
    JSON.stringify({
      viewport: page.viewportSize(),
      scale: await page.evaluate(() => window.devicePixelRatio),
      bounds: frame.elements.map((element) => element.bounds),
    }),
  );
}

suite.define(() => {
  it.each([400, 820, 1280])(
    "keeps Updates controls in place during preparation at %i px",
    async (width) => {
      await suite.withPage(
        { ...createControlUiE2eContextOptions(), viewport: { width, height: 900 } },
        async ({ page }) => {
          await page.clock.install();
          const statusParams = { includeChannelSummary: false };
          const gateway = await installMockGateway(page, {
            featureMethods: updateMethods,
            operatorScopes: ["operator.read", "operator.admin"],
            deferredRequests: [{ method: "status", match: statusParams }],
            methodResponses: { "update.status": updateStatus, "update.runs.list": { runs: [] } },
          });
          await page.goto(`${suite.server.baseUrl}settings/updates`);
          const timeline = page.locator(".updates-timeline");
          const facts = page.locator(".updates-facts");
          await timeline.getByText("Up to date", { exact: true }).waitFor();
          await facts.waitFor();
          await gateway.waitForRequest("status", { match: statusParams });
          await page.evaluate(() => document.fonts.ready);
          await page.screenshot();
          const bounds = () => Promise.all([timeline.boundingBox(), facts.boundingBox()]);
          const initial = await bounds();
          const shifts = await observeLayoutShifts(page);
          const heading = page.getByRole("heading", { name: "Sandbox workspaces", exact: true });
          await gateway.resolveDeferred(
            "status",
            {
              sandboxWorkspacePreparation: {
                state: "pending",
                completed: 0,
                remaining: 0,
                warnings: [],
              },
            },
            { match: statusParams },
          );
          await page.clock.runFor(50);
          expect(await heading.count()).toBe(0);
          await timeline.getByText("Up to date", { exact: true }).waitFor();
          for (const status of states) {
            const response = { sandboxWorkspacePreparation: status };
            await gateway.setMethodResponse("status", response);
            await page.clock.fastForward(status.state === "completed" ? 60_001 : 5_001);
            if (status.state === "completed") {
              await expect.poll(() => heading.count()).toBe(0);
              await timeline.getByText("Up to date", { exact: true }).waitFor();
            } else {
              await page
                .getByText(`${status.completed} ready, ${status.remaining} remaining`, {
                  exact: false,
                })
                .waitFor();
            }
            await page.screenshot();
            expect(await bounds()).toEqual(initial);
          }
          expect(await shifts.evaluate((probe) => probe.read())).toMatchObject({ value: 0 });
          await shifts.evaluate((probe) => probe.stop());
        },
      );
    },
  );

  it("keeps the Updates page quiet when no preparation is recorded", async () => {
    await suite.withPage(
      { ...createControlUiE2eContextOptions(), viewport: { width: 1280, height: 900 } },
      async ({ page }) => {
        await page.clock.install();
        const gateway = await installMockGateway(page, {
          featureMethods: updateMethods,
          operatorScopes: ["operator.read", "operator.admin"],
          methodResponses: { "update.status": updateStatus, "update.runs.list": { runs: [] } },
        });
        await page.goto(`${suite.server.baseUrl}settings/updates`);
        const timeline = page.locator(".updates-timeline");
        await timeline.waitFor();
        await timeline.getByText("Up to date", { exact: true }).waitFor();
        const statusParams = { includeChannelSummary: false };
        await gateway.waitForRequest("status", { match: statusParams });
        const requests = await gateway.getRequests("status", statusParams);
        await page.clock.fastForward(15_001);
        expect(await gateway.getRequests("status", statusParams)).toHaveLength(requests.length);
        expect(
          await page.getByRole("heading", { name: "Sandbox workspaces", exact: true }).count(),
        ).toBe(0);
        const frame = await takeControlUiScreenshotFrame(page, timeline, [], {
          animations: "disabled",
          elements: [timeline],
        });
        await saveFrame("no-preparation", page, frame);
      },
    );
  });

  it.each([
    { layout: "mobile", width: 390, height: 844 },
    { layout: "desktop", width: 1280, height: 900 },
  ])("uses ordinary Files loading copy ($layout)", async (viewport) => {
    await suite.withPage({ ...createControlUiE2eContextOptions(), viewport }, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        historyMessages: [],
        heldMethods: ["sessions.files.list"],
        methodResponses: {
          "artifacts.list": { artifacts: [] },
          "sessions.files.list": {
            sessionKey: "main",
            root: "/workspace",
            files: [],
            browser: { path: "", entries: [] },
          },
        },
      });
      await page.goto(`${suite.server.baseUrl}chat`);
      await openChatSidePanelType(page, "Files");
      await gateway.waitForRequest("sessions.files.list");
      const panel = page.locator(
        viewport.layout === "mobile" ? ".chat-workspace-mobile" : ".workspace-desktop",
      );
      const message = "Loading workspace files";
      const loading = panel.getByRole("status", { name: message, exact: true });
      await loading.waitFor();
      const proof = loading.getByText(message, { exact: true });
      await proof.waitFor();
      const frame = await takeControlUiScreenshotFrame(page, panel, [proof], {
        animations: "disabled",
        elements: [proof],
      });
      await saveFrame(`first-access-${viewport.layout}`, page, frame);
      await gateway.resolveDeferred("sessions.files.list");
      await loading.waitFor({ state: "hidden" });
      if (viewport.layout === "mobile") {
        await panel.getByText("No files match this filter.", { exact: true }).waitFor();
      } else {
        await panel.locator(".workspace-desktop__catalog").waitFor();
      }
    });
  });

  it("shows blocked preparation and clears completed preparation with recovery notes", async () => {
    await suite.withPage(
      { ...createControlUiE2eContextOptions(), viewport: { width: 1280, height: 900 } },
      async ({ page }) => {
        await page.clock.install();
        const gateway = await installMockGateway(page, {
          operatorScopes: ["operator.read", "operator.admin"],
          featureMethods: updateMethods,
          methodResponses: {
            "update.status": updateStatus,
            "update.runs.list": { runs: [] },
            status: { sandboxWorkspacePreparation: states[0] },
          },
        });
        await page.goto(`${suite.server.baseUrl}settings/updates`);
        await page.getByText("Up to date", { exact: true }).waitFor();
        await gateway.waitForRequest("status", { match: { includeChannelSummary: false } });
        const section = page
          .getByRole("heading", { name: "Sandbox workspaces", exact: true })
          .locator("xpath=ancestor::section[1]");
        for (const status of states.slice(0, 3)) {
          await gateway.setMethodResponse("status", { sandboxWorkspacePreparation: status });
          await page.clock.fastForward(5_001);
          await expect
            .poll(() => section.textContent())
            .toContain(`${status.completed} ready, ${status.remaining} remaining`);
          const frame = await takeControlUiScreenshotFrame(
            page,
            section,
            [section.getByRole("status")],
            { animations: "disabled", elements: [section], scrollTo: section },
          );
          await saveFrame(status.state, page, frame);
          if (status.state === "running") {
            const after = await gateway.deferNext("status", { includeChannelSummary: false });
            await page.clock.fastForward(5_001);
            await gateway.waitForRequest("status", {
              after,
              match: { includeChannelSummary: false },
            });
            await gateway.rejectDeferred("status", {
              code: "UNAVAILABLE",
              message: "Temporary status error",
            });
            await page.clock.runFor(50);
            const updates = page.locator("#config-section-update");
            const refreshFrame = await takeControlUiScreenshotFrame(page, updates, [], {
              animations: "disabled",
              elements: [updates],
              scrollTo: updates,
            });
            await saveFrame("transient-status-error", page, refreshFrame);
            await expect
              .poll(() => section.allTextContents())
              .toEqual([expect.stringContaining("1 ready, 2 remaining")]);
          }
        }
        expect(await section.textContent()).toContain("doctor --fix");
        await gateway.setMethodResponse("status", {
          sandboxWorkspacePreparation: {
            ...states[3],
            warnings: ["Recover retained notes.md from /example/sandboxes."],
          },
        });
        const statusParams = { includeChannelSummary: false };
        const blockedRequests = await gateway.getRequests("status", statusParams);
        await page.clock.fastForward(15_001);
        expect(await gateway.getRequests("status", statusParams)).toHaveLength(
          blockedRequests.length,
        );
        await page.clock.fastForward(45_001);
        await expect.poll(() => section.count()).toBe(0);
        const timeline = page.locator(".updates-timeline");
        await timeline.getByText("Up to date", { exact: true }).waitFor();
        const recoveryFrame = await takeControlUiScreenshotFrame(
          page,
          timeline,
          [timeline.getByText("Up to date", { exact: true })],
          { animations: "disabled", elements: [timeline], scrollTo: timeline },
        );
        await saveFrame("completed-with-recovery", page, recoveryFrame);
        const completedRequests = await gateway.getRequests("status", statusParams);
        await page.clock.fastForward(65_001);
        expect(await gateway.getRequests("status", statusParams)).toHaveLength(
          completedRequests.length,
        );
        await gateway.setMethodResponse("status", { sandboxWorkspacePreparation: states[3] });
        await page.getByRole("button", { name: "Check for updates", exact: true }).click();
        await expect.poll(() => section.count()).toBe(0);
        expect(await page.locator(".updates-timeline").count()).toBe(1);
        const frame = await takeControlUiScreenshotFrame(
          page,
          page.locator(".updates-timeline"),
          [],
          { animations: "disabled", elements: [page.locator(".updates-timeline")] },
        );
        await saveFrame("completed", page, frame);
      },
    );
  });
});
