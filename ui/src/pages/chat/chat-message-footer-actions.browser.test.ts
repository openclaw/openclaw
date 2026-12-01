// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readStyleSheet } from "../../../../test/helpers/ui-style-fixtures.js";
import { withBrowserPage } from "../../test-helpers/browser-page.ts";
import {
  canRunChatLayoutBrowser,
  createChatLayoutBrowser,
  getRect,
  readUiCss,
} from "./chat-layout.browser.test-support.ts";

const describeBrowser = canRunChatLayoutBrowser ? describe : describe.skip;
const layoutBrowser = createChatLayoutBrowser();
const { openBrowserPage } = layoutBrowser;
const iconSvg = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"></path></svg>`;

describeBrowser("chat message footer actions", () => {
  beforeAll(() => layoutBrowser.start());
  afterAll(() => layoutBrowser.close());

  it("keeps desktop footer action icons compact", async () => {
    await withBrowserPage(openBrowserPage(1366, 900), async (page) => {
      await page.setContent(
        `<!doctype html><html><head><style>${readUiCss()}</style></head><body>
          <div class="chat-group assistant chat-group--with-footer">
            <div class="chat-group-messages">
              <div class="chat-bubble"><div class="chat-text"><p>Done.</p></div></div>
            </div>
            <div class="chat-group-footer">
              <div class="chat-group-footer-actions">
                <button class="chat-reply-btn" type="button" aria-label="Reply">${iconSvg}</button>
                <button class="chat-copy-btn" type="button" aria-label="Copy">${iconSvg}</button>
              </div>
            </div>
          </div>
        </body></html>`,
      );

      const reply = await getRect(page, ".chat-reply-btn");
      const copy = await getRect(page, ".chat-copy-btn");
      expect(copy.left - reply.right).toBeLessThanOrEqual(8);
    });
  });

  it("keeps reaction and message action icons on the same compact rhythm across touch layouts", async () => {
    const seed = 0xaaac0637;
    // Sample a width inside each distinct mobile CSS branch. Wide touch still
    // uses the inline action row rather than the narrow viewport footer.
    const cases = [
      { width: 320 + (seed % 40), height: 844, hasTouch: false, footer: true },
      { width: 769 + ((seed >>> 8) % 164), height: 430, hasTouch: false, footer: true },
      { width: 960 + ((seed >>> 16) % 120), height: 740, hasTouch: true, footer: false },
    ];
    const styles = `${readUiCss()}
      ${readStyleSheet("ui/src/pages/chat/components/chat-message-reactions.css")}`;
    for (const { width, height, hasTouch, footer } of cases) {
      await withBrowserPage(
        openBrowserPage(width, height, { hasTouch, isolated: hasTouch }),
        async (page) => {
          const row = `<div class="${footer ? "chat-group-footer-actions" : "chat-message-actions-row"}">
            <button class="chat-reply-btn" type="button">${iconSvg}</button>
            <button class="chat-copy-btn" type="button">${iconSvg}</button>
            <button class="chat-read-aloud-btn" type="button">${iconSvg}</button>
            <openclaw-message-reaction-picker class="chat-reaction-action">
              <button class="trigger" type="button">${iconSvg}</button>
            </openclaw-message-reaction-picker>
          </div>`;
          await page.setContent(`<!doctype html><style>${styles}</style>
            <div class="chat-group assistant chat-group--with-footer chat-group--meta-revealed">
              <div class="chat-group-messages">
                <div class="chat-bubble"><div class="chat-text"><p>The updated draft is ready for review.</p></div></div>
                ${footer ? "" : row}
              </div>
              ${footer ? `<div class="chat-group-footer">${row}</div>` : ""}
            </div>`);
          const centers = await page.locator("button svg").evaluateAll((icons) =>
            icons.map((icon) => {
              const rect = icon.getBoundingClientRect();
              return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
            }),
          );
          const context = `seed 0x${seed.toString(16)}, ${width}x${height}, touch=${hasTouch}`;
          expect(centers, context).toHaveLength(4);
          for (const [index, center] of centers.slice(1).entries()) {
            expect.soft(center.x - centers[index]!.x, context).toBeCloseTo(32, 0);
            expect.soft(center.y - centers[index]!.y, context).toBeCloseTo(0, 0);
          }
        },
      );
    }
  });
});
