import type { Page } from "playwright";
import { expect, it } from "vitest";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { seedChatSettings } from "./chat-layout-fixtures.test-support.ts";
import { controlUiE2eBuiltModuleRequest } from "./control-ui-built-module.test-support.ts";
import {
  createControlUiE2eSuite,
  holdModuleResponse,
} from "./control-ui-e2e-suite.test-support.ts";
import { openSidebarPages } from "./sidebar-customization.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Dashboard gallery history",
  startServerBeforeBrowser: true,
});
const twins = "Quarterly archive access";
const rows = Array.from({ length: 105 }, (_, index) => ({
  key: `agent:main:dashboard:${String(index + 100).padStart(8, "0")}-1234-4abc-8def-123456789abc`,
  agentId: "main",
  kind: "direct",
  hasBoard: true,
  boardFace: "dashboard",
  boardPresentation: "expanded",
  displayName: index === 97 || index === 98 ? twins : `Archive dashboard ${index + 1}`,
  updatedAt: 1_800_000_000_000 - (index === 98 ? 97 : index) * 60_000,
  createdActor: { type: "human", id: "mira", label: "Mira" },
}));
const selected = rows[98]!;
const resolveMatch = {
  agentId: "main",
  shortId: selected.key.split(":").at(-1)!.replaceAll("-", ""),
};
const selectedResolution = {
  ...resolveMatch,
  ok: true,
  key: selected.key,
  displayName: twins,
  boardFace: "dashboard",
  boardPresentation: "expanded",
};

function installTwinHistoryGateway(page: Page, sessions: typeof rows) {
  const cases = [selected, rows[97]!].map((row) => {
    const match = {
      agentId: row.agentId,
      shortId: row.key.split(":").at(-1)!.replaceAll("-", ""),
    };
    return { match, resolution: { ...selectedResolution, ...match, key: row.key }, row };
  });
  return installMockGateway(page, {
    sessions,
    featureMethods: ["board.get", "chat.metadata", "chat.startup", "sessions.resolve"],
    methodResponses: {
      "sessions.resolve": {
        cases: cases.map(({ match, resolution }) => ({ match, response: resolution })),
      },
      "chat.startup": {
        cases: cases.map(({ match, resolution, row }) => ({
          match,
          response: { resolution, messages: [], sessionInfo: row },
        })),
      },
      "board.get": {
        cases: cases.map(({ row }) => ({
          match: { sessionKey: row.key },
          response: { sessionKey: row.key, revision: 1, tabs: [], widgets: [] },
        })),
      },
    },
  });
}

async function releaseChromeFocus(page: Page) {
  const point = await page.evaluate(() => {
    const candidates: Array<[number, number]> = [
      [12, innerHeight * 0.45],
      [14, innerHeight * 0.6],
      [innerWidth * 0.83, 18],
      [innerWidth - 2, innerHeight * 0.42],
    ];
    return (
      candidates.find(([x, y]) => {
        const hit = document.elementFromPoint(x, y);
        return hit && !hit.closest("a,button,input,select,textarea,[tabindex],iframe,main");
      }) ?? null
    );
  });
  if (!point) {
    throw new Error("Could not find a non-focusable point outside the gallery.");
  }
  await page.mouse.click(...point);
  expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);
}

