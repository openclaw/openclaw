import { webkit, type Browser } from "playwright";
import { expect, it } from "vitest";
import { selectChatLayoutAction } from "../test-helpers/chat-layout-menu.ts";
import { controlUiE2eWaitTimeoutMs, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiSessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { sendMessage, timedText } from "./chat-flow-fixtures.test-support.ts";
import { requireRecord, thinkingLevels } from "./chat-flow.test-support.ts";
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
  it("defers active chat model reads through two turns until picker open in WebKit", async () => {
    const page = await webkitBrowser.newPage({ serviceWorkers: "block" });
    page.setDefaultTimeout(controlUiE2eWaitTimeoutMs);
    try {
      const sessionKey = "agent:main:main";
      const model = { id: "sample", name: "Sample model", provider: "openai" };
      const gateway = await installMockGateway(page, {
        sessionKey,
        sessions: [
          createControlUiSessionRow(sessionKey, "Main", 1, {
            model: model.id,
            modelDisplayName: model.name,
            totalTokens: 100,
            contextTokens: 8192,
          }),
        ],
        models: [model, { ...model, id: "other", name: "Other model" }],
      });
      await page.goto(suite.server.baseUrl + "chat");
      await gateway.waitForRequest("sessions.messages.subscribe");
      const picker = page.locator("[data-chat-model-select]");
      await expect.poll(() => picker.textContent()).toContain(model.name);
      const quiet = async () => {
        expect.soft(await gateway.getRequests("models.list")).toHaveLength(0);
        expect.soft(await gateway.getRequests("models.authStatus")).toHaveLength(0);
      };
      await quiet();
      for (const [trigger, panel] of [
        [".context-ring", ".context-usage__popover"],
        [".sidebar-issues-button", ".sidebar-issues-panel"],
      ] as const) {
        await page.locator(trigger).click();
        await page.locator(panel).waitFor();
        await quiet();
        await page.keyboard.press("Escape");
      }
      for (const [after, reply] of ["First reply", "Second reply"].entries()) {
        await sendMessage(page, `Question ${after + 1}`);
        const { params } = await gateway.waitForRequest("chat.send", { after });
        await gateway.emitGatewayEvent("chat", {
          sessionKey,
          runId: requireRecord(params).idempotencyKey,
          seq: 1,
          state: "final",
          message: timedText("assistant", reply),
        });
        await page.locator(".chat-group.assistant .chat-text", { hasText: reply }).waitFor();
        await quiet();
      }
      await picker.click();
      await page.locator('[data-chat-model-option="openai/other"]').waitFor();
      expect(await gateway.getRequests("models.list")).toHaveLength(1);
      expect(await gateway.getRequests("models.authStatus")).toHaveLength(1);
    } finally {
      await page.close();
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
        await page.locator("[data-chat-model-more-toggle]").click();
        const options = panel.locator(".chat-controls__model-options");
        await options.evaluate((node) => node.scrollTo(0, node.scrollHeight));
        const lastModel = panel.locator('[data-chat-model-option="example/model-23"]');
        await lastModel.scrollIntoViewIfNeeded();
        expect(await panel.evaluate((node) => node.scrollHeight - node.clientHeight)).toBe(0);
        await lastModel.click();
        expect(await trigger.textContent()).toContain("Model 23");
        expect(await panel.isVisible()).toBe(false);
      },
    );
  });

  it.each(["chromium", "webkit"] as const)(
    "keeps model and effort targets separate when Files narrows the composer in %s",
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

        for (const width of [1100, 1280, 560, 600, 900, 393, 320]) {
          if (width === 560) {
            await selectChatLayoutAction(page, /^(Side panel|Minimize side panel)$/);
            await workspace.waitFor({ state: "hidden" });
          }
          await page.setViewportSize({ width, height: 729 });
          await composer.locator("textarea").click();
          await page.mouse.move(0, 0);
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
          const delays =
            width === 560
              ? Array.from({ length: 10 }, (_, i) => [100, 0, 16, 32, 64][i % 5]!)
              : [0];
          for (const [cycle, delay] of delays.entries()) {
            for (const [triggerSelector, menuSelector, otherMenuSelector] of [
              ["model", ".chat-controls__model-menu", ".chat-controls__effort-menu"],
              ["thinking", ".chat-controls__effort-menu", ".chat-controls__model-menu"],
            ] as const) {
              const trigger = composer.locator(`[data-chat-${triggerSelector}-select="true"]`);
              await expect
                .poll(() =>
                  trigger.evaluate((node) => {
                    const { x, y, width: w, height: h } = node.getBoundingClientRect();
                    return node.contains(document.elementFromPoint(x + w / 2, y + h / 2));
                  }),
                )
                .toBe(true);
              const overlay = composer.locator(menuSelector).locator("..");
              await layoutBox(trigger);
              await trigger.click({ delay });
              await expect.poll(() => composer.locator(menuSelector).isVisible()).toBe(true);
              await expect.poll(() => overlay.getAttribute("data-phase")).toBe("open");
              expect(await composer.locator(otherMenuSelector).isVisible()).toBe(false);
              if (cycle % 2 === 0) {
                await page.keyboard.press("Escape");
              } else if (triggerSelector === "model" && width <= 640) {
                await page.mouse.click(width / 2, 0);
                await expect.poll(() => overlay.getAttribute("data-phase")).toBe("hidden");
                await composer.locator("textarea").click();
              } else {
                await trigger.click();
              }
              await expect.poll(() => composer.locator(menuSelector).isVisible()).toBe(false);
            }
          }
        }
      } finally {
        await (engine === "chromium" ? suite.closeBrowserContext(context) : context.close());
      }
    },
  );
});
