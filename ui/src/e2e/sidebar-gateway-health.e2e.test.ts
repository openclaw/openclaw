import { expect, it } from "vitest";
import { systemInfo } from "../pages/systems/systems.test-support.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createSidebarCustomizationSuite } from "./sidebar-customization.test-support.ts";

const suite = createSidebarCustomizationSuite("Gateway health in the Inbox");

suite.define(() => {
  it.each([
    { width: 1280, action: "Investigate", instruction: "read-only checks" },
    { width: 400, action: "Guide me through a fix", instruction: "explicit approval" },
  ])("prepares an unsent Home draft for $action", async ({ width, action, instruction }) => {
    await suite.withPage(
      { viewport: { width, height: 820 }, reducedMotion: "reduce" },
      async ({ page }) => {
        const gateway = await installMockGateway(page, {
          operatorScopes: ["operator.admin", "operator.read", "operator.write"],
          methodResponses: {
            "system.info": { ...systemInfo, runtime: "node", nodeVersion: "v26.15.0" },
          },
        });
        await page.goto(suite.server.baseUrl + "activity");
        if (width === 400) {
          await page.getByRole("button", { name: "Expand sidebar" }).click();
        }
        await gateway.waitForRequest("system.info");
        await page.locator(".sidebar-issues-button:visible").click();
        const panel = page.locator("#sidebar-issues-panel");
        const alert = panel.locator('[data-attention-kind="nodeSecurity"]');
        await alert.locator("summary").click();
        expect(await alert.textContent()).toContain("Recommended 26.15.1+");
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
        await alert.getByRole("button", { name: action }).click();
        const composer = page.locator(
          "openclaw-assistant-panel .assistant-panel textarea[aria-label='Chat composer']",
        );
        await expect.poll(() => composer.inputValue()).toContain(instruction);
        expect(await composer.inputValue()).toContain("v26.15.0");
        expect(await gateway.getRequests("openclaw.chat")).toHaveLength(0);
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
        expect(await gateway.getRequests("update.run")).toHaveLength(0);
      },
    );
  });
});
