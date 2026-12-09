import { expect, it } from "vitest";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { openChatDetails } from "./chat-details.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Chat Details output identity" });

suite.define(() => {
  it("shows the distinguishing part of output filenames before opening them on a phone", () =>
    suite.withPage(
      { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
      async ({ page }) => {
        const suffixes = ["Amber.md", "Violet.md"];
        const artifacts = suffixes.map((suffix, index) => ({
          id: `observatory-${index}`,
          title: `Observatory calibration verification results for the eastern collecting station — ${suffix}`,
          mimeType: "text/markdown",
          sizeBytes: 512,
          type: "document",
          download: { mode: "bytes" },
        }));
        await installMockGateway(page, {
          historyMessages: [{ role: "assistant", content: "The observatory notes are ready." }],
          methodResponses: { "artifacts.list": { artifacts } },
        });
        await page.goto(suite.server.baseUrl + "chat");
        const details = await openChatDetails(page);
        await details.locator('[data-details-destination="outputs"]').tap();
        const outputs = details.locator('[data-details-page="outputs"]');
        await page.evaluate(() => document.fonts.ready.then(() => {}));
        for (const [index, artifact] of artifacts.entries()) {
          const row = outputs.getByRole("button", { name: artifact.title, exact: true });
          await row.scrollIntoViewIfNeeded();
          const fits = await row.locator(".chat-outputs__name").evaluate((label, suffix) => {
            const text = (label.querySelector("span") ?? label).firstChild!;
            const value = text.textContent ?? "";
            const range = document.createRange();
            range.setStart(text, value.length - suffix.length);
            range.setEnd(text, value.length);
            const clip = label.getBoundingClientRect();
            const rowBounds = label.closest("button")!.getBoundingClientRect();
            const fragments = [...range.getClientRects()];
            return (
              fragments.length > 0 &&
              fragments.every(
                (part) =>
                  part.left >= Math.max(clip.left, rowBounds.left) - 1 &&
                  part.right <= Math.min(clip.right, rowBounds.right) + 1 &&
                  part.top >= Math.max(clip.top, rowBounds.top, 0) - 1 &&
                  part.bottom <= Math.min(clip.bottom, rowBounds.bottom, innerHeight) + 1,
              )
            );
          }, suffixes[index]!);
          expect(fits).toBe(true);
        }
      },
    ));
});
