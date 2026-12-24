import { expect, it } from "vitest";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { chatInputs, sideForkResponse } from "./chat-side-fork.test-support.ts";
import { openChatSidePanelType } from "./chat-side-panel.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Manual Side chat opening focus" });
suite.define(() => {
  it("keeps typing in the parent while creating one fork for repeated opens", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        deferredMethods: ["sessions.create"],
        methodResponses: sideForkResponse,
      });
      await page.goto(`${suite.server.baseUrl}chat`);
      const inputs = chatInputs(page);
      await openChatSidePanelType(page, "Side chat");
      await gateway.waitForRequest("sessions.create");
      await page.keyboard.press("ControlOrMeta+Shift+S");
      const parent = inputs.first();
      await parent.click();
      await parent.fill("/btw Keep this question");
      await parent.press("Enter");
      await expect.poll(() => parent.inputValue()).toBe("/btw Keep this question");
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
      await parent.fill("Keep typing here");
      await gateway.resolveDeferred("sessions.create");
      await expect.poll(() => inputs.count()).toBe(2);
      expect(await gateway.getRequests("sessions.create")).toHaveLength(1);
      expect(await inputs.first().inputValue()).toBe("Keep typing here");
      expect(await inputs.last().inputValue()).toBe("");
      await inputs.last().click();
      await page.keyboard.type("New question");
      expect(await inputs.last().inputValue()).toBe("New question");
      expect(await inputs.first().inputValue()).toBe("Keep typing here");
    });
  });
});
