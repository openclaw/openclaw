import { expect, it } from "vitest";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import {
  chatInputs,
  openSideDraft,
  sideDraftPane,
  sideForkKey,
  sideForkResponse,
} from "./chat-side-fork.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Side chat creation recovery" });
suite.define(() => {
  it("shows a failed fork without losing the draft and allows another attempt", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const gateway = await installMockGateway(page, { methodResponses: sideForkResponse });
      await page.goto(`${suite.server.baseUrl}chat`);
      const inputs = chatInputs(page);
      await inputs.fill("Keep this draft");
      const side = await openSideDraft(page);
      await gateway.deferNext("sessions.create");
      await side.fill("What changed?");
      await side.press("Enter");
      await gateway.waitForRequest("sessions.create");
      await gateway.rejectDeferred("sessions.create", { message: "Parent is no longer available" });
      await page.getByText("Parent is no longer available", { exact: false }).first().waitFor();
      await expect.poll(() => side.inputValue()).toBe("What changed?");
      expect(await sideDraftPane(page).locator(".chat-working-indicator").count()).toBe(0);
      expect(await inputs.first().inputValue()).toBe("Keep this draft");

      await side.press("Enter");
      await expect.poll(async () => (await gateway.getRequests("sessions.create")).length).toBe(2);
      expect((await gateway.getRequests("sessions.create"))[1]?.params).toMatchObject({
        message: "What changed?",
        fork: true,
      });
      await expect.poll(() => sideDraftPane(page).count()).toBe(0);
      await expect.poll(() => inputs.count()).toBe(2);
      expect(await inputs.last().inputValue()).toBe("");
      expect(await inputs.first().inputValue()).toBe("Keep this draft");
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
    });
  });
  it("restores a rejected initial message in the fork and retries there", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const message = "Explain the rollout";
      const error = "The initial message was rejected";
      const gateway = await installMockGateway(page, {
        methodResponses: {
          "sessions.create": {
            key: sideForkKey,
            runStarted: false,
            runError: { code: "INVALID_REQUEST", message: error },
          },
        },
      });
      await page.goto(`${suite.server.baseUrl}chat`);
      const inputs = chatInputs(page);
      await inputs.fill(`/btw ${message}`);
      await page.locator(".chat-send-btn--send:enabled").waitFor();
      await inputs.press("Enter");
      expect((await gateway.waitForRequest("sessions.create")).params).toMatchObject({
        message,
        fork: true,
        surface: "side-chat",
      });
      await page.getByText(error, { exact: true }).first().waitFor();
      await expect.poll(() => inputs.count()).toBe(2);
      await expect.poll(() => inputs.last().inputValue()).toBe(message);
      expect(await inputs.first().inputValue()).toBe("");
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
      await inputs.last().press("Enter");
      expect((await gateway.waitForRequest("chat.send")).params).toMatchObject({
        message,
        sessionKey: sideForkKey,
      });
      expect(await gateway.getRequests("sessions.create")).toHaveLength(1);
    });
  });
});
