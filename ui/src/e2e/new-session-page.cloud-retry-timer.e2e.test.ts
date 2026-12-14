import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { rasterizeProofAnnotations } from "../test-helpers/proof-annotations.ts";
import {
  captureUiProofEnabled,
  createCloudAgentsListResponse,
  createNewSessionPageE2eSuite,
  createdSessionListResult,
  installMockGateway,
  LOCAL_GIT_WORKSPACE_RESPONSES,
  pollLocatorText,
  waitForCommittedChatRoute,
} from "./new-session-page.test-support.ts";

const suite = createNewSessionPageE2eSuite();

suite.define(() => {
  it("starts the visible provisioning timer over after Retry", async () => {
    await suite.withPage({ locale: "en-US", serviceWorkers: "block" }, async ({ page }) => {
      const sessionKey = "agent:cloud:retry-timer";
      const message = "Start a fresh cloud attempt";
      const gateway = await installMockGateway(page, {
        defaultAgentId: "cloud",
        workspaceGit: true,
        deferredMethods: ["sessions.dispatch"],
        methodResponses: {
          "agents.list": createCloudAgentsListResponse(),
          "environments.list": {
            environments: [],
            profiles: [{ id: "aws", providerId: "crabbox" }],
          },
          "worktrees.branches": LOCAL_GIT_WORKSPACE_RESPONSES["worktrees.branches"],
          "sessions.create": { key: sessionKey, sessionId: "retry-timer-session" },
          "sessions.list": createdSessionListResult(sessionKey),
          "sessions.describe": { session: { sessionId: "retry-timer-session" } },
        },
      });
      await page.goto(`${suite.server.baseUrl}new`);
      await gateway.waitForRequest("environments.list");
      await page.locator("#new-session-where-trigger").click();
      await page
        .locator(".oc-popover.new-session-page__where-popover")
        .getByRole("button", { name: "aws", exact: true })
        .click();
      await page.locator(".new-session-page__message").fill(message);
      const firstStart = 1_700_000_000_000;
      await page.clock.install({ time: firstStart });
      await page.clock.setFixedTime(firstStart);
      await page.getByRole("button", { name: "Start session", exact: true }).click();
      await gateway.waitForRequest("sessions.dispatch");
      await waitForCommittedChatRoute(page);
      const working = page.locator('.chat-thread .chat-working-indicator[role="status"]');
      const elapsed = working.locator(".chat-working-indicator__elapsed");
      await page.clock.setFixedTime(firstStart + 5_000);
      await pollLocatorText(elapsed).toBe("5s");

      await gateway.rejectDeferred("sessions.dispatch", {
        code: "INVALID_REQUEST",
        message: "Cloud setup failed. Retry to start again.",
      });
      const failed = page.locator(".chat-group.user", { hasText: message });
      await pollLocatorText(failed.locator(".chat-send-status")).toContain("Not sent");
      await gateway.deferNext("sessions.dispatch");
      await failed.getByRole("button", { name: "Retry queued message" }).click();
      await expect
        .poll(async () => (await gateway.getRequests("sessions.dispatch")).length)
        .toBe(2);
      await pollLocatorText(working).toContain("Provisioning environment");
      await page.clock.setFixedTime(firstStart + 6_000);

      if (captureUiProofEnabled) {
        await page.mouse.move(310, 40);
        const frame = await takeControlUiScreenshotFrame(page, working, [working], {
          elements: [working],
          animations: "disabled",
        });
        await writeFile(path.join(suite.artifactDir, "retry-timer-clean.png"), frame.png);
        const annotated = await rasterizeProofAnnotations(suite.browser, {
          viewport: page.viewportSize()!,
          scale: await page.evaluate(() => window.devicePixelRatio),
          image: frame.png,
          annotations: [
            {
              kind: "outline",
              rect: frame.elements[0]!.bounds,
              text: "1 second after Retry",
              labelAt: { x: 500, y: 240 },
              color: "#ea580c",
            },
          ],
        });
        await writeFile(path.join(suite.artifactDir, "retry-timer-annotated.png"), annotated);
      }
      await pollLocatorText(elapsed).toBe("1s");
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
    });
  });
});
