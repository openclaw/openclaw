import { expect, it } from "vitest";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { openChatDetails } from "./chat-details.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Chat Details output identity" });

suite.define(() => {
  it("keeps output filenames on one line with their distinguishing endings visible", () =>
    suite.withPage(
      { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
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
          const fits = await row.locator(".chat-outputs__name--file").evaluate((label, suffix) => {
            const clip = label.getBoundingClientRect();
            if (clip.height > Number.parseFloat(getComputedStyle(label).lineHeight) + 1) {
              return false;
            }
            const head = label.firstElementChild?.firstElementChild;
            if (suffix !== label.textContent) {
              if (
                !head?.firstChild ||
                head.scrollWidth <= head.clientWidth ||
                getComputedStyle(head).textOverflow !== "ellipsis"
              ) {
                return false;
              }
              const start = document.createRange();
              start.setStart(head.firstChild, 0);
              start.setEnd(head.firstChild, 1);
              const first = start.getBoundingClientRect();
              if (
                first.width === 0 ||
                first.left < clip.left - 1 ||
                first.right > head.getBoundingClientRect().right + 1
              ) {
                return false;
              }
            }
            const text = label.firstElementChild?.lastElementChild?.lastChild ?? label.lastChild;
            const value = text?.textContent ?? "";
            if (!text || text.nodeType !== Node.TEXT_NODE || !value.endsWith(suffix)) {
              return false;
            }
            const range = document.createRange();
            range.setStart(text, value.length - suffix.length);
            range.setEnd(text, value.length);
            const end = range.getBoundingClientRect();
            return end.width > 0 && end.left >= clip.left - 1 && end.right <= clip.right + 1;
          }, suffixes[index]!);
          expect(fits, artifact.title).toBe(true);
          expect(await row.locator(".chat-outputs__name--file [title]").getAttribute("title")).toBe(
            artifact.title,
          );
        }
      },
    ));
});
