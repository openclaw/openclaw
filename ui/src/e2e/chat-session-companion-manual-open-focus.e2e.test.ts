import { expect, it } from "vitest";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { chatInputs, openSideDraft, sideDraftPane } from "./chat-side-fork.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Manual Side chat opening focus" });
suite.define(() => {
  it("returns to one unsent side chat for repeated opens without creating a fork", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const gateway = await installMockGateway(page);
      await page.goto(`${suite.server.baseUrl}chat`);
      const parent = chatInputs(page).first();
      const side = await openSideDraft(page);
      await side.fill("Half a question");
      await parent.click();
      await parent.fill("Keep typing here");
      await page.keyboard.press("ControlOrMeta+Shift+S");
      await expect.poll(() => side.evaluate((el) => el === document.activeElement)).toBe(true);
      expect(await sideDraftPane(page).count()).toBe(1);
      expect(await side.inputValue()).toBe("Half a question");
      expect(await parent.inputValue()).toBe("Keep typing here");
      expect(await gateway.getRequests("sessions.create")).toHaveLength(0);
    });
  });
});
