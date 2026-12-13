import { webkit, type Browser } from "playwright";
import { expect, it } from "vitest";
import { controlUiE2eWaitTimeoutMs, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiSessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

let webkitBrowser: Browser | undefined;
const suite = createControlUiE2eSuite({
  name: "overlay swap in WebKit",
  resources: {
    async run() {
      webkitBrowser = await webkit.launch();
    },
    async close() {
      await webkitBrowser?.close();
    },
  },
});

suite.define(() => {
  it("opens and reopens the chat actions menu by touch", async () => {
    await using context = await webkitBrowser!.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    const page = await context.newPage();
    await installMockGateway(page);
    await page.goto(suite.server.baseUrl + "chat");
    const trigger = page.locator(".agent-chat__header--mobile .chat-header-session-menu__trigger");
    const menu = page.locator(".agent-chat__header--mobile").getByRole("menu");
    for (const position of [undefined, { x: 4, y: 4 }]) {
      await trigger.tap({ position });
      await menu.getByRole("menuitem").first().waitFor();
      await page.keyboard.press("Escape");
      await menu.waitFor({ state: "hidden" });
    }
  });

  it("keeps WebKit responsive when a rail tooltip hands off to a pinned page's tooltip", async () => {
    const context = await webkitBrowser!.newContext({
      viewport: { width: 1100, height: 860 },
      serviceWorkers: "block",
      reducedMotion: "no-preference",
    });
    const page = await context.newPage();
    page.setDefaultTimeout(controlUiE2eWaitTimeoutMs);
    try {
      const sessions = [0, 1].map((index) =>
        createControlUiSessionRow(`agent:main:tooltip-${index}`, `Tooltip ${index}`, index),
      );
      await installMockGateway(page, { sessions, sessionKey: sessions[0]!.key });
      await page.goto(suite.server.baseUrl);
      const views = page.locator(".sidebar-rail openclaw-tooltip > .sidebar-rail__button");
      const pin = page.locator(".sidebar-rail__pin[title]").first();
      await pin.waitFor();
      const pinTitle = (await pin.getAttribute("title"))!;
      const tooltipOpen = (text: string, timeout?: number) =>
        page
          .locator(".tooltip-surface[data-phase='open']", {
            has: page.getByText(text, { exact: true }),
          })
          .waitFor({ timeout });
      const hoverCenter = async (target: typeof pin) => {
        const box = (await target.boundingBox())!;
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      };
      await hoverCenter(views.nth(0));
      await tooltipOpen((await views.nth(0).getAttribute("aria-label"))!);
      await hoverCenter(views.nth(1));
      await tooltipOpen((await views.nth(1).getAttribute("aria-label"))!);
      await page.waitForTimeout(1_500);
      await hoverCenter(pin);

      const responsive = await Promise.race([
        tooltipOpen(pinTitle, 20_000).then(() => "open" as const),
        new Promise<"hung">((resolve) => {
          setTimeout(() => resolve("hung"), 15_000);
        }),
      ]);
      expect(responsive, "WebKit stopped answering after the tooltip swap").not.toBe("hung");
    } finally {
      await context.close().catch(() => undefined);
    }
  }, 60_000);
});
