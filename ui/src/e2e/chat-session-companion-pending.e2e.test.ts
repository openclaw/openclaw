import { expect, it } from "vitest";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { chatInputs, visibleChats } from "./chat-side-fork.test-support.ts";
import { openChatSidePanelType } from "./chat-side-panel.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Side chat pending pane" });
const pendingPane = "openclaw-pending-session-create";

suite.define(() => {
  it("opens the side chat pane with a working indicator before the fork is created", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const gateway = await installMockGateway(page);
      await page.goto(`${suite.server.baseUrl}chat`);
      const parent = chatInputs(page).first();
      await parent.fill("Keep this draft");
      await gateway.deferNext("sessions.create");
      await openChatSidePanelType(page, "Side chat");
      const create = await gateway.waitForRequest("sessions.create");
      const key = String(create.params.key);
      expect(create.params).toMatchObject({
        fork: true,
        surface: "side-chat",
        key: expect.stringMatching(/^agent:main:dashboard:/),
      });
      const pending = page.locator(pendingPane);
      await pending.waitFor();
      await pending.locator(".chat-working-indicator").waitFor();
      await pending.getByText("Side chat", { exact: true }).first().waitFor();
      expect(await visibleChats(page).count()).toBe(1);
      expect(await parent.inputValue()).toBe("Keep this draft");

      await gateway.resolveDeferred("sessions.create");
      await expect.poll(() => pending.count()).toBe(0);
      await expect.poll(() => chatInputs(page).count()).toBe(2);
      const side = chatInputs(page).last();
      await expect.poll(() => side.evaluate((el) => el === document.activeElement)).toBe(true);
      await side.fill("From the side");
      await side.press("Enter");
      expect((await gateway.waitForRequest("chat.send")).params).toMatchObject({
        message: "From the side",
        sessionKey: key,
      });
      expect(await parent.inputValue()).toBe("Keep this draft");
      expect(await gateway.getRequests("sessions.create")).toHaveLength(1);
    });
  });

  it("shows the side question while pending and closes the pane if the fork fails", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const gateway = await installMockGateway(page);
      await page.goto(`${suite.server.baseUrl}chat`);
      const parent = chatInputs(page).first();
      await gateway.deferNext("sessions.create");
      await parent.fill("/btw What changed?");
      await page.locator(".chat-send-btn--send:enabled").waitFor();
      await parent.press("Enter");
      expect((await gateway.waitForRequest("sessions.create")).params).toMatchObject({
        message: "What changed?",
        fork: true,
      });
      const pending = page.locator(pendingPane);
      await pending.getByText("What changed?", { exact: true }).waitFor();
      await pending.locator(".chat-working-indicator").waitFor();

      await gateway.rejectDeferred("sessions.create", { message: "Parent is no longer available" });
      await page.getByText("Parent is no longer available", { exact: false }).first().waitFor();
      await expect.poll(() => pending.count()).toBe(0);
      await expect.poll(() => chatInputs(page).count()).toBe(1);
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
    });
  });
});
