import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { chatMessage, chatSessionListResponse } from "./chat-flow.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Conversation workspace restore" });
const session = {
  key: "agent:main:main",
  sessionId: "synthetic-garden",
  kind: "direct",
  label: "Garden layout",
  updatedAt: 1,
  worktree: { id: "garden-workspace", branch: "openclaw/garden", repoRoot: "/synthetic/garden" },
};
suite.define(() => {
  it("shows an unavailable notice without a Restore button when the workspace cannot be restored", () =>
    suite.withPage({ viewport: { width: 390, height: 900 } }, async ({ page }) => {
      const unavailable = { ...session, updatedAt: 2, worktreeState: "unavailable" };
      const gateway = await installMockGateway(page, {
        sessionKey: session.key,
        historyMessages: [
          chatMessage("user", "Save the garden layout for later."),
          chatMessage("assistant", "The layout is saved in this workspace."),
        ],
        methodResponses: { "sessions.list": chatSessionListResponse([session]) },
      });
      await page.goto(`${suite.server.baseUrl}chat`);
      await page
        .locator(".agent-chat__composer-combobox textarea")
        .fill("Continue the garden layout.");
      await gateway.setSessionsListResponse(chatSessionListResponse([unavailable]));
      await gateway.emitGatewayEvent("sessions.changed", {
        reason: "workspace",
        sessionKey: session.key,
        sessionId: session.sessionId,
        session: unavailable,
        updatedAt: 2,
      });
      const warning = page.locator(".agent-chat__workspace-removed");
      await warning.waitFor();
      const frame = await takeControlUiScreenshotFrame(
        page,
        page.locator(".chat-footer"),
        [warning],
        { elements: [warning], animations: "disabled" },
      );
      await writeFile(path.join(suite.artifactDir, "unavailable.png"), frame.png);
      expect(await warning.getByRole("button").count()).toBe(0);
      expect(await warning.textContent()).toContain(
        "OpenClaw can’t restore this conversation’s workspace automatically. Ask an administrator to recover the original workspace, or start a new conversation.",
      );
      expect(await page.locator(".chat-send-btn--send").count()).toBe(0);
      expect(await gateway.getRequests("worktrees.restore")).toHaveLength(0);
    }));

  it.each(["snapshot", "fresh"] as const)(
    "sends to a removed %s workspace and shows that it is being restored",
    (restore) =>
      suite.withPage(
        { viewport: { width: restore === "snapshot" ? 1280 : 390, height: 900 } },
        async ({ page }) => {
          const removed = { ...session, updatedAt: 2, worktreeState: `removed-${restore}` };
          const gateway = await installMockGateway(page, {
            sessionKey: session.key,
            sessions: [removed],
            historyMessages: [
              chatMessage("user", "Save the garden layout for later."),
              chatMessage("assistant", "The layout is saved in this workspace."),
            ],
          });
          await page.goto(`${suite.server.baseUrl}chat`);
          const composer = page.locator(".agent-chat__composer-combobox textarea");
          await composer.fill("Continue the garden layout.");
          expect(await page.locator(".agent-chat__workspace-removed").count()).toBe(0);
          await expect.poll(() => page.locator(".chat-send-btn--send").isEnabled()).toBe(true);
          await composer.press("Enter");
          const request = await gateway.waitForRequest("chat.send");
          const runId = (request.params as { idempotencyKey: string }).idempotencyKey;
          await gateway.emitGatewayEvent("chat", {
            runId,
            sessionKey: session.key,
            state: "status",
            phase: "preparing_workspace",
          });
          await page.getByText("Restoring workspace…", { exact: true }).first().waitFor();
          await writeFile(
            path.join(suite.artifactDir, `${restore}-restoring.png`),
            await page.screenshot({ animations: "disabled" }),
          );
          expect(await gateway.getRequests("worktrees.restore")).toHaveLength(0);
        },
      ),
  );
});
