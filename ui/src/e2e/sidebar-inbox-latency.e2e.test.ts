import type { Page } from "playwright";
import { expect, it } from "vitest";
import { inboxMention } from "../components/sidebar-inbox.test-support.ts";
import {
  defaultControlUiFeatureMethods,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { chatSessionListResponse } from "./chat-flow.test-support.ts";
import { createSidebarCustomizationSuite } from "./sidebar-customization.test-support.ts";

const suite = createSidebarCustomizationSuite("Control UI Inbox opening latency");

async function expectInboxOnNextFrame(page: Page, populated: boolean) {
  const frame = await page.locator(".sidebar-issues-button").evaluate(
    (button) =>
      new Promise<{ visible: boolean; hasItem: boolean; hasSkeleton: boolean }>((resolve) => {
        requestAnimationFrame(() => {
          (button as HTMLButtonElement).click();
          requestAnimationFrame(() => {
            const panel = document.querySelector<HTMLElement>("#sidebar-issues-panel");
            const style = panel && getComputedStyle(panel);
            resolve({
              visible: Boolean(
                panel &&
                panel.getBoundingClientRect().height > 0 &&
                style?.visibility === "visible" &&
                style.opacity === "1",
              ),
              hasItem: Boolean(panel?.querySelector('[data-attention-kind="modelAuthExpired"]')),
              hasSkeleton: Boolean(panel?.querySelector('[class*="skeleton"]')),
            });
          });
        });
      }),
  );
  expect(frame).toEqual({ visible: true, hasItem: populated, hasSkeleton: false });
  if (!populated) {
    await page.locator(".sidebar-issues-panel__empty").waitFor();
  }
  await page.keyboard.press("Escape");
  await page.locator("#sidebar-issues-panel").waitFor({ state: "detached" });
}

suite.define(() => {
  it.each(["reduce", "no-preference"] as const)(
    "dismisses a mention before acknowledgement (%s)",
    async (reducedMotion) => {
      await suite.withPage(
        { reducedMotion, viewport: { width: 1280, height: 800 } },
        async ({ page }) => {
          const first = inboxMention("first");
          const second = inboxMention("second");
          const gateway = await installMockGateway(page, {
            presenceUsers: [
              {
                self: true,
                id: "viewer",
                identity: { type: "profile", id: "viewer" },
                name: "Viewer",
              },
            ],
            featureMethods: [
              ...defaultControlUiFeatureMethods,
              "mentions.list",
              "mentions.dismiss",
            ],
            methodResponses: {
              "mentions.list": {
                gatewayInstanceId: "e2e-gateway-boot",
                revision: 1,
                items: [first, second],
              },
            },
          });
          await page.goto(suite.server.baseUrl + "activity");
          await page.locator(".sidebar-issues-button:visible").click();
          const panel = page.locator("#sidebar-issues-panel");
          const tab = panel.getByRole("tab", { name: /Mentions/ });
          await tab.click();
          const row = panel.locator('[data-mention-id="first"]');
          await gateway.deferNext("mentions.dismiss");
          const opacity = await row.getByRole("button").evaluate((button) => {
            if (!(button instanceof HTMLButtonElement)) {
              throw new Error("Expected a mention dismiss button");
            }
            const article = button.closest("article")!;
            button.focus();
            button.click();
            const exit = article.getAnimations()[0];
            if (!exit?.effect) {
              return null;
            }
            exit.pause();
            exit.currentTime = Number(exit.effect.getComputedTiming().duration) / 2;
            return Number(getComputedStyle(article).opacity);
          });
          await gateway.waitForRequest("mentions.dismiss");
          expect(await tab.locator(".hub-tab__badge").textContent()).toBe("1");
          expect(
            await panel
              .locator('[data-mention-id="second"] summary')
              .evaluate((node) => node === document.activeElement),
          ).toBe(true);
          if (reducedMotion === "reduce") {
            expect(opacity).toBeNull();
          } else {
            expect(opacity).toBeGreaterThan(0);
            expect(opacity).toBeLessThan(1);
            expect(await row.getAttribute("inert")).not.toBeNull();
            await row.evaluate((node) => node.getAnimations()[0]!.finish());
          }
          await row.waitFor({ state: "detached" });
          await gateway.rejectDeferred("mentions.dismiss", { message: "Dismissal failed" });
          await row.waitFor();
          expect(await tab.locator(".hub-tab__badge").textContent()).toBe("2");
          await panel.getByText("Dismissal failed", { exact: true }).waitFor();
        },
      );
    },
  );

  it.each([false, true])("opens loaded Inbox on the next frame (items: %s)", async (populated) => {
    await suite.withPage(
      {
        locale: "en-US",
        reducedMotion: populated ? "no-preference" : "reduce",
        viewport: { width: 1440, height: 900 },
      },
      async ({ page }) => {
        const gateway = await installMockGateway(page, {
          methodResponses: {
            "sessions.list": chatSessionListResponse(),
            "models.authStatus": {
              ts: 1,
              providers: populated
                ? [{ provider: "openai", displayName: "OpenAI", status: "missing", profiles: [] }]
                : [],
            },
          },
        });
        await page.goto(`${suite.server.baseUrl}new`);
        await gateway.waitForRequest("models.authStatus");
        const button = page.locator(".sidebar-issues-button");
        const emptyOrItem = page.locator(
          populated
            ? '#sidebar-issues-panel [data-attention-kind="modelAuthExpired"]'
            : ".sidebar-issues-panel__empty",
        );
        await button.waitFor();
        await button.click();
        await emptyOrItem.waitFor();
        await page.keyboard.press("Escape");
        await page.locator("#sidebar-issues-panel").waitFor({ state: "detached" });
        await expectInboxOnNextFrame(page, populated);

        await page.locator(".sidebar-recent-session__link").first().click();
        await page.getByRole("textbox", { name: "Chat composer", exact: true }).waitFor();
        await expectInboxOnNextFrame(page, populated);

        const connections = await gateway.getRequests("connect");
        await gateway.closeLatest();
        await gateway.waitForRequest("connect", { after: connections.length });
        await page.locator(".sidebar-issues-button").waitFor();
        await expectInboxOnNextFrame(page, false);
        await page.locator("[data-chat-model-select]:visible").click();
        await gateway.waitForRequest("models.authStatus", { after: 1 });
        await page.keyboard.press("Escape");
        if (populated) {
          await page.locator(".sidebar-issues-button__count").waitFor();
        }
        await expectInboxOnNextFrame(page, populated);

        const reads = await gateway.getRequests("cron.list");
        await gateway.deferNext("cron.list");
        await gateway.emitGatewayEvent("cron.inventory.changed", {});
        await gateway.waitForRequest("cron.list", { after: reads.length });
        await expectInboxOnNextFrame(page, populated);
        await gateway.resolveDeferred("cron.list");
      },
    );
  });
});
