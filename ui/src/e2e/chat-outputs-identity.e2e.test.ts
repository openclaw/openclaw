import { expect, it } from "vitest";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { readMiddleTruncation } from "../test-helpers/middle-truncation.ts";
import { openChatDetails } from "./chat-details.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Chat Details output identity" });

suite.define(() => {
  it("keeps output filenames on one line with their distinguishing endings visible", () =>
    suite.withPage(
      { viewport: { width: 320, height: 844 }, isMobile: true, hasTouch: true },
      async ({ page }) => {
        const suffixes = [
          "Amber.md",
          "Violet.md",
          "Violet.tar.gz",
          "Violet",
          "Violet.longextension",
          "notes.md",
        ];
        const artifacts = suffixes.map((suffix, index) => ({
          id: `observatory-${index}`,
          title:
            suffix === "notes.md"
              ? suffix
              : `Observatory calibration verification results for the eastern collecting station — ${suffix}`,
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
          const label = await row.locator(".chat-outputs__file").evaluate(readMiddleTruncation);
          expect(label).toMatchObject({
            text: artifact.title,
            title: artifact.title,
            clipped: suffixes[index] !== artifact.title,
            oneLine: true,
            endingFits: true,
          });
          expect(label.ending.endsWith(suffixes[index]!)).toBe(true);
        }
      },
    ));
});
