import { webkit, type Browser } from "playwright";
import { expect, it } from "vitest";
import { selectChatLayoutAction } from "../test-helpers/chat-layout-menu.ts";
import { controlUiE2eWaitTimeoutMs, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiSessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { thinkingLevels } from "./chat-flow.test-support.ts";
import { layoutBox } from "./chat-presentation.test-support.ts";
import { openChatSidePanelType } from "./chat-side-panel.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

let webkitBrowser: Browser;
const suite = createControlUiE2eSuite({
  name: "Control UI composer picker layout",
  resources: {
    async run() {
      webkitBrowser = await webkit.launch({ headless: true });
    },
    async close() {
      await webkitBrowser?.close();
    },
  },
});

suite.define(() => {
  it("keeps a phone draft at its caret through sheet dismissal", async () => {
    const context = await webkitBrowser.newContext({
      viewport: { width: 393, height: 852 },
      isMobile: true,
      hasTouch: true,
      reducedMotion: "reduce",
    });
    try {
      const page = await context.newPage();
      const gateway = await installMockGateway(page, {
        models: [
          {
            id: "gpt-5.5",
            name: "GPT-5.5",
            provider: "openai",
            reasoning: true,
            thinkingLevels: thinkingLevels("low", "medium", "high"),
            thinkingDefault: "medium",
          },
        ],
        sessions: [
          createControlUiSessionRow("agent:main:main", "Main", 1, {
            thinkingLevel: "medium",
            thinkingLevels: thinkingLevels("low", "medium", "high"),
          }),
        ],
      });
      for (const route of ["chat", "new?agent=main"]) {
        await page.goto(suite.server.baseUrl + route);
        const composer = page.locator(".agent-chat__input");
        const editor = composer.locator("textarea");
        const trigger = composer.locator("[data-chat-model-select]");
        const sheet = composer.locator("[popover][data-mobile-model-sheet]");
        await editor.tap();
        await page.keyboard.type("Hello world");
        await editor.evaluate((node: HTMLTextAreaElement) => node.setSelectionRange(5, 5));
        const interruptions = await editor.evaluateHandle((node) => {
          const events: string[] = [];
          node.addEventListener("blur", () => events.push("blur"));
          visualViewport?.addEventListener("resize", () => events.push("resize"));
          return events;
        });
        const selected = await trigger.getAttribute("data-chat-select-value");
        for (const [index, exit] of ["backdrop", "close"].entries()) {
          await trigger.tap();
          await sheet.getByRole("tab", { name: "Effort & Speed", exact: true }).tap();
          if (exit === "backdrop") {
            await page.touchscreen.tap(196, 6);
          } else {
            const fast = sheet.getByRole("radio", { name: "Fast", exact: true });
            const effort = sheet.locator("[data-chat-thinking-preview-committed]");
            const level = await effort.textContent();
            await fast.tap();
            expect(await effort.textContent()).toBe(level);
            expect(await fast.getAttribute("aria-checked")).toBe("true");
            await sheet.getByRole("button", { name: "Close model picker", exact: true }).tap();
          }
          await sheet.waitFor({ state: "hidden", timeout: 3000 });
          await page.keyboard.type("!");
          expect(await editor.inputValue()).toBe("Hello" + "!".repeat(index + 1) + " world");
          expect(await interruptions.jsonValue()).toEqual([]);
          expect(await trigger.getAttribute("data-chat-select-value")).toBe(selected);
        }
        await trigger.tap();
        await sheet.getByRole("button", { name: "Search models", exact: true }).tap();
        await sheet.getByRole("combobox", { name: "Search models", exact: true }).tap();
        await page.keyboard.type("GPT");
        await sheet.getByRole("tab", { name: "Effort & Speed", exact: true }).tap();
        await sheet.getByRole("button", { name: "Close model picker", exact: true }).tap();
        await sheet.waitFor({ state: "hidden" });
        expect(await editor.evaluate((node) => node === document.activeElement)).toBe(true);
        await page.keyboard.type("?");
        expect(await editor.inputValue()).toBe("Hello!!? world");
        await editor.evaluate((node: HTMLTextAreaElement) => node.blur());
        await trigger.tap();
        await sheet.getByRole("button", { name: "Close model picker", exact: true }).tap();
        await sheet.waitFor({ state: "hidden" });
        expect(await editor.evaluate((node) => node === document.activeElement)).toBe(false);
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
      }
    } finally {
      await context.close();
    }
  });

  it("centers the composer plus and close icons on mobile and desktop", async () => {
    const offsets: number[] = [];
    for (const width of [393, 1280]) {
      await suite.withPage({ viewport: { width, height: 852 } }, async ({ page }) => {
        await page.emulateMedia({ reducedMotion: "reduce" });
        await installMockGateway(page);
        for (const route of ["new?agent=main", "chat"]) {
          await page.goto(suite.server.baseUrl + route);
          const composer = page.locator(".agent-chat__input");
          const trigger = composer.locator(".agent-chat__input-btn--attach");
          await trigger.waitFor();
          for (const open of [false, true]) {
            if (open) {
              await trigger.click();
              await expect.poll(() => trigger.getAttribute("aria-expanded")).toBe("true");
              await page.locator(".agent-chat__capability-menu-panel").waitFor();
            }
            const offset = await trigger.evaluate((button) => {
              const target = button.getBoundingClientRect();
              const icon = button.querySelector("svg")!.getBoundingClientRect();
              return Math.max(
                Math.abs(icon.x + icon.width / 2 - target.x - target.width / 2),
                Math.abs(icon.y + icon.height / 2 - target.y - target.height / 2),
              );
            });
            offsets.push(offset);
            if (open) {
              await page.keyboard.press("Escape");
              await expect.poll(() => trigger.getAttribute("aria-expanded")).toBe("false");
            }
          }
        }
      });
    }
    expect(Math.max(...offsets), JSON.stringify(offsets)).toBeLessThanOrEqual(0.5);
  });

  it("reaches the final model with only the catalog list scrolling", async () => {
    await suite.withPage(
      { viewport: { width: 393, height: 500 }, isMobile: true, hasTouch: true },
      async ({ page }) => {
        await page.emulateMedia({ reducedMotion: "reduce" });
        await installMockGateway(page, {
          models: Array.from({ length: 24 }, (_, index) => ({
            id: "model-" + index,
            name: "Example Model " + index,
            provider: "example",
          })),
        });
        await page.goto(suite.server.baseUrl + "new?agent=main");
        const trigger = page.locator("[data-chat-model-select]");
        await trigger.click();
        const panel = page.locator(".chat-picker-overlay:popover-open");
        const options = panel.locator(".chat-controls__model-options");
        await panel.getByRole("option").first().waitFor();
        // The disclosure is the final virtual row of the collapsed list.
        await options.evaluate((node) => node.scrollTo(0, node.scrollHeight));
        await panel.locator("[data-chat-model-more-toggle]").click();
        await options.evaluate((node) => node.scrollTo(0, node.scrollHeight));
        const lastModel = panel.locator('[data-chat-model-option="example/model-23"]');
        await lastModel.scrollIntoViewIfNeeded();
        expect(await panel.evaluate((node) => node.scrollHeight - node.clientHeight)).toBe(0);
        await lastModel.click();
        expect(await trigger.textContent()).toContain("Model 23");
        if (await panel.isVisible()) {
          await page.keyboard.press("Escape");
        }
        await panel.waitFor({ state: "hidden" });
      },
    );
  });

  it.each(["chromium", "webkit"] as const)(
    "keeps model and effort reachable when Files narrows the composer in %s",
    async (engine) => {
      const options = { viewport: { width: 1100, height: 729 }, serviceWorkers: "block" as const };
      const context =
        engine === "chromium"
          ? await suite.newBrowserContext(options)
          : await webkitBrowser.newContext(options);
      const page = await context.newPage();
      page.setDefaultTimeout(controlUiE2eWaitTimeoutMs);
      try {
        const gateway = await installMockGateway(page, {
          models: [{ id: "gpt-5.5", name: "GPT-5.5", provider: "openai", reasoning: true }],
          sessions: [
            createControlUiSessionRow("agent:main:main", "Main", 1, {
              contextTokens: 200_000,
              thinkingLevel: "medium",
              thinkingLevels: thinkingLevels("low", "medium", "high"),
              totalTokens: 21_000,
              totalTokensFresh: true,
            }),
          ],
        });
        const composer = page.locator(".agent-chat__input");
        const workspace = page.locator('[data-panel-slot="workspace"]');
        const prepareComposer = async () => {
          await page.setViewportSize({ width: 1100, height: 729 });
          await page.goto(`${suite.server.baseUrl}chat`);
          await gateway.waitForRequest("sessions.messages.subscribe");
          await composer.locator('[data-chat-thinking-select="true"]').waitFor();
          await openChatSidePanelType(page, "Files");
          await workspace.waitFor({ state: "visible" });
          await expect
            .poll(() => composer.evaluate((node) => node.getBoundingClientRect().width))
            .toBeLessThan(360);
        };
        await prepareComposer();

        // Files keeps the first two composers narrow; 600 uses the phone touch targets.
        for (const width of [1100, 1280, 560, 600, 900, 393, 320]) {
          if (width === 560) {
            await selectChatLayoutAction(page, /^(Side panel|Minimize side panel)$/);
            await workspace.waitFor({ state: "hidden" });
          }
          await page.setViewportSize({ width, height: 729 });
          await composer.locator("textarea").click();
          await page.mouse.move(0, 0);
          // The permission label is whole beside its icon or absent, never clipped.
          await expect
            .poll(() => composer.locator(".chat-controls__permission-label").isVisible())
            .toBe(width === 600 || width === 900);
          if (width === 600 || width === 900) {
            const chips = await composer.evaluate((node) => {
              const read = (selector: string) => {
                const trigger = node.querySelector(selector)!;
                const label = trigger.querySelector(".chat-controls__inline-select-label")!;
                const chip = getComputedStyle(trigger);
                const text = getComputedStyle(label);
                const box = label.getBoundingClientRect();
                return {
                  style: [
                    chip.paddingLeft,
                    chip.paddingRight,
                    chip.columnGap,
                    text.fontSize,
                    text.fontWeight,
                    text.lineHeight,
                    text.letterSpacing,
                  ],
                  center: box.y + box.height / 2,
                  clipped: label.scrollWidth > label.clientWidth,
                };
              };
              return {
                permission: read("[data-chat-permission-select]"),
                model: read("[data-chat-model-select]"),
              };
            });
            expect(chips.permission.style).toEqual(chips.model.style);
            expect(Math.abs(chips.permission.center - chips.model.center)).toBeLessThanOrEqual(0.5);
            expect(chips.permission.clipped).toBe(false);
          }
          await expect
            .poll(() =>
              composer.locator(".agent-chat__composer-footer").evaluate((footer) => {
                const bounds = footer.getBoundingClientRect();
                const controls = [
                  ...footer.querySelectorAll<HTMLElement>(
                    ".agent-chat__input-btn--attach, [data-chat-permission-select], .context-ring, " +
                      "[data-chat-model-select], [data-chat-thinking-select], .chat-send-btn",
                  ),
                ]
                  .filter((node) => node.checkVisibility())
                  .map((node) => ({
                    name: node.getAttribute("aria-label") ?? node.className,
                    rect: node.getBoundingClientRect(),
                  }))
                  .filter(({ rect }) => rect.width > 0);
                const overlaps = (a: DOMRect, b: DOMRect) =>
                  Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 &&
                  Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1;
                return {
                  inside: controls.every(
                    ({ rect }) => rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1,
                  ),
                  overlaps: controls.flatMap((a, index) =>
                    controls
                      .slice(index + 1)
                      .filter((b) => overlaps(a.rect, b.rect))
                      .map((b) => [a.name, b.name]),
                  ),
                };
              }),
            )
            .toEqual({ inside: true, overlaps: [] });
          const layout = await composer.evaluate((node) => {
            const ring = node.querySelector<HTMLElement>(".context-ring")!;
            const ringBox = ring.getBoundingClientRect();
            const modelBox = node
              .querySelector("[data-chat-model-select]")!
              .getBoundingClientRect();
            return {
              label: ring.textContent?.trim(),
              accessibleName: ring.getAttribute("aria-label"),
              gap: modelBox.left - ringBox.right,
              centerOffset: Math.abs(
                ringBox.y + ringBox.height / 2 - (modelBox.y + modelBox.height / 2),
              ),
            };
          });
          expect(layout).toMatchObject({
            label: "",
            accessibleName: "Session context usage: 21k of 200k (11%)",
          });
          expect(layout.gap).toBeGreaterThanOrEqual(0);
          expect(layout.gap).toBeLessThanOrEqual(8);
          expect(layout.centerOffset).toBeLessThanOrEqual(1);
          // The third close reproduced the WebKit hang. Exercise every delay with
          // both dismissal paths without reloading the document between presses.
          const delays =
            width === 560
              ? Array.from({ length: 10 }, (_, i) => [100, 0, 16, 32, 64][i % 5]!)
              : [0];
          for (const [cycle, delay] of delays.entries()) {
            for (const [triggerSelector, menuSelector, otherMenuSelector] of [
              ["model", ".chat-controls__model-menu", ".chat-controls__effort-menu"],
              ["thinking", ".chat-controls__effort-menu", ".chat-controls__model-menu"],
            ] as const) {
              const separateEffort = composer.locator("[data-chat-thinking-select]");
              const inSheet = triggerSelector === "thinking" && !(await separateEffort.isVisible());
              const trigger = composer.locator(
                `[data-chat-${inSheet ? "model" : triggerSelector}-select="true"]`,
              );
              const menu = composer.locator(inSheet ? ".chat-controls__model-menu" : menuSelector);
              await expect
                .poll(() =>
                  trigger.evaluate((node) => {
                    const { x, y, width: w, height: h } = node.getBoundingClientRect();
                    return node.contains(document.elementFromPoint(x + w / 2, y + h / 2));
                  }),
                )
                .toBe(true);
              const overlay = menu.locator("..");
              await layoutBox(trigger);
              await trigger.click({ delay });
              await expect.poll(() => menu.isVisible()).toBe(true);
              await expect.poll(() => overlay.getAttribute("data-phase")).toBe("open");
              if (inSheet) {
                await menu.locator('[data-tab-value="preferences"]').click();
              }
              if (triggerSelector === "thinking") {
                await menu.getByRole("slider").waitFor();
              }
              expect(
                await composer
                  .locator(inSheet ? ".chat-controls__effort-menu" : otherMenuSelector)
                  .isVisible(),
              ).toBe(false);
              if (cycle % 2 === 0) {
                await page.keyboard.press("Escape");
              } else if (await menu.getByRole("tab", { name: "Models", exact: true }).isVisible()) {
                // The phone sheet covers its trigger; tap its exposed backdrop instead.
                await page.mouse.click(width / 2, 0);
                await expect.poll(() => overlay.getAttribute("data-phase")).toBe("hidden");
              } else {
                await trigger.click();
              }
              await expect.poll(() => menu.isVisible()).toBe(false);
            }
          }
        }
      } finally {
        await (engine === "chromium" ? suite.closeBrowserContext(context) : context.close());
      }
    },
  );
});
