import type { Page } from "playwright";
import { expect, it } from "vitest";
import { controlUiSessionUrl, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import {
  polledAttribute,
  polledCount,
  polledFocus,
  polledVisible,
  twoFrames,
} from "./chat-presentation.test-support.ts";
import { sourcePreviewFixture, sourcePreviewHistory } from "./chat-source-previews.test-support.ts";
import * as chunks from "./control-ui-built-module.test-support.ts";
import {
  createControlUiE2eSuite,
  holdModuleResponse,
} from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Chat source previews",
  startServerBeforeBrowser: true,
});

const modes = [
  { name: "desktop", width: 1200, height: 900, colorScheme: "dark" as const, favicons: true },
  { name: "mobile", width: 390, height: 844, colorScheme: "light" as const, favicons: false },
];

const asset = chunks.controlUiE2eBuiltModuleRequest;
const matcherModule = () => asset("ui/src/lib/chat/source-previews.ts");
const cardModule = () => asset("ui/src/pages/chat/components/chat-source-previews.tsx");
const chatUrl = () => controlUiSessionUrl(suite.server.baseUrl, sourcePreviewFixture.sessionKey);

const sourceSpace = (page: Page) =>
  page.locator('.chat-bubble[data-entry-id="source-preview-6"]').evaluate(async (answer) => {
    await document.fonts.ready;
    const footer = answer.closest(".chat-group")?.querySelector(".chat-group-footer");
    return footer && footer.getBoundingClientRect().top - answer.getBoundingClientRect().bottom;
  });

