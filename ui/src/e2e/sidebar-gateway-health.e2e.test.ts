import { expect, it } from "vitest";
import { systemInfo } from "../pages/systems/systems.test-support.ts";
import {
  defaultControlUiFeatureMethods,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { createSidebarCustomizationSuite } from "./sidebar-customization.test-support.ts";

const suite = createSidebarCustomizationSuite("Gateway health in the Inbox");

suite.define(() => {
  it.each([
    { width: 1280, action: "Investigate", instruction: "read-only checks" },
    { width: 400, action: "Guide me through a fix", instruction: "explicit approval" },
  ])("asks for $action only on demand", async ({ width, action, instruction }) => {
    await suite.withPage(
      { viewport: { width, height: 820 }, reducedMotion: "reduce" },
      async ({ page }) => {
        const gateway = await installMockGateway(page, {
          operatorScopes: ["operator.admin", "operator.read", "operator.write"],
          featureMethods: [
            ...defaultControlUiFeatureMethods,
            "openclaw.chat",
            "openclaw.chat.history",
          ],
          methodResponses: {
            "openclaw.chat": {
              sessionId: "test-maintenance",
              reply: "I will check the Gateway runtime.",
              action: "none",
            },
            "system.info": { ...systemInfo, runtime: "node", nodeVersion: "v26.15.0" },
          },
        });
        const messages = async () =>
          (await gateway.getRequests("openclaw.chat")).filter(
            ({ params }) => params && typeof params === "object" && "message" in params,
          );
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
        expect(await messages()).toHaveLength(0);
        await alert.getByRole("button", { name: action }).click();
        await expect.poll(messages).toHaveLength(1);
        const [request] = await messages();
        expect(request?.params).toMatchObject({ message: expect.stringContaining(instruction) });
        expect(request?.params).toMatchObject({ message: expect.stringContaining("v26.15.0") });
        expect(await gateway.getRequests("update.run")).toHaveLength(0);
      },
    );
  });
});
