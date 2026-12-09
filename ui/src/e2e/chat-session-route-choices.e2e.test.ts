import { expect, it } from "vitest";
import {
  defaultControlUiFeatureMethods,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Chat session route choices" });

suite.define(() => {
  it("contains a long unbroken session name without losing its link", async () => {
    await suite.withPage(
      { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
      async ({ page }) => {
        const targetKey = "agent:main:thread:12345678-aaaa-4000-8000-000000000001";
        const displayName = "W".repeat(200);
        const message = "This is the selected conversation.";
        const gateway = await installMockGateway(page, {
          featureMethods: [...defaultControlUiFeatureMethods, "sessions.resolve"],
          sessions: [
            { key: targetKey, sessionId: "target-generation", kind: "direct", displayName },
            {
              key: "agent:main:thread:12345678-bbbb-4000-8000-000000000002",
              sessionId: "other-generation",
              kind: "direct",
              displayName: "Another launch review",
            },
          ],
          sessionTranscripts: {
            [targetKey]: { messages: [{ role: "assistant", content: message, timestamp: 1 }] },
          },
        });
        await page.goto(`${suite.server.baseUrl}chat/main/12345678`);
        expect((await gateway.waitForRequest("sessions.resolve")).params).toMatchObject({
          shortId: "12345678",
          agentId: "main",
        });
        const chooser = page.getByRole("heading", { name: "Choose a session" }).locator("..");
        const choice = chooser.getByRole("link", { name: displayName, exact: true });
        await choice.waitFor();
        expect(await chooser.getByRole("link").count()).toBe(2);
        const geometry = await choice.evaluate(async (link) => {
          await document.fonts.ready;
          const card = link.closest("section")!.getBoundingClientRect();
          const range = document.createRange();
          range.selectNodeContents(link);
          const lines = [...range.getClientRects()].filter((rect) => rect.width > 0);
          return {
            cardRight: card.right,
            lineRight: Math.max(...lines.map((rect) => rect.right)),
            lineCount: lines.length,
          };
        });
        expect(geometry.lineRight).toBeLessThanOrEqual(geometry.cardRight);
        expect(geometry.lineCount).toBeGreaterThan(1);
        await choice.tap();
        await page.getByText(message, { exact: true }).waitFor();
      },
    );
  });
});
