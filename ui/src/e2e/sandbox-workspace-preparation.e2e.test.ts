import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import type { SandboxWorkspacePreparation } from "../../../src/shared/sandbox-workspace-preparation.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { installMockGateway, startControlUiE2eServer } from "../test-helpers/control-ui-e2e.ts";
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
const states: SandboxWorkspacePreparation[] = [
  { state: "pending", completed: 0, remaining: 3, warnings: [] },
  {
    state: "running",
    completed: 1,
    remaining: 2,
    operation: "Moving shared workspace files",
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

suite.define(() => {
  it("keeps the Updates page quiet when no preparation is recorded", async () => {
    await suite.withPage(
      { ...createControlUiE2eContextOptions(), viewport: { width: 1280, height: 900 } },
      async ({ page }) => {
        await installMockGateway(page, { operatorScopes: ["operator.read", "operator.admin"] });
        await page.goto(`${suite.server.baseUrl}settings/updates`);
        const timeline = page.locator(".updates-timeline");
        await timeline.waitFor();
        expect(
          await page.getByRole("heading", { name: "Sandbox workspaces", exact: true }).count(),
        ).toBe(0);
        const frame = await takeControlUiScreenshotFrame(page, timeline, [], {
          animations: "disabled",
        });
        await writeFile(path.join(suite.artifactDir, "no-preparation.png"), frame.png);
      },
    );
  });

  it("explains a first-access wait while Files is preparing", async () => {
    await suite.withPage(
      { ...createControlUiE2eContextOptions(), viewport: { width: 390, height: 844 } },
      async ({ page }) => {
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
        const panel = page.locator(".chat-workspace-mobile");
        const loading = panel.getByText(
          "Loading workspace files… First access after an upgrade may prepare the workspace.",
          { exact: true },
        );
        await loading.waitFor();
        const frame = await takeControlUiScreenshotFrame(page, panel, [loading], {
          animations: "disabled",
          elements: [panel],
        });
        await writeFile(path.join(suite.artifactDir, "first-access.png"), frame.png);
        await gateway.resolveDeferred("sessions.files.list");
        await panel.getByText("No files match this filter.", { exact: true }).waitFor();
      },
    );
  });

  it("shows direct-restart maintenance, recovery, and quiet completion", async () => {
    await suite.withPage(
      { ...createControlUiE2eContextOptions(), viewport: { width: 1280, height: 900 } },
      async ({ page }) => {
        const gateway = await installMockGateway(page, {
          operatorScopes: ["operator.read", "operator.admin"],
          featureMethods: ["config.get", "update.status", "status"],
          methodResponses: { status: { sandboxWorkspacePreparation: states[0] } },
        });
        await page.goto(`${suite.server.baseUrl}settings/updates`);
        await gateway.waitForRequest("status", { match: { includeChannelSummary: false } });
        const section = page
          .getByRole("heading", { name: "Sandbox workspaces", exact: true })
          .locator("xpath=ancestor::section[1]");
        for (const status of states.slice(0, 3)) {
          await gateway.setMethodResponse("status", { sandboxWorkspacePreparation: status });
          await expect
            .poll(() => section.textContent())
            .toContain(`${status.completed} completed, ${status.remaining} remaining`);
          const frame = await takeControlUiScreenshotFrame(
            page,
            section,
            [section.getByRole("status")],
            { animations: "disabled", elements: [section], scrollTo: section },
          );
          await writeFile(path.join(suite.artifactDir, `${status.state}.png`), frame.png);
        }
        expect(await section.textContent()).toContain("doctor --fix");
        await gateway.setMethodResponse("status", {
          sandboxWorkspacePreparation: {
            ...states[3],
            warnings: ["Recover retained notes.md from /example/sandboxes."],
          },
        });
        await section
          .getByText(
            "Shared workspaces are ready. Some original files remain available for recovery.",
            { exact: true },
          )
          .waitFor();
        const recoveryFrame = await takeControlUiScreenshotFrame(
          page,
          section,
          [section.getByRole("status")],
          { animations: "disabled", elements: [section], scrollTo: section },
        );
        await writeFile(path.join(suite.artifactDir, "recovery.png"), recoveryFrame.png);
        await gateway.setMethodResponse("status", { sandboxWorkspacePreparation: states[3] });
        await expect.poll(() => section.count()).toBe(0);
        expect(await page.locator(".updates-timeline").count()).toBe(1);
        const frame = await takeControlUiScreenshotFrame(
          page,
          page.locator(".updates-timeline"),
          [],
          { animations: "disabled" },
        );
        await writeFile(path.join(suite.artifactDir, "completed.png"), frame.png);
      },
    );
  });
});