suite.define(() => {
  it("returns keyboard focus and scroll to the exact virtualized dashboard after its face renders", async () => {
    await suite.withPage({ viewport: { width: 820, height: 1180 } }, async ({ page }) => {
      await seedChatSettings(page, suite.server.baseUrl, {
        dashboardsDisplay: { view: "list", sort: "updated", group: "none" },
      });
      const gateway = await installMockGateway(page, {
        sessions: rows,
        featureMethods: ["board.get", "chat.metadata", "chat.startup", "sessions.resolve"],
        methodResponses: {
          "sessions.resolve": { cases: [{ match: resolveMatch, response: selectedResolution }] },
          "chat.startup": {
            cases: [
              {
                match: resolveMatch,
                response: { resolution: selectedResolution, messages: [], sessionInfo: selected },
              },
            ],
          },
          "board.get": {
            cases: [
              {
                match: { sessionKey: selected.key },
                response: { sessionKey: selected.key, revision: 1, tabs: [], widgets: [] },
              },
            ],
          },
        },
      });
      await page.goto(`${suite.server.baseUrl}dashboards`);
      const gallery = page.locator("openclaw-dashboards-page");
      const cards = gallery.locator("[data-dashboard-session]");
      await cards.first().waitFor();
      expect(await cards.count()).toBeLessThan(rows.length);
      const target = gallery.locator(`[data-dashboard-session="${selected.key}"] a`);
      const scroller = page.locator(".content").filter({ has: gallery });
      await scroller.hover();
      await page.mouse.wheel(0, await scroller.evaluate((element) => element.scrollHeight * 0.93));
      await target.scrollIntoViewIfNeeded();
      await target.focus();
      const anchorTop = () =>
        target.evaluate(
          (element) =>
            element.getBoundingClientRect().top -
            element.closest(".content")!.getBoundingClientRect().top,
        );
      const top = await anchorTop();
      expect(await gallery.getByRole("link", { name: twins, exact: true }).count()).toBe(2);
      expect(await scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(1_000);
      const href = await target.getAttribute("href");
      const requests = (await gateway.getRequests("board.get", { sessionKey: selected.key }))
        .length;
      await page.keyboard.press("Enter");
      await page.waitForURL((url) => url.pathname === href);
      await page
        .locator(".board-session-surface")
        .getByText("No widgets yet.", { exact: true })
        .waitFor();
      await gateway.waitForRequest("board.get", {
        match: { sessionKey: selected.key },
        after: requests,
      });
      const expectBack = async () => {
        await page.goBack();
        await page.waitForURL((url) => url.pathname === "/dashboards");
        await expect
          .poll(() =>
            target
              .evaluate((element) => element === document.activeElement, undefined, {
                timeout: 1000,
              })
              .catch(() => false),
          )
          .toBe(true);
        await expect.poll(async () => Math.abs((await anchorTop()) - top)).toBeLessThanOrEqual(3);
      };
      await expectBack();
      const restoredScroll = await scroller.evaluate((element) => element.scrollTop);
      await scroller.hover();
      await page.mouse.wheel(0, -650);
      await expect
        .poll(() => scroller.evaluate((element) => element.scrollTop))
        .toBeLessThan(restoredScroll - 500);
      await page.goForward();
      await page.waitForURL((url) => url.pathname === href);
      await page
        .locator(".board-session-surface:visible")
        .getByText("No widgets yet.", { exact: true })
        .waitFor();
      await expectBack();
    });
  });

  it("restores the destination of a same-URL history jump without reviving a cleared filter", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const other = rows[97]!;
      const sessions = [selected, other];
      await installTwinHistoryGateway(page, sessions);
      const gallery = page.locator("openclaw-dashboards-page");
      const cards = gallery.locator("[data-dashboard-session]");
      const field = gallery.getByRole("searchbox", { name: "Search dashboards" });
      const search = async (value: string) => {
        if (!(await field.isVisible())) {
          await gallery.getByRole("button", { name: "Search dashboards", exact: true }).click();
        }
        await field.fill(value);
      };
      const face = page
        .locator(".board-session-surface:visible")
        .getByText("No widgets yet.", { exact: true });
      const open = async (key: string, query: string) => {
        await search(query);
        const link = gallery.locator(`[data-dashboard-session="${key}"] a`);
        const href = (await link.getAttribute("href"))!;
        await link.focus();
        await page.keyboard.press("Enter");
        await page.waitForURL((url) => url.pathname === href);
        await face.waitFor();
      };
      const readReturn = () =>
        Promise.all([
          field.count().then((count) => (count ? field.inputValue() : "")),
          page.evaluate(
            () =>
              document.activeElement
                ?.closest("[data-dashboard-session]")
                ?.getAttribute("data-dashboard-session") ?? null,
          ),
        ]);
      const backToGallery = async () => {
        await page.goBack();
        await page.waitForURL((url) => url.pathname === "/dashboards");
        await cards.first().waitFor();
      };
      await page.goto(`${suite.server.baseUrl}dashboards`);
      const held = await holdModuleResponse(
        page,
        controlUiE2eBuiltModuleRequest("ui/src/pages/chat/route-entry.ts"),
      );
      try {
        await search("Quarterly archive");
        const link = gallery.locator(`[data-dashboard-session="${selected.key}"] a`);
        const href = await link.getAttribute("href");
        const original = await link.elementHandle();
        await link.focus();
        await page.keyboard.press("Enter");
        await page.waitForURL((url) => url.pathname === href);
        await held.request;
        expect(await original.evaluate((element) => element.isConnected)).toBe(true);
        await releaseChromeFocus(page);
        await backToGallery();
        await expect
          .poll(() => original.evaluate((element) => element === document.activeElement))
          .toBe(true);
      } finally {
        held.release();
      }
      await open(selected.key, "Quarterly archive");
      await (
        await openSidebarPages(page)
      )
        .getByRole("link", { name: "Dashboards", exact: true })
        .click();
      await page.waitForURL((url) => url.pathname === "/dashboards");
      await open(other.key, "archive access");
      await backToGallery();
      await expect.poll(readReturn).toEqual(["archive access", other.key]);
      const retained = await gallery.elementHandle();
      await page.evaluate(() => history.go(-2));
      await expect.poll(readReturn).toEqual(["Quarterly archive", selected.key]);
      expect(await retained.evaluate((element) => element.isConnected)).toBe(true);
      await page.evaluate(() => history.go(2));
      await expect.poll(readReturn).toEqual(["archive access", other.key]);
      await field.focus();
      await page.evaluate(() => history.go(-2));
      await expect.poll(readReturn).toEqual(["Quarterly archive", null]);
      await expect
        .poll(() => field.evaluate((element) => element === document.activeElement))
        .toBe(true);
      await page.evaluate(() => history.go(2));
      await expect.poll(readReturn).toEqual(["archive access", null]);
      await releaseChromeFocus(page);
      await page.evaluate(() => history.go(-2));
      await expect.poll(readReturn).toEqual(["Quarterly archive", selected.key]);
      await page.evaluate(() => history.go(2));
      await expect.poll(() => field.inputValue()).toBe("archive access");
      await search("");
      const clearedEntry = await page.evaluate(() => navigation.currentEntry!.key);
      await releaseChromeFocus(page);
      await page.evaluate(() => history.go(-2));
      await expect.poll(readReturn).toEqual(["Quarterly archive", selected.key]);
      await page.evaluate(() => history.go(2));
      await expect.poll(() => page.evaluate(() => navigation.currentEntry?.key)).toBe(clearedEntry);
      await expect.poll(readReturn).toEqual(["", null]);
      await page.evaluate(
        (entry) =>
          new Promise<void>((resolve) => {
            const onPopState = () => {
              if (navigation.currentEntry?.key === entry) {
                removeEventListener("popstate", onPopState);
                resolve();
              } else {
                history.go(2);
              }
            };
            addEventListener("popstate", onPopState);
            history.go(-2);
          }),
        clearedEntry,
      );
      await expect.poll(readReturn).toEqual(["", null]);
      await page.evaluate(() => history.go(-2));
      await expect.poll(() => field.inputValue()).toBe("Quarterly archive");
      const independent = gallery.locator(`[data-dashboard-session="${other.key}"] a`);
      await independent.focus();
      await page.evaluate(() => history.go(2));
      await expect.poll(() => page.evaluate(() => navigation.currentEntry?.key)).toBe(clearedEntry);
      await expect.poll(readReturn).toEqual(["", other.key]);
      await page.evaluate(() => history.go(-2));
      await expect.poll(() => field.inputValue()).toBe("Quarterly archive");
      const activeSearch = await field.elementHandle();
      await field.focus();
      await page.evaluate(() => history.go(2));
      await expect.poll(() => page.evaluate(() => navigation.currentEntry?.key)).toBe(clearedEntry);
      await expect.poll(() => field.inputValue()).toBe("");
      expect(await activeSearch.evaluate((element) => element === document.activeElement)).toBe(
        true,
      );
      await releaseChromeFocus(page);
      await (
        await openSidebarPages(page)
      )
        .getByRole("link", { name: "Usage", exact: true })
        .click();
      await page.waitForURL((url) => url.pathname === "/usage");
      await gallery.waitFor({ state: "hidden" });
      await backToGallery();
      await expect.poll(readReturn).toEqual(["", null]);
    });
  });

  it.each(["usage focus", "fixture blur", "non-focusable chrome"] as const)(
    "does not restore a stale card after leaving Gallery for Usage (%s)",
    async (focusBoundary) => {
      await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
        await installTwinHistoryGateway(page, rows);
        await page.goto(`${suite.server.baseUrl}dashboards`);
        const gallery = page.locator("openclaw-dashboards-page");
        const scroller = page.locator(".content").filter({ has: gallery });
        const link = gallery.locator(`[data-dashboard-session="${selected.key}"] a`);
        await gallery.getByRole("link").first().waitFor();
        await scroller.hover();
        await page.mouse.wheel(
          0,
          await scroller.evaluate((element) => element.scrollHeight * 0.93),
        );
        await link.scrollIntoViewIfNeeded();
        await link.focus();
        const href = await link.getAttribute("href");
        await page.keyboard.press("Enter");
        await page.waitForURL((url) => url.pathname === href);
        await page
          .locator(".board-session-surface:visible")
          .getByText("No widgets yet.", { exact: true })
          .waitFor();
        await page.goBack();
        await page.waitForURL((url) => url.pathname === "/dashboards");
        await expect
          .poll(() => link.evaluate((node) => node === document.activeElement))
          .toBe(true);
        const readScroll = () => scroller.evaluate((element) => element.scrollTop);
        const savedScroll = await readScroll();
        expect(savedScroll).toBeGreaterThan(1_000);
        await scroller.hover();
        await page.mouse.wheel(0, -850);
        await expect.poll(readScroll).toBeLessThan(savedScroll - 600);
        await expect
          .poll(() => link.evaluate((node) => node === document.activeElement))
          .toBe(true);
        await (
          await openSidebarPages(page)
        )
          .getByRole("link", { name: "Usage", exact: true })
          .click();
        await page.waitForURL((url) => url.pathname === "/usage");
        await gallery.waitFor({ state: "hidden" });
        await page.locator("main.content").click({ position: { x: 3, y: 3 } });
        await expect.poll(() => page.evaluate(() => document.activeElement?.tagName)).toBe("MAIN");
        if (focusBoundary === "fixture blur") {
          await page.locator("main.content").blur();
        } else if (focusBoundary === "non-focusable chrome") {
          await releaseChromeFocus(page);
        }
        if (focusBoundary !== "usage focus") {
          expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);
        }
        await page.goBack();
        await page.waitForURL((url) => url.pathname === "/dashboards");
        await gallery.getByRole("link").first().waitFor();
        await page.evaluate(
          () =>
            new Promise<void>((resolve) => {
              requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
            }),
        );
        expect(await readScroll()).toBeLessThan(savedScroll - 600);
        expect(
          await page.evaluate(() => document.activeElement?.closest("[data-dashboard-session]")),
        ).toBeNull();
      });
    },
  );

  it.each([true, false])(
    "restores the mixed-input history anchor (keyboard first: %s)",
    async (keyboardFirst) => {
      await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
        await seedChatSettings(page, suite.server.baseUrl, {
          dashboardsDisplay: { view: "list", sort: "updated", group: "none" },
        });
        await installTwinHistoryGateway(page, [...rows.slice(0, 36), ...rows.slice(97)]);
        const gallery = page.locator("openclaw-dashboards-page");
        const linkFor = (key: string) => gallery.locator(`[data-dashboard-session="${key}"] a`);
        const face = page
          .locator(".board-session-surface:visible")
          .getByText("No widgets yet.", { exact: true });
        const anchorFor = (key: string) =>
          linkFor(key).evaluate(
            (link) =>
              link.getBoundingClientRect().top -
              link.closest(".content")!.getBoundingClientRect().top,
          );
        const open = async (key: string, keyboard: boolean, ratio: number) => {
          const link = linkFor(key);
          await link.scrollIntoViewIfNeeded();
          await link.evaluate(
            (element, { keyboard: byKeyboard, ratio: offsetRatio }) => {
              const viewport = element.closest(".content")!;
              viewport.scrollTop +=
                element.getBoundingClientRect().top -
                viewport.getBoundingClientRect().top -
                viewport.clientHeight * offsetRatio;
              if (!byKeyboard) {
                if (document.activeElement instanceof HTMLElement) {
                  document.activeElement.blur();
                }
                element.addEventListener("mousedown", (event) => event.preventDefault(), {
                  once: true,
                });
              }
            },
            { keyboard, ratio },
          );
          const href = await link.getAttribute("href");
          if (keyboard) {
            await link.focus();
          }
          const anchor = await anchorFor(key);
          if (keyboard) {
            await page.keyboard.press("Enter");
          } else {
            await link.click();
          }
          await page.waitForURL((url) => url.pathname === href);
          await face.waitFor();
          return { key, keyboard, anchor };
        };
        const expectReturn = async ({
          key,
          keyboard,
          anchor,
        }: {
          key: string;
          keyboard: boolean;
          anchor: number;
        }) => {
          await expect
            .poll(async () => Math.abs((await anchorFor(key)) - anchor))
            .toBeLessThanOrEqual(3);
          await expect
            .poll(() =>
              linkFor(key).evaluate(
                (element, expectsFocus) =>
                  document.activeElement === (expectsFocus ? element : document.body),
                keyboard,
              ),
            )
            .toBe(true);
        };
        await page.goto(`${suite.server.baseUrl}dashboards`);
        const first = await open(selected.key, keyboardFirst, 0.72);
        await (
          await openSidebarPages(page)
        )
          .getByRole("link", { name: "Dashboards", exact: true })
          .click();
        await page.waitForURL((url) => url.pathname === "/dashboards");
        const second = await open(rows[97]!.key, !keyboardFirst, 0.85);
        expect(Math.abs(first.anchor - second.anchor)).toBeGreaterThan(60);
        await page.goBack();
        await page.waitForURL((url) => url.pathname === "/dashboards");
        await expectReturn(second);
        const retained = await gallery.elementHandle();
        await page.evaluate(() => history.go(-2));
        await expectReturn(first);
        await page.evaluate(() => history.go(2));
        await expectReturn(second);
        expect(await retained.evaluate((element) => element.isConnected)).toBe(true);
      });
    },
  );
});
