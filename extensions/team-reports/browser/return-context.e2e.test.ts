import type { Frame, Page } from "playwright";
import { expect, it } from "vitest";
import { createControlUiE2eSuite } from "../../../ui/src/e2e/control-ui-e2e-suite.test-support.js";
import { installMockGateway } from "../../../ui/src/test-helpers/control-ui-e2e.js";
import { renderPeoplePage, renderPersonPage } from "../src/render/html.js";
import { renderWorkSessionsPage } from "../src/render/work-sessions.js";

const suite = createControlUiE2eSuite({ name: "Team Reports return context" });
const basePath = "/plugins/team-reports";
const directory = basePath + "/people/";
const person = directory + "outbound/";
const owned = basePath + "/sessions/?person=outbound";
const outbound = { github: ["outbound"], display: "Taylor Harbor — Outbound" };
const inbound = { github: ["inbound"], display: "Taylor Harbor — Inbound" };
const quiet = { github: ["quiet"], display: "Taylor Harbor — Quiet" };
const people = [
  ...Array.from({ length: 18 }, (_, i) => ({ github: ["member-" + i], display: "Member " + i })),
  inbound,
  outbound,
];
const dayKey = "2026-12-07";
const days = people.map(({ github: [login] }) => ({
  login: login!,
  dayKey,
  githubTotal: 1,
  discordMessages: 0,
  commits: 1,
  prsOpened: 0,
  prsMerged: 0,
  prsClosed: 0,
  issuesOpened: 0,
  issuesClosed: 0,
  issueComments: 0,
  reviewComments: 0,
}));
const work = {
  available: true as const,
  sessions: [{ key: "agent:main:dashboard:synthetic-outbound", label: "Outbound work" }],
  nextOffset: 40,
};

async function openDirectory(page: Page) {
  await installMockGateway(page, {
    controlUiTabs: [
      { pluginId: "team-reports", id: "team-reports", label: "Reports", path: directory },
    ],
  });
  await page.route("https://**", (route) => route.abort());
  await page.route("**" + basePath + "/**", (route) => {
    const url = new URL(route.request().url());
    const ctx = { basePath, absoluteUrl: url.href, displayTimezone: "UTC", nonce: "fixture" };
    const offset = Number(url.searchParams.get("offset") ?? 0);
    if (url.pathname === directory) {
      return route.fulfill({
        contentType: "text/html",
        body: renderPeoplePage(ctx, [...people, quiet], days, dayKey),
      });
    }
    if (url.pathname === person || url.pathname === directory + "inbound/") {
      const member = url.pathname === person ? outbound : inbound;
      return route.fulfill({
        contentType: "text/html",
        body: renderPersonPage(ctx, member, [], member === outbound ? work : undefined),
      });
    }
    if (url.pathname === basePath + "/sessions/" && url.searchParams.get("person") === "outbound") {
      return route.fulfill({
        contentType: "text/html",
        body: renderWorkSessionsPage(
          ctx,
          offset ? { ...work, nextOffset: undefined } : work,
          offset,
          "outbound",
          true,
        ),
      });
    }
    return route.fulfill({ status: 404, body: "Not found" });
  });
  await page.goto(suite.server.baseUrl + "plugin?plugin=team-reports&id=team-reports");
  const frame = await (
    await page.locator("iframe.plugin-tab-embed__frame").elementHandle()
  )?.contentFrame();
  if (!frame) {
    throw new Error("Reports frame did not mount");
  }
  await inFrame(frame, directory);
  return frame;
}

async function inFrame(frame: Frame, path: string) {
  await frame.waitForURL((url) => url.pathname + url.search === path);
  await frame.locator("html[data-js]").waitFor();
  await expect
    .poll(async () => {
      await frame.page().mouse.move(195, 422);
      return frame.locator("html:hover").count();
    })
    .toBe(1);
}

async function activeLink(frame: Frame) {
  return frame.evaluate(() => document.activeElement?.getAttribute("href")?.split("#")[0]);
}

async function traverse(page: Page, frame: Frame, path: string, step = -1) {
  const cdp = await page.context().newCDPSession(page);
  try {
    const { entries, currentIndex } = await cdp.send("Page.getNavigationHistory");
    await cdp.send("Page.navigateToHistoryEntry", { entryId: entries[currentIndex + step]!.id });
    await inFrame(frame, path);
  } finally {
    await cdp.detach();
  }
}

