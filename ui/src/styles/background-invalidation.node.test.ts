import { expect, it } from "vitest";
import { readStyles, styleDocument, styleFixture, traceCss } from "./style-fixture.test-support.ts";

const fixture = styleFixture("background-invalidation-", { required: true });

fixture.describe("personal background style scope", () => {
  it("keeps background-style updates scoped away from the sidebar", async () => {
    await fixture.withPage(
      "background",
      styleDocument(
        readStyles(
          "styles/base",
          "styles/layout",
          "styles/chat/grouped",
          "styles/chat/composer-surface",
        ),
        `<div class="shell shell--chat"><aside>
          ${Array.from({ length: 64 }, (_, index) => `<div class="sidebar-recent-session"><a>Session ${index}</a><span>Ready</span></div>`).join("")}
          </aside><main class="sidebar-region"><div class="chat-group user"><div class="chat-bubble">Hello</div></div>
          <div class="agent-chat__input">Composer</div></main></div>`,
      ),
      async (page) => {
        const flushChatStyles = () =>
          page
            .locator(".chat-bubble, .agent-chat__input")
            .evaluateAll((elements) =>
              elements.map((element) => getComputedStyle(element).backgroundImage),
            );
        await flushChatStyles();
        const finishTrace = await traceCss(page);
        await page.locator(".sidebar-region").evaluate((pane) => {
          pane.setAttribute("data-background-painted", "");
        });
        await flushChatStyles();
        const recalculated = await finishTrace();
        expect(recalculated.length).toBeGreaterThan(0);
        expect(recalculated.reduce((total, count) => total + count, 0)).toBeLessThan(64);
      },
    );
  });
});

fixture.describe("streamed reply style scope", () => {
  it("streams into a long reply without restyling the whole message after sidebar menus load", async () => {
    await fixture.withPage(
      "streamed-reply",
      styleDocument(
        readStyles("styles/base", "styles/chat/grouped", "styles/sidebar-menus"),
        `<div class="chat-group assistant"><div class="chat-avatar assistant"></div>
          <div class="chat-group-messages"><div class="chat-bubble">
          ${Array.from({ length: 400 }, (_, index) => `<p>Paragraph ${index}</p>`).join("")}
          </div></div></div>`,
      ),
      async (page) => {
        const bubble = page.locator(".chat-bubble");
        await bubble.evaluate((element) => getComputedStyle(element.lastElementChild!).display);
        const finishTrace = await traceCss(page);
        await bubble.evaluate((element) => {
          const paragraph = document.createElement("p");
          paragraph.textContent = "Streamed text";
          element.append(paragraph);
          return getComputedStyle(paragraph).display;
        });
        const recalculated = await finishTrace();
        expect(recalculated.length).toBeGreaterThan(0);
        expect(recalculated.reduce((total, count) => total + count, 0)).toBeLessThan(64);
      },
    );
  });
});
