import { expect, it } from "vitest";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiSessionRow as sessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { polledCount, polledFocus } from "./chat-presentation.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { sessionsListResponse } from "./session-management.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Control UI emoji entry" });

suite.define(() => {
  const chat = { route: "chat", selector: ".agent-chat__composer-combobox > textarea" };
  const desktop = { viewport: { width: 1280, height: 800 }, prefix: "Nice " };
  it.each([
    {
      name: "New Session",
      route: "new?agent=main",
      selector: ".new-session-page__message",
      ...desktop,
    },
    {
      name: "narrow multiline Chat",
      ...chat,
      viewport: { width: 390, height: 760 },
      prefix: "A short first line.\nNice ",
    },
  ])(
    "supports compact, anchored emoji entry in $name",
    async ({ route, selector, viewport, prefix }) => {
      await suite.withPage({ viewport }, async ({ page }) => {
        await installMockGateway(page);
        await page.goto(`${suite.server.baseUrl}${route}`);
        const composer = page.locator(selector);
        await composer.waitFor({ state: "visible" });
        await composer.fill(prefix);
        await expect
          .poll(() => composer.evaluate((element) => element.scrollHeight - element.clientHeight))
          .toBeLessThanOrEqual(1);
        const beforeMenu = (await composer.boundingBox())!;
        const openingVisibility = page.evaluate(
          () =>
            new Promise<boolean>((resolve) => {
              const observer = new MutationObserver(() => {
                const popup = document.querySelector(".emoji-menu-popup");
                const openingMenu = popup?.querySelector<HTMLElement>(".emoji-menu");
                if (openingMenu && popup && !popup.matches(":popover-open")) {
                  observer.disconnect();
                  resolve(popup.checkVisibility({ checkVisibilityCSS: true }));
                }
              });
              observer.observe(document.body, { childList: true, subtree: true });
            }),
        );
        await composer.pressSequentially(":smi");
        expect(await openingVisibility).toBe(false);
        const menu = page.getByRole("listbox", { name: /emoji/i });
        await menu.waitFor({ state: "visible" });
        expect(await menu.getByRole("option").count()).toBeGreaterThan(1);
        const word = await composer.evaluate((element: HTMLTextAreaElement, draftPrefix) => {
          const style = getComputedStyle(element);
          const context = document.createElement("canvas").getContext("2d")!;
          context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
          const bounds = element.getBoundingClientRect();
          const line = draftPrefix.slice(draftPrefix.lastIndexOf("\n") + 1);
          return {
            x:
              bounds.left +
              element.clientLeft +
              Number.parseFloat(style.paddingLeft) +
              context.measureText(line).width +
              (Number.parseFloat(style.letterSpacing) || 0) * line.length -
              element.scrollLeft,
            y:
              bounds.top +
              element.clientTop +
              Number.parseFloat(style.paddingTop) +
              (draftPrefix.split("\n").length - 1) * Number.parseFloat(style.lineHeight) -
              element.scrollTop,
          };
        }, prefix);
        expect(Math.abs((await composer.boundingBox())!.y - beforeMenu.y)).toBeLessThan(1);
        await expect
          .poll(async () => Math.abs((await menu.boundingBox())!.x - word.x))
          .toBeLessThan(3);
        await expect
          .poll(async () => {
            const box = (await menu.boundingBox())!;
            return Math.abs(box.y + box.height - (word.y - 6));
          })
          .toBeLessThan(3);
        expect((await menu.boundingBox())!.width).toBeLessThanOrEqual(302);
        const anchor = await page
          .locator(".emoji-menu-popup")
          .evaluateHandle((popup: HTMLElement) => {
            const anchorName = popup.style.getPropertyValue("position-anchor");
            return [...document.querySelectorAll<HTMLElement>("[style]")].find((element) =>
              element.style
                .getPropertyValue("anchor-name")
                .split(",")
                .some((name) => name.trim() === anchorName),
            );
          });
        const anchorConnected = () =>
          anchor.evaluate((element) => element instanceof Element && element.isConnected);
        await composer.press("ArrowDown");
        await composer.press("ArrowUp");
        expect(await anchorConnected()).toBe(true);
        await composer.press("Tab");
        await expect.poll(() => composer.inputValue()).toBe(`${prefix}😄`);
        await polledFocus(composer).toBe(true);
        await polledCount(menu).toBe(0);
        await expect.poll(anchorConnected).toBe(false);
        await anchor.dispose();

        await composer.fill("Before :smi after");
        await composer.evaluate((element: HTMLTextAreaElement) =>
          element.setSelectionRange(11, 11),
        );
        await composer.press("ArrowLeft");
        await composer.press("ArrowRight");
        await menu.waitFor({ state: "visible" });
        await menu
          .getByRole("option")
          .filter({ has: page.getByText(":smile:", { exact: true }) })
          .click();
        await expect.poll(() => composer.inputValue()).toBe("Before 😄 after");
        await composer.press("ControlOrMeta+z");
        await expect.poll(() => composer.inputValue()).toBe("Before :smi after");

        for (const literalPrefix of [
          "`:smile",
          "```text\n:smile",
          "https://example.com/:smile",
          "\\:smile",
          ":not_a_real_emoji",
        ]) {
          await composer.fill(literalPrefix);
          await composer.pressSequentially(":");
          await expect.poll(() => composer.inputValue()).toBe(`${literalPrefix}:`);
          await polledCount(menu).toBe(0);
        }
      });
    },
  );
  it("links a session from #, keeps Escape dismissed, and undoes the link", async () => {
    await suite.withPage({}, async ({ page }) => {
      const key = "agent:main:dashboard:release";
      await installMockGateway(page, {
        methodResponses: {
          "sessions.list": sessionsListResponse([
            sessionRow("agent:main:main", "Main", 2),
            sessionRow(key, "Release checklist", 1),
          ]),
        },
      });
      await page.goto(`${suite.server.baseUrl}chat`);
      const composer = page.locator(".agent-chat__composer-combobox > textarea");
      const menu = page.getByRole("listbox", { name: "Session suggestions" });
      await composer.pressSequentially("see #rel");
      await menu.waitFor({ state: "visible" });
      await composer.press("Escape");
      await polledCount(menu).toBe(0);
      await composer.fill("see #");
      await composer.press("c");
      await menu.waitFor({ state: "visible" });
      await composer.press("Escape");
      await composer.pressSequentially("h, then");
      await polledCount(menu).toBe(0);
      await composer.fill("compare and tell me why");
      await composer.evaluate((element: HTMLTextAreaElement) => element.setSelectionRange(8, 8));
      await composer.pressSequentially("#rel");
      await menu.getByRole("option", { name: "Release checklist" }).waitFor();
      await composer.press("Enter");
      const linked = `compare [Release checklist](/chat?session=${key}) and tell me why`;
      await expect.poll(() => composer.inputValue()).toBe(linked);
      await page.locator(".chat-composer-editor").first().waitFor();
      await page.keyboard.press("ControlOrMeta+z");
      await expect.poll(() => composer.inputValue()).toBe("compare #reland tell me why");
    });
  });
  it("keeps Escape and the send shortcut working around a # search", async () => {
    await suite.withPage({}, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        methodResponses: {
          "sessions.list": sessionsListResponse([sessionRow("agent:main:main", "Main", 2)]),
        },
      });
      await page.goto(`${suite.server.baseUrl}chat`);
      const composer = page.locator(".agent-chat__composer-combobox > textarea");
      const menu = page.getByRole("listbox", { name: "Session suggestions" });
      await composer.fill("Keep this run active.");
      await composer.press("Enter");
      await gateway.waitForRequest("chat.send");
      const older = sessionRow("agent:main:old", "Older notes", 1);
      const search = async (query: string) => {
        await gateway.deferNext("sessions.list", { search: query });
        await composer.fill("");
        await composer.pressSequentially(`#${query}`);
        await gateway.waitForRequest("sessions.list", { match: { search: query } });
      };

      await search("older");
      await composer.press("Escape");
      await gateway.resolveDeferred("sessions.list", sessionsListResponse([older]));
      await page.waitForTimeout(300);
      expect(await menu.count()).toBe(0);
      expect(await gateway.getRequests("sessions.abort")).toHaveLength(0);

      await search("notes");
      await gateway.resolveDeferred("sessions.list", sessionsListResponse([older]));
      await menu.getByRole("option", { name: "Older notes" }).waitFor();
      await composer.press("ControlOrMeta+Enter");
      await expect.poll(() => composer.inputValue()).toBe("");

      await search("nothing");
      await gateway.resolveDeferred("sessions.list", sessionsListResponse([]));
      await page.waitForTimeout(300);
      await composer.press("Escape");
      await gateway.waitForRequest("sessions.abort");
    });
  });
  it("dismisses the menu when its token is scrolled out of view", async () => {
    await suite.withPage({}, async ({ page }) => {
      await installMockGateway(page);
      await page.goto(`${suite.server.baseUrl}chat`);
      const composer = page.locator(".agent-chat__composer-combobox > textarea");
      await composer.fill("Context line\n".repeat(50));
      await composer.evaluate((element) => {
        element.scrollTop = element.scrollHeight;
      });
      await composer.pressSequentially(":smi");
      const menu = page.getByRole("listbox", { name: /emoji/i });
      await menu.waitFor({ state: "visible" });
      await composer.evaluate((element) => {
        element.scrollTop = 0;
      });
      await polledCount(menu).toBe(0);
      await composer.dispatchEvent("select");
      expect(await composer.getAttribute("aria-expanded")).not.toBe("true");
      await expect.poll(() => composer.inputValue()).toBe("Context line\n".repeat(50) + ":smi");
    });
  });
});