suite.define(() => {
  it("restores the checked filter, scroll and exact openers on browser Back", async () => {
    await suite.withPage({ viewport: { width: 390, height: 844 } }, async ({ page }) => {
      const frame = await openDirectory(page);
      const filter = frame.getByRole("checkbox", { name: "Hide people with zero activity" });
      const card = frame.getByRole("link", { name: /Taylor Harbor — Outbound/ });
      await filter.press("Space");
      await card.focus();
      const y = await frame.evaluate(() => scrollY);
      expect(y).toBeGreaterThan(0);
      await card.press("Enter");
      await inFrame(frame, person);
      await frame.getByRole("link", { name: "All owned sessions" }).press("Enter");
      await inFrame(frame, owned);
      await traverse(page, frame, person);
      await expect.poll(() => activeLink(frame)).toBe(owned);
      await traverse(page, frame, directory);
      await expect.poll(() => activeLink(frame)).toBe(person);
      expect(await filter.isChecked()).toBe(true);
      expect(await frame.getByRole("link", { name: /Taylor Harbor — Quiet/ }).isVisible()).toBe(
        false,
      );
      expect(await frame.evaluate(() => scrollY)).toBe(y);
      await traverse(page, frame, person, 1);
      await expect.poll(() => activeLink(frame)).toBe(owned);
      await traverse(page, frame, directory);
      await expect.poll(() => activeLink(frame)).toBe(person);
      expect(await filter.isChecked()).toBe(true);
      expect(await frame.getByRole("link", { name: /Taylor Harbor — Quiet/ }).isVisible()).toBe(
        false,
      );
      expect(await frame.evaluate(() => scrollY)).toBe(y);
    });
  });

  it("returns from a filtered page to that person, then to their filtered directory position", async () => {
    await suite.withPage({ viewport: { width: 390, height: 844 } }, async ({ page }) => {
      const frame = await openDirectory(page);
      const filter = frame.getByRole("checkbox", { name: "Hide people with zero activity" });
      await filter.click();
      const card = frame.getByRole("link", { name: /Taylor Harbor — Outbound/ });
      await card.scrollIntoViewIfNeeded();
      const y = await frame.evaluate(() => scrollY);
      await card.click();
      await inFrame(frame, person);
      const all = frame.getByRole("link", { name: "All owned sessions" });
      await all.scrollIntoViewIfNeeded();
      const personY = await frame.evaluate(() => scrollY);
      await all.click();
      await inFrame(frame, owned);
      await frame.getByRole("link", { name: "Older sessions" }).click();
      await inFrame(frame, owned + "&offset=40");
      const timeOrigin = await frame.evaluate(() => performance.timeOrigin);
      await frame.getByRole("link", { name: "Refresh" }).click();
      await frame.waitForFunction(
        (previousTimeOrigin) => performance.timeOrigin !== previousTimeOrigin,
        timeOrigin,
      );
      await inFrame(frame, owned + "&offset=40");
      expect(await activeLink(frame)).toBeUndefined();
      await frame.getByRole("link", { name: "Back to @outbound" }).click();
      await inFrame(frame, person);
      await expect.poll(() => activeLink(frame)).toBe(owned);
      expect(await frame.evaluate(() => scrollY)).toBe(personY);
      await frame.getByRole("main").getByRole("link", { name: "People", exact: true }).click();
      await inFrame(frame, directory);
      await expect.poll(() => activeLink(frame)).toBe(person);
      expect(await filter.isChecked()).toBe(true);
      expect(await frame.getByRole("link", { name: /Taylor Harbor — Quiet/ }).isVisible()).toBe(
        false,
      );
      expect(await frame.evaluate(() => scrollY)).toBe(y);
    });
  });

  it("does not steal independent focus or send a directly opened person back to someone else's row", async () => {
    await suite.withPage({ viewport: { width: 390, height: 844 } }, async ({ page }) => {
      await page.addInitScript((path) => {
        if (location.pathname === path && location.hash.includes("report-return")) {
          window.addEventListener("pageshow", () => {
            document.querySelector<HTMLInputElement>("[data-hide-inactive-toggle]")?.focus();
          });
        }
      }, directory);
      const frame = await openDirectory(page);
      await frame.getByRole("checkbox", { name: "Hide people with zero activity" }).click();
      await frame.getByRole("link", { name: /Taylor Harbor — Outbound/ }).click();
      await inFrame(frame, person);
      const breadcrumb = frame.getByRole("main").getByRole("link", { name: "People", exact: true });
      await breadcrumb.click();
      await inFrame(frame, directory);
      await expect.poll(() => frame.evaluate(() => document.activeElement?.tagName)).toBe("INPUT");
      await frame.goto(new URL(directory + "inbound/", frame.url()).href);
      await inFrame(frame, directory + "inbound/");
      await breadcrumb.click();
      await inFrame(frame, directory);
      expect(await activeLink(frame)).toBeUndefined();
      expect(
        await frame.getByRole("checkbox", { name: "Hide people with zero activity" }).isChecked(),
      ).toBe(false);
      expect(await frame.evaluate(() => scrollY)).toBe(0);
    });
  });
});
