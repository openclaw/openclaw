import { expect, it } from "vitest";
import { selectChatLayoutAction } from "../test-helpers/chat-layout-menu.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { chatInputs, openSideFork, visibleChats } from "./chat-side-fork.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Side chat pane closure" });
suite.define(() => {
  it("closes the fork without resetting it or clearing the parent draft", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const gateway = await installMockGateway(page);
      await page.goto(`${suite.server.baseUrl}chat`);
      const inputs = chatInputs(page);
      await inputs.fill("Parent draft");
      const child = await openSideFork(page, gateway);
      await child.fill("Fork draft");
      await selectChatLayoutAction(visibleChats(page).last(), "Close pane");
      await expect.poll(() => inputs.count()).toBe(1);
      expect(await inputs.inputValue()).toBe("Parent draft");
      expect(await gateway.getRequests("sessions.companion.reset")).toHaveLength(0);
      expect(await gateway.getRequests("sessions.delete")).toHaveLength(0);
    });
  });
});
