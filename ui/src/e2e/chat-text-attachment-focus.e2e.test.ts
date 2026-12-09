import type { Locator, Page, Route } from "playwright";
import { expect, it } from "vitest";
import {
  createChatFlowE2eSuite,
  expectDefined,
  installMockGateway,
} from "./chat-flow.test-support.ts";

const suite = createChatFlowE2eSuite();
const fixture = (id: string) => ({
  label:
    "Reading-room evening handoff checklist for the December planning session - " + id + ".txt",
  url: "/__openclaw__/assistant-media?source=" + id + ".txt&mediaTicket=fixture-" + id,
  text: (id + " reading notes. Café, 雪 and 🦞.\n").repeat(55),
});
const files = [fixture("Amber"), fixture("Violet")] as const;

async function focusByTab(page: Page, control: Locator, direction = "Tab") {
  const original = await control.elementHandle();
  for (let i = 0; i < 60; i++) {
    if (await original?.evaluate((element) => element === document.activeElement)) {
      return;
    }
    await page.keyboard.press(direction);
  }
  throw new Error("The visible control was not reached by Tab");
}

suite.define(() => {
  it.each([390, 1440])(
    "preserves attachment focus through the native text reader at %d px",
    async (width) => {
      const narrow = width === 390;
      await suite.withPage(
        { viewport: { width, height: 900 }, hasTouch: narrow, isMobile: narrow },
        async ({ page }) => {
          const [amber, violet] = files;
          const requests: string[] = [];
          const held: Route[] = [];
          const reply = (route: Route, file: typeof amber) =>
            route.fulfill({ contentType: "text/plain; charset=utf-8", body: file.text });
          const refuse = (route: Route) => route.fulfill({ status: 503 });
          for (const file of files) {
            await page.route(new URL(file.url, suite.server.baseUrl).href, async (route) => {
              requests.push(file.label);
              if (file === amber) {
                await reply(route, amber);
              } else if (requests.filter((label) => label === violet.label).length === 1) {
                await refuse(route);
              } else {
                held.push(route);
              }
            });
          }
          await installMockGateway(page, {
            historyMessages: [
              {
                role: "user",
                content: [
                  { type: "text", text: "Review the two handoffs." },
                  ...files.map(({ label, url }) => ({
                    type: "attachment",
                    attachment: { kind: "document", label, url, mimeType: "text/plain" },
                  })),
                ],
              },
            ],
          });
          await page.goto(suite.server.baseUrl + "chat");
          const open = (label: string) =>
            page.getByRole("button", { name: "Open " + label + " in the side panel", exact: true });
          const panel = page.locator("openclaw-chat-detail-panel:visible");
          const reader = panel.locator("pre:visible");
          const close = (label: string) =>
            narrow
              ? page
                  .locator(".chat-mobile-host")
                  .getByRole("button", { name: "Close", exact: true })
              : page.getByRole("button", { name: "Close tab: " + label, exact: true });
          const downloads: string[] = [];
          page.on("download", (download) => downloads.push(download.suggestedFilename()));
          await focusByTab(page, open(amber.label));
          const visibleTitles = page.locator(
            ".chat-assistant-attachment-card--compact .chat-assistant-attachment-card__title",
          );
          expect
            .soft(
              await visibleTitles.evaluateAll((titles) =>
                titles.map((title) => {
                  const text = title.firstChild;
                  const length = text?.textContent?.length;
                  if (!text || !length) {
                    return false;
                  }
                  const range = document.createRange();
                  range.setStart(text, Math.max(0, length - 10));
                  range.setEnd(text, length);
                  const bounds = title.getBoundingClientRect();
                  return [...range.getClientRects()].every(
                    (rect) =>
                      rect.right <= bounds.right + 0.5 && rect.bottom <= bounds.bottom + 0.5,
                  );
                }),
              ),
            )
            .toEqual([true, true]);
          const first = await open(amber.label).elementHandle();
          await page.keyboard.press("Enter");
          await reader.waitFor();
          expect(await reader.textContent()).toBe(amber.text);
          if (narrow) {
            await expect
              .poll(() => page.evaluate(() => document.activeElement?.getAttribute("aria-label")))
              .toBe(amber.label);
          }
          const downloadAction = panel.getByRole("link", {
            name: "Download " + amber.label,
            exact: true,
          });
          await focusByTab(page, downloadAction);
          expect(requests).toEqual([amber.label]);
          expect(downloads).toEqual([]);
          if (narrow) {
            const filesButton = panel
              .locator(".sidebar-file-mobile__rail")
              .getByRole("button", { name: "Files", exact: true });
            await page.keyboard.press("Shift+Tab");
            await expect
              .poll(() => filesButton.evaluate((element) => element === document.activeElement))
              .toBe(true);
            await page.keyboard.press("Enter");
            await panel.waitFor({ state: "hidden" });
            await focusByTab(page, close(amber.label), "Shift+Tab");
            await page.keyboard.press("Enter");
            await expect
              .poll(() => first?.evaluate((element) => element === document.activeElement))
              .toBe(true);
          }
          const second = await open(violet.label).elementHandle();
          if (narrow) {
            await visibleTitles.filter({ hasText: violet.label }).tap();
          } else {
            await focusByTab(page, open(violet.label));
            await page.keyboard.press("Enter");
          }
          const retry = panel.getByRole("button", { name: "Retry", exact: true });
          const retryButton = await retry.elementHandle();
          if (narrow) {
            await retry.tap();
          } else {
            await focusByTab(page, retry);
            await page.keyboard.press("Enter");
          }
          await expect.poll(() => held.length).toBe(1);
          expect(await retryButton?.evaluate((element) => element === document.activeElement)).toBe(
            true,
          );
          expect(await retry.getAttribute("aria-disabled")).toBe("true");
          await page.keyboard.press("Enter");
          await refuse(expectDefined(held[0]));
          await expect.poll(() => retry.getAttribute("aria-disabled")).toBeNull();
          expect(await retryButton?.evaluate((element) => element === document.activeElement)).toBe(
            true,
          );
          await page.keyboard.press("Enter");
          await expect.poll(() => held.length).toBe(2);
          if (!narrow) {
            const amberTab = page.getByRole("tab", { name: amber.label, exact: true });
            await amberTab.click();
            await reply(expectDefined(held[1]), violet);
            await expect.poll(() => reader.textContent()).toBe(amber.text);
            expect(await amberTab.evaluate((element) => element === document.activeElement)).toBe(
              true,
            );
            await page.getByRole("tab", { name: violet.label, exact: true }).click();
          } else {
            await reply(expectDefined(held[1]), violet);
            await expect
              .poll(() => reader.evaluate((element) => element === document.activeElement))
              .toBe(true);
          }
          await expect.poll(() => reader.textContent()).toBe(violet.text);
          await close(violet.label).click();
          if (narrow) {
            await expect
              .poll(() => second?.evaluate((element) => element === document.activeElement))
              .toBe(true);
          } else {
            const amberTab = page.getByRole("tab", { name: amber.label, exact: true });
            await expect
              .poll(() => amberTab.evaluate((element) => element === document.activeElement))
              .toBe(true);
            await close(amber.label).click();
            await expect
              .poll(() => first?.evaluate((element) => element === document.activeElement))
              .toBe(true);
          }
          expect(requests).toEqual([amber.label, violet.label, violet.label, violet.label]);
          expect(downloads).toEqual([]);
        },
      );
    },
  );
});
