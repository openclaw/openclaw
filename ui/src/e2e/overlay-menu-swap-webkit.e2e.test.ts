import { webkit, type Browser } from "playwright";
import { expect, it } from "vitest";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
import {
  controlUiBundledSettingsStorageKey,
  controlUiE2eWaitTimeoutMs,
  installMockGateway,
  waitForControlUiRoute,
} from "../test-helpers/control-ui-e2e.ts";
import { createControlUiSessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { seedStorage } from "./sidebar-assertions.test-support.ts";

// openclaw/openclaw#196820: WebKit never finished style resolution when an opening menu
// was swapped out for another while the layout changed, freezing the whole Control UI.

let webkitBrowser: Browser | undefined;
const suite = createControlUiE2eSuite({
  name: "overlay menu swap in WebKit",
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

  it("keeps WebKit responsive when a picker replaces the opening agent menu", async () => {
    const context = await webkitBrowser!.newContext({
      viewport: { width: 1440, height: 900 },
      serviceWorkers: "block",
      reducedMotion: "no-preference",
    });
    const page = await context.newPage();
    page.setDefaultTimeout(controlUiE2eWaitTimeoutMs);
    try {
      const sessions = [0, 1].map((index) =>
        createControlUiSessionRow(`agent:main:swap-${index}`, `Swap ${index}`, index),
      );
      await installMockGateway(page, { sessions, sessionKey: sessions[0]!.key });
      await page.goto(`${suite.server.baseUrl}new`);
      await evaluateControlUiContext(page, (app) => app.navigate("appearance"));
      await waitForControlUiRoute(page, { routeId: "appearance" });
      const fontTrigger = page.locator("#settings-font-ui");
      await fontTrigger.waitFor();

      // Playwright input cannot land in the agent menu's first frame, so the page clicks
      // for the user: open the agent menu, then open Home and the font picker as soon as
      // the menu reaches the top layer. Opening the picker closes the agent menu.
      void page
        .evaluate(async () => {
          const press = (target: Element) => {
            target.dispatchEvent(
              new PointerEvent("pointerdown", {
                bubbles: true,
                composed: true,
                pointerType: "mouse",
              }),
            );
            (target as HTMLElement).click();
          };
          press(document.querySelector("button.sidebar-agent-card__main")!);
          while (!document.querySelector("[id^='sidebar-menu-'][id$=':content']:popover-open")) {
            await new Promise((resolve) => {
              setTimeout(resolve, 5);
            });
          }
          press(document.querySelector("button.sidebar-footer-bar__home")!);
          press(document.querySelector("#settings-font-ui")!);
        })
        .catch(() => undefined);

      const responsive = await Promise.race([
        page.waitForFunction(
          () =>
            !document.querySelector("[id^='sidebar-menu-'][id$=':content']:popover-open") &&
            document.querySelector(".picker-select__menu[data-phase='open']") !== null,
          undefined,
          { timeout: 15_000 },
        ),
        new Promise<"hung">((resolve) => {
          setTimeout(() => resolve("hung"), 15_000);
        }),
      ]);
      expect(responsive, "WebKit stopped answering after the menu swap").not.toBe("hung");
      await expect.poll(() => fontTrigger.getAttribute("aria-expanded")).toBe("true");
    } finally {
      await context.close().catch(() => undefined);
    }
  }, 60_000);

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
      await seedStorage(page, {
        [controlUiBundledSettingsStorageKey(suite.server.baseUrl)]: JSON.stringify({
          railShortcuts: ["session-rail:agent:main:tooltip-1"],
        }),
      });
      await page.goto(suite.server.baseUrl);
      const pages = page.locator('.sidebar-rail [data-navigation-view="pages"]');
      const sessionView = page.locator('.sidebar-rail [data-navigation-view="sessions"]');
      const pin = page.locator('.sidebar-rail__pin[title="Tooltip 1"]');
      await pin.waitFor();
      const pinTitle = (await pin.getAttribute("title"))!;
      // Playwright locators pierce the open shadow roots that host tooltip surfaces.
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
      // The second view's tooltip opens as the first one's closes. Moving on to the pin then
      // closes that shadow-hosted tooltip, which leaves the top layer after its exit animation.
      await hoverCenter(pages);
      await tooltipOpen((await pages.getAttribute("aria-label"))!);
      await hoverCenter(sessionView);
      await tooltipOpen((await sessionView.getAttribute("aria-label"))!);
      // The freeze needs the pointer to rest there first: rests under about 0.7 s did not
      // reproduce it in WebKit.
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