async function verifySources(page: Page, mode: (typeof modes)[number]) {
  const { name, width, favicons } = mode;
  const context = page.context();
  const fixture = sourcePreviewFixture;
  const requests: string[] = [];
  await context.route(
    /https:\/\/(cycling\.example\.com|weather\.example\.org)\//u,
    async (route) => {
      requests.push(route.request().url());
      await route.fulfill({ contentType: "text/html", body: "<h1>Recorded source</h1>" });
    },
  );
  const faviconRequests: string[] = [];
  await page.route("**/__openclaw__/link-favicon/**", async (route) => {
    faviconRequests.push(route.request().url());
    expect(route.request().headers()["authorization"]).toBe("Bearer e2e-device-token");
    await route.fulfill(
      route.request().url().endsWith("/cycling.example.com")
        ? {
            contentType: "image/svg+xml",
            body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#3879db"/><path d="M9 10h10a6 6 0 0 1 0 12H9z" fill="none" stroke="#fff" stroke-width="3"/></svg>',
          }
        : { contentType: "image/png", body: "unavailable image" },
    );
  });
  const sessionUrl = controlUiSessionUrl(
    suite.server.baseUrl,
    "agent:main:dashboard:trip-planning",
  );
  await installMockGateway(page, {
    automaticallyFetchFavicons: favicons,
    historyMessages: sourcePreviewHistory(sessionUrl),
  });
  const matcher = await holdModuleResponse(page, matcherModule());
  const viewer = await holdModuleResponse(page, cardModule());
  await page.goto(chatUrl(), { waitUntil: "commit" });
  await matcher.request;
  const reserved = await sourceSpace(page);
  expect(reserved).toBeGreaterThan(0);
  matcher.release();
  await viewer.request;
  expect(await sourceSpace(page)).toBe(reserved);
  viewer.release();
  const cards = page.locator(".chat-source-card");
  await polledCount(cards).toBe(2);
  expect(await sourceSpace(page)).toBe(reserved);
  const checklist = cards.filter({ hasText: fixture.checklistTitle });
  const forecast = cards.filter({ hasText: fixture.forecastTitle });
  expect(
    await checklist.evaluate((element) =>
      document
        .getElementById(element.getAttribute("aria-controls") ?? "")
        ?.matches(".chat-source-popover[popover]"),
    ),
  ).toBe(true);
  expect(await checklist.textContent()).toContain("cycling.example.com");
  expect(await forecast.textContent()).toContain("weather.example.org");
  await page.locator(`a.markdown-session-link[data-session-href="${sessionUrl}"]`).waitFor();
  await page
    .locator('a.markdown-github-link[href="https://github.com/example/route-planner/issues/42"]')
    .waitFor();
  const checklistIcon = checklist.locator("img");
  if (favicons) {
    await expect
      .poll(() => checklistIcon.evaluate((icon: HTMLImageElement) => icon.naturalWidth))
      .toBeGreaterThan(0);
    await polledCount(forecast.locator("img")).toBe(0);
    expect(await forecast.locator(".chat-source-card__domain svg").count()).toBe(1);
    expect(faviconRequests.some((url) => url.endsWith("/cycling.example.com"))).toBe(true);
    expect(faviconRequests.some((url) => url.endsWith("/weather.example.org"))).toBe(true);
  } else {
    expect(await cards.locator("img").count()).toBe(0);
    expect(await cards.locator(".chat-source-card__domain svg").count()).toBe(2);
    expect(faviconRequests).toEqual([]);
  }
  expect(await page.locator(".chat-source-strip").textContent()).not.toContain("City bike rentals");
  if (name === "desktop") {
    const positions = await cards.evaluateAll((elements) =>
      elements.map((element) => element.getBoundingClientRect().top),
    );
    expect(positions[0]).toBe(positions[1]);
  }
  await checklist.click();
  await polledAttribute(checklist, "aria-expanded").toBe("true");
  const popover = page.locator(
    `[popover].chat-source-popover[data-source-url="${fixture.checklistUrl}"]`,
  );
  await polledVisible(popover.locator(".chat-source-popover__excerpt")).toBe(true);
  expect(await popover.textContent()).toContain("Page excerpt");
  expect(await popover.textContent()).toContain("spare tube, tire levers, a pump");
  const openSource = popover.getByRole("link", { name: "Open source" });
  expect(await openSource.getAttribute("href")).toBe(fixture.checklistUrl);
  expect(await openSource.getAttribute("rel")).toContain("noopener");
  expect(requests).toEqual([]);
  const bounds = await popover.locator("section").boundingBox();
  expect(bounds).not.toBeNull();
  expect(bounds!.x).toBeGreaterThanOrEqual(0);
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
  const opened = context.waitForEvent("page");
  await openSource.click();
  const sourcePage = await opened;
  await sourcePage.waitForURL(fixture.checklistUrl);
  await sourcePage.close();
  await page.bringToFront();
  expect(requests).toEqual([fixture.checklistUrl]);
  await page.keyboard.press("Escape");
  await polledAttribute(checklist, "aria-expanded").toBe("false");
  await polledFocus(checklist).toBe(true);

  await forecast.focus();
  await page.keyboard.press("Enter");
  await polledAttribute(forecast, "aria-expanded").toBe("true");
  const forecastPopover = page.locator(
    `[popover].chat-source-popover[data-source-url="${fixture.forecastUrl}"]`,
  );
  await forecastPopover.getByText("Search snippet", { exact: true }).waitFor();
  expect(await forecastPopover.textContent()).toContain("rain arriving on Sunday afternoon");
  await forecastPopover.getByRole("button", { name: "Close", exact: true }).click();
  await polledAttribute(forecast, "aria-expanded").toBe("false");
  await polledFocus(forecast).toBe(true);
  expect(requests).toEqual([fixture.checklistUrl]);
  await page.reload();
  await polledCount(cards).toBe(2);
  expect(await cards.first().getAttribute("aria-expanded")).toBe("false");
}

suite.define(() => {
  it.each([false, true])("recovers sources without reload (online: %s)", async (online) => {
    await suite.withPage({ serviceWorkers: "block" }, async ({ page }) => {
      const matcher = matcherModule();
      const failure = await chunks.failControlUiModuleForDocuments(page, matcher);
      await installMockGateway(page, { historyMessages: sourcePreviewHistory(chatUrl()) });
      const probe = page.waitForResponse(
        (response) => response.request().headers()["x-openclaw-reachability-probe"] === "1",
      );
      await page.goto(chatUrl());
      await (await probe).finished();
      await twoFrames(page);
      await page.getByText("Pack a repair kit", { exact: false }).first().waitFor();
      expect(failure.documentCount()).toBe(1);
      const stale = page.locator(".lazy-view-error, .chat-source-reservation, .chat-source-card");
      expect(await stale.count()).toBe(0);
      await page.unroute(matcher);
      await page.evaluate((send) => send && window.dispatchEvent(new Event("online")), online);
      await polledCount(page.locator(".chat-source-card")).toBe(2);
    });
  });

  it.each(modes)("previews recorded sources and opens the original page ($name)", (mode) =>
    suite.withPage(
      { viewport: { width: mode.width, height: mode.height }, colorScheme: mode.colorScheme },
      ({ page }) => verifySources(page, mode),
    ),
  );
});
