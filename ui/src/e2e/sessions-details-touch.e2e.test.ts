import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { createControlUiE2eArtifactDir } from "../test-helpers/control-ui-e2e-artifacts.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Session details full metadata" });
const values = {
  Key: "agent:main:dashboard:archive-winter-metadata-2026-north-reading-room-inventory-reconciliation-catalogue-preview",
  Model:
    "synthetic-north-reading-room-transcript-collection-and-inventory-review-model-version-2026",
  Provider:
    "synthetic-archival-collection-provider-for-north-reading-room-review-and-reconciliation",
};

suite.define(() => {
  for (const mobile of [true, false]) {
    it(
      mobile
        ? "reveals clipped metadata on touch"
        : "still reveals clipped metadata on keyboard focus",
      async () => {
        const width = mobile ? 390 : 1280;
        await suite.withPage(
          {
            viewport: { width, height: mobile ? 844 : 900 },
            isMobile: mobile,
            hasTouch: mobile,
            locale: "en-US",
            reducedMotion: "reduce",
          },
          async ({ page }) => {
            const gateway = await installMockGateway(page, {
              sessionKey: values.Key,
              sessions: [
                {
                  key: values.Key,
                  kind: "direct",
                  label: "Synthetic archive metadata",
                  sessionId: "synthetic-session-id-2026",
                  updatedAt: 1_800_000_000_000,
                  model: values.Model,
                  modelProvider: values.Provider,
                },
              ],
            });
            await page.goto(suite.server.baseUrl + "sessions");
            const detailsToggle = page.locator(".session-details-toggle");
            if (mobile) {
              await detailsToggle.tap();
            } else {
              await detailsToggle.click();
            }
            const details = page.locator(".session-details-panel");
            const proofDir = process.env.OPENCLAW_UI_E2E_ARTIFACT_DIR
              ? createControlUiE2eArtifactDir("session-metadata-" + width)
              : undefined;
            for (const [label, value] of Object.entries(values)) {
              const field = details
                .locator(".session-detail-stat__value")
                .filter({ hasText: value });
              await field.scrollIntoViewIfNeeded();
              const before = await field.evaluate((element) => ({
                width: element.clientWidth,
                scrollWidth: element.scrollWidth,
              }));
              expect(before.scrollWidth).toBeGreaterThan(before.width);
              if (mobile) {
                await field.tap();
              } else {
                await page.keyboard.press("Tab");
                await field.focus();
              }
              const tooltip = page.getByRole("tooltip").filter({ hasText: value });
              // A captured red frame is evidence only; the tooltip must become visibly readable.
              const visible = await tooltip.waitFor({ timeout: 1200 }).then(
                () => true,
                () => false,
              );
              if (proofDir && (!visible || label === "Key")) {
                const target = visible ? tooltip : field;
                const frame = await takeControlUiScreenshotFrame(page, details, [target], {
                  animations: "disabled",
                });
                await writeFile(path.join(proofDir, label + ".png"), frame.png);
              }
              expect.soft(visible, label + " full value").toBe(true);
              if (!visible) {
                continue;
              }
              expect((await tooltip.textContent())?.trim()).toBe(value);
              const geometry = await tooltip.evaluate((element) => {
                const bounds = element.getBoundingClientRect();
                const range = document.createRange();
                range.selectNodeContents(element);
                const text = range.getBoundingClientRect();
                return {
                  left: bounds.left,
                  right: bounds.right,
                  top: bounds.top,
                  bottom: bounds.bottom,
                  width: innerWidth,
                  height: innerHeight,
                  fits:
                    text.left >= bounds.left - 1 &&
                    text.right <= bounds.right + 1 &&
                    text.top >= bounds.top - 1 &&
                    text.bottom <= bounds.bottom + 1,
                };
              });
              expect(geometry.left).toBeGreaterThanOrEqual(0);
              expect(geometry.right).toBeLessThanOrEqual(geometry.width + 1);
              expect(geometry.top).toBeGreaterThanOrEqual(0);
              expect(geometry.bottom).toBeLessThanOrEqual(geometry.height + 1);
              expect(geometry.fits).toBe(true);
              await page.keyboard.press("Escape");
              await tooltip.waitFor({ state: "hidden" });
            }
            expect(await gateway.getRequests("sessions.patch")).toHaveLength(0);
          },
        );
      },
    );
  }
});
