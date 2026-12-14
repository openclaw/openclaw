import { expect as expectBrowser } from "playwright/test";
import { expect, it } from "vitest";
import type { OpenClawIdStatusResult } from "../lib/openclaw-id/types.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Access member role notice" });

suite.define(() => {
  it.each([
    { label: "desktop", width: 1280, height: 900, touch: false, length: 128 },
    { label: "touch", width: 390, height: 844, touch: true, length: 64 },
  ])("keeps the full member role and owner-only copy readable on $label", async (scenario) => {
    const role = "w".repeat(scenario.length);
    const status: OpenClawIdStatusResult = {
      status: { state: "on" },
      channel: "tunnel",
      link: { linked: true },
      accountSignIn: "device",
      remoteAccessSetup: null,
      owner: false,
      connection: {
        kind: "member",
        accountId: "fixture-member",
        email: null,
        displayName: null,
        role,
      },
      services: { issuerUrl: null, discoveryUrl: null, loaderDomain: null },
    };
    await suite.withPage(
      {
        viewport: { width: scenario.width, height: scenario.height },
        isMobile: scenario.touch,
        hasTouch: scenario.touch,
        reducedMotion: "reduce",
        serviceWorkers: "block",
      },
      async ({ page }) => {
        const gateway = await installMockGateway(page, {
          openclawIdEnabled: true,
          operatorScopes: ["operator.read"],
          methodResponses: { "openclawId.status": status },
        });
        await page.goto(suite.server.baseUrl + "access");
        const surface = page.locator(".ocid-access");
        const texts = [
          "Your role: " + role,
          "Only the owner can see who has access. Open this page from an approved owner browser.",
        ];
        for (const text of texts) {
          const paragraph = surface.getByText(text, { exact: true });
          await expectBrowser(paragraph).toBeVisible();
          await expectBrowser(paragraph).toHaveText(text, { useInnerText: true });
        }
        expect(await surface.getByRole("button").count()).toBe(0);
        expect(await surface.getByRole("link").count()).toBe(0);
        expect(await gateway.getRequests("openclawId.people")).toHaveLength(0);
        await page.evaluate(() => document.fonts.ready);
        for (const text of texts) {
          const geometry = await surface.getByText(text, { exact: true }).evaluate((paragraph) => {
            const bounds = paragraph.getBoundingClientRect();
            const range = document.createRange();
            range.selectNodeContents(paragraph);
            const lines = Array.from(range.getClientRects()).filter((line) => line.width > 0);
            return {
              lines: lines.length,
              clippedLines: lines.filter(
                (line) =>
                  line.left < Math.max(bounds.left, 0) - 1 ||
                  line.right > Math.min(bounds.right, window.innerWidth) + 1,
              ).length,
            };
          });
          expect(geometry.lines).toBeGreaterThan(0);
          expect(geometry.clippedLines, text).toBe(0);
        }
      },
    );
  });
});
