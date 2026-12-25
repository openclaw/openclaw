import { expect, it } from "vitest";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { chatInputs, sideForkResponse, sideForkKey } from "./chat-side-fork.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Side chat command routing" });
suite.define(() => {
  it.each(["/btw", "/side"])(
    "opens %s in a fork and routes the follow-up there",
    async (command) => {
      await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
        const gateway = await installMockGateway(page, { methodResponses: sideForkResponse });
        await page.goto(`${suite.server.baseUrl}chat`);
        const inputs = chatInputs(page);
        await inputs.fill(`${command} what is this?`);
        await page.locator(".chat-send-btn--send:enabled").waitFor();
        await inputs.press("Enter");
        expect((await gateway.waitForRequest("sessions.create")).params).toMatchObject({
          fork: true,
          surface: "side-chat",
          parentSessionKey: expect.any(String),
          message: "what is this?",
        });
        await expect.poll(() => inputs.count()).toBe(2);
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
        expect(await gateway.getRequests("sessions.create")).toHaveLength(1);
        await expect
          .poll(() => inputs.last().evaluate((input) => input.matches(":focus")))
          .toBe(true);
        await page.keyboard.type("Explain further");
        await page.keyboard.press("Enter");
        expect((await gateway.waitForRequest("chat.send")).params).toMatchObject({
          sessionKey: sideForkKey,
          message: "Explain further",
        });
        expect(await inputs.first().inputValue()).toBe("");
      });
    },
  );
});
