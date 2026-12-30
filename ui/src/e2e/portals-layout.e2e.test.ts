import type { PortalSummary } from "@openclaw/gateway-protocol";
import { expect, it } from "vitest";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
import {
  controlUiBundledSettingsStorageKey,
  controlUiSessionUrl,
  defaultControlUiFeatureMethods,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { navigationDrawerToggle } from "../test-helpers/control-ui-navigation.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";

function endingFitsOnOneLine(label: Element) {
  const text = label.querySelector("bdi")?.firstChild;
  if (!(text instanceof Text) || text.data !== label.getAttribute("title")) {
    return false;
  }
  const range = document.createRange();
  range.selectNodeContents(text);
  if (new Set(Array.from(range.getClientRects(), (rect) => rect.top)).size !== 1) {
    return false;
  }
  range.setStart(text, text.data.lastIndexOf(" ") + 1);
  const ending = range.getBoundingClientRect();
  const bounds = label.getBoundingClientRect();
  return ending.width > 0 && ending.left >= bounds.left - 1 && ending.right <= bounds.right + 1;
}

const suite = createControlUiE2eSuite({ name: "Control UI Portals layout" });
suite.define(() => {
  it("restores the narrow portal inventory on Back and Forward", async () => {
    await suite.withPage(
      {
        ...createControlUiE2eContextOptions(),
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
      },
      async ({ page }) => {
        const origin = new URL(suite.server.baseUrl).origin;
        const portals = Array.from({ length: 16 }, (_, index): PortalSummary => {
          const port = 4200 + index;
          const publicUrl = `${origin}/portals-history-fixture/${port}.html`;
          return {
            id: `p${port}`,
            title: `Release workspace ${index + 1}`,
            port,
            listenPort: port,
            url: publicUrl + "?openclaw_portal=synthetic",
            publicUrl,
            tokenQuery: "openclaw_portal=synthetic",
            createdAtMs: 1000 - index,
          };
        });
        await page.route("**/portals-history-fixture/**", (route) =>
          route.fulfill({
            contentType: "text/html",
            body: "<!doctype html><title>Portal preview</title>",
          }),
        );
        await installMockGateway(page, {
          featureMethods: [...defaultControlUiFeatureMethods, "portal.list"],
          methodResponses: { "portal.list": { portals } },
        });
        await page.goto(`${suite.server.baseUrl}usage`);
        const usage = page.locator("openclaw-usage-page");
        await usage.waitFor();
        const drawer = navigationDrawerToggle(page);
        await drawer.click();
        await page.getByRole("button", { name: "Pages", exact: true }).click();
        await page
          .getByRole("link", { name: "Portals", exact: true })
          .filter({ visible: true })
          .last()
          .click();

        const rail = page.locator(".portals-rail");
        const expand = page.getByRole("button", { name: "Expand Release workspace 1" });
        await rail.getByRole("button", { name: /Release workspace 1\b/ }).click();
        const position = () =>
          rail.evaluate((element) => {
            const railTop = element.getBoundingClientRect().top;
            const row = Array.from(element.children).find(
              (child) => child.getBoundingClientRect().bottom > railTop,
            );
            return {
              top: element.scrollTop,
              row: row?.querySelector("bdi")?.textContent,
              y: Math.round((row?.getBoundingClientRect().top ?? railTop) - railTop),
            };
          });
        await rail.hover({ position: { x: 100, y: 80 } });
        await page.mouse.wheel(0, 360);
        await expect.poll(async () => (await position()).top).toBe(360);
        const original = await position();
        expect(original.row).not.toBe("Release workspace 1");

        await expand.click();
        await page.locator(".portals-layout--expanded").waitFor();
        expect(await rail.count()).toBe(0);
        await page.goBack();
        await expect.poll(position).toEqual(original);

        await page.goBack();
        await usage.waitFor();
        await page.goForward();
        await expect.poll(position).toEqual(original);

        await rail.hover({ position: { x: 100, y: 80 } });
        await page.mouse.wheel(0, 180);
        await expect.poll(async () => (await position()).top).toBe(540);
        const later = await position();
        if ((await drawer.getAttribute("aria-expanded")) !== "true") {
          await drawer.click();
        }
        await page.locator('.sidebar-rail a[href="/usage"]:visible').first().click();
        await usage.waitFor();
        await page.goBack();
        await expect.poll(position).toEqual(later);

        await page.setViewportSize({ width: 820, height: 900 });
        await rail.getByRole("button", { name: /Release workspace 16/ }).tap();
        const selected = page.getByRole("button", { name: "Expand Release workspace 16" });
        await selected.waitFor();
        expect(
          await selected.evaluate((button) => button.getBoundingClientRect().top),
        ).toBeGreaterThanOrEqual(0);
      },
    );
  });

  it.each([
    [1280, 900, false],
    [390, 844, true],
  ] as const)("fits a long closed portal notice at %d×%d", async (width, height, touch) => {
    await suite.withPage(
      {
        ...createControlUiE2eContextOptions(),
        viewport: { width, height },
        hasTouch: touch,
        isMobile: touch,
      },
      async ({ page }) => {
        const title = "W".repeat(120);
        const gateway = await installMockGateway(page, {
          operatorScopes: ["operator.read", "operator.write"],
          featureMethods: [...defaultControlUiFeatureMethods, "portal.list", "portal.open"],
          methodResponses: {
            "portal.list": {
              portals: [],
              closedPermanent: [{ name: "archived-app", title, port: 3003 }],
            },
          },
        });
        await page.goto(`${suite.server.baseUrl}portals`);
        const row = page
          .getByRole("link", { name: title })
          .or(page.getByRole("button", { name: title }));
        if (touch) {
          await row.tap();
        } else {
          await row.focus();
          await page.keyboard.press("Enter");
        }
        const preview = page.getByRole("region", { name: title });
        await preview.getByText(title + " is closed", { exact: true }).waitFor();
        const notice = preview.getByRole("status");
        for (const selector of [".portals-preview__notice-title", "p"]) {
          const fits = await notice.locator(selector).evaluate((text) => {
            const bounds = text.closest(".portals-preview")!.getBoundingClientRect();
            const range = document.createRange();
            range.selectNodeContents(text);
            const lines = Array.from(range.getClientRects());
            return (
              lines.length > 0 &&
              lines.every((line) => line.left >= bounds.left - 1 && line.right <= bounds.right + 1)
            );
          });
          expect(fits, selector + " clipped by the preview").toBe(true);
        }
        const reopen = notice.getByRole("button", { name: "Reopen" });
        await gateway.deferNext("portal.open");
        if (touch) {
          await reopen.tap();
        } else {
          await page.keyboard.press("Tab");
          if (await page.locator('[aria-label="Resize sidebar"]:focus').count()) {
            await page.keyboard.press("Tab");
          }
          expect(await reopen.evaluate((button) => button.matches(":focus"))).toBe(true);
          await page.keyboard.press("Enter");
        }
        await gateway.waitForRequest("portal.open", { match: { port: 3003 } });
      },
    );
  });

  it("keeps close failures with their selected portal", async () => {
    await suite.withPage(
      { ...createControlUiE2eContextOptions(), viewport: { width: 1280, height: 900 } },
      async ({ page }) => {
        const origin = new URL(suite.server.baseUrl).origin;
        const portalFixture = (id: string, title: string, port: number): PortalSummary => {
          const publicUrl = `${origin}/portals-close-fixture-${id}.html`;
          return {
            id,
            title,
            port,
            listenPort: port,
            tokenQuery: "openclaw_portal=synthetic",
            url: `${publicUrl}?openclaw_portal=synthetic`,
            publicUrl,
            createdAtMs: 1000,
          };
        };
        const first = portalFixture("app-0", "First app", 3000);
        const second = portalFixture("app-1", "Second app", 3001);
        const third = portalFixture("app-2", "Third app", 3002);
        const portals = [first, second, third];
        for (const portal of portals) {
          await page.route(`${portal.publicUrl}*`, (route) =>
            route.fulfill({
              contentType: "text/html",
              body: `<!doctype html><title>${portal.title}</title><h1>${portal.title}</h1>`,
            }),
          );
        }
        const gateway = await installMockGateway(page, {
          featureMethods: [...defaultControlUiFeatureMethods, "portal.close", "portal.list"],
          methodResponses: { "portal.list": { portals }, "portal.close": { closed: true } },
        });
        await page.goto(`${suite.server.baseUrl}portals`);
        await page.locator(".portals-preview__frame").waitFor();
        await gateway.deferNext("portal.close");
        await page.getByRole("button", { name: "Close First app", exact: true }).click();
        await page.getByRole("button", { name: "Close portal", exact: true }).click();
        await gateway.waitForRequest("portal.close", { match: { id: first.id } });
        await gateway.rejectDeferred("portal.close", {
          message: "Synthetic first-app close failure",
        });
        await page
          .getByText("Couldn’t close the portal. Try again. Synthetic first-app close failure", {
            exact: true,
          })
          .waitFor();
        const sidebar = page.getByRole("navigation", { name: "Portals", exact: true });
        await sidebar.getByRole("link", { name: /Second app/ }).click();
        await page
          .frameLocator(".portals-preview__frame")
          .getByRole("heading", { name: "Second app" })
          .waitFor();
        expect(await page.locator(".portals-preview__error").count()).toBe(0);
        await sidebar.getByRole("link", { name: /First app/ }).click();
        await page
          .getByText("Couldn’t close the portal. Try again. Synthetic first-app close failure", {
            exact: true,
          })
          .waitFor();
        await gateway.deferNext("portal.close");
        await page.getByRole("button", { name: "Close First app", exact: true }).click();
        await page.getByRole("button", { name: "Close portal", exact: true }).click();
        await gateway.waitForRequest("portal.close", { after: 1, match: { id: first.id } });
        await sidebar.getByRole("link", { name: /Third app/ }).click();
        await gateway.setMethodResponse("portal.list", { portals: [second, third] });
        await gateway.resolveDeferred("portal.close", { closed: true });
        expect((await gateway.getRequests("portal.close")).map(({ params }) => params)).toEqual([
          { id: first.id },
          { id: first.id },
        ]);
        await expect.poll(() => page.locator(".portals-preview__error").count()).toBe(0);
        await sidebar.getByRole("link", { name: /First app/ }).waitFor({ state: "detached" });
        for (const selected of [third, second]) {
          await sidebar
            .getByRole("link", { name: new RegExp(selected.title) })
            .and(sidebar.locator('[aria-current="page"]'))
            .waitFor();
          await page
            .frameLocator(".portals-preview__frame")
            .getByRole("heading", { name: selected.title })
            .waitFor();
          await expect.poll(() => new URL(page.url()).searchParams.get("portal")).toBe(selected.id);
          if (selected === third) {
            await gateway.setMethodResponse("portal.list", { portals: [second] });
            await page.getByRole("button", { name: "Close Third app", exact: true }).click();
            await page.getByRole("button", { name: "Close portal", exact: true }).click();
          }
        }
      },
    );
  });
  it("does not restore a missing portal when returning to Portals", async () => {
    await suite.withPage(
      { ...createControlUiE2eContextOptions(), viewport: { width: 1280, height: 900 } },
      async ({ page }) => {
        const publicUrl = new URL("/remaining-portal.html", suite.server.baseUrl).href;
        const portal: PortalSummary = {
          id: "p3000",
          title: "Remaining portal",
          port: 3000,
          listenPort: 3000,
          tokenQuery: "openclaw_portal=e2e",
          url: publicUrl + "?openclaw_portal=e2e",
          publicUrl,
          createdAtMs: 1000,
        };
        await page.route(publicUrl + "*", (route) =>
          route.fulfill({ contentType: "text/html", body: "<h1>Remaining portal</h1>" }),
        );
        await installMockGateway(page, {
          featureMethods: [...defaultControlUiFeatureMethods, "portal.list"],
          methodResponses: { "portal.list": { portals: [portal] } },
        });
        await page.goto(suite.server.baseUrl + "portals?portal=missing");
        await page.getByText("This portal is no longer available.", { exact: false }).waitFor();
        expect(new URL(page.url()).searchParams.get("portal")).toBe("missing");
        const pages = page.locator("openclaw-app-sidebar").getByRole("button", {
          name: "Pages",
          exact: true,
        });
        const menu = page.locator(".sidebar-pages-menu");
        await pages.click();
        await menu.getByRole("link", { name: "Usage", exact: true }).click();
        await page.waitForURL("**/usage**");
        await pages.click();
        await menu.getByRole("link", { name: "Portals", exact: true }).click();
        await page
          .frameLocator(".portals-preview__frame")
          .getByRole("heading", { name: "Remaining portal" })
          .waitFor({ timeout: 5000 });
        expect(new URL(page.url()).searchParams.get("portal")).not.toBe("missing");
      },
    );
  });

  it("centers the device-ready status inside the embedded portal sheet", async () => {
    await suite.withPage(
      {
        ...createControlUiE2eContextOptions(),
        viewport: { width: 820, height: 1180 },
        hasTouch: true,
      },
      async ({ page }) => {
        const sessionKey = "agent:main:portal-layout";
        const environmentId = "review-device";
        const gateway = await installMockGateway(page, {
          sessionKey,
          featureMethods: [...defaultControlUiFeatureMethods, "environments.status"],
          methodResponses: {
            "environments.status": { id: environmentId, type: "worker", status: "available" },
          },
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
        await page.locator(".agent-chat__composer-combobox textarea").waitFor();
        await gateway.emitGatewayEvent("ui.command", {
          command: { kind: "panel", panel: "portal", open: true, environmentId },
          sessionKey,
        });
        const pane = page.locator("openclaw-portals-page[embedded]");
        const title = pane.getByText("Device ready. Waiting for your app…", { exact: true });
        await title.waitFor();
        const offset = await title.evaluate((message) => {
          const host = message.closest("openclaw-portals-page[embedded]");
          if (!host) {
            throw new Error("Missing portal status bounds");
          }
          const hostBounds = host.getBoundingClientRect();
          const messageBounds = message.getBoundingClientRect();
          if (
            !hostBounds.width ||
            !hostBounds.height ||
            !messageBounds.width ||
            !messageBounds.height
          ) {
            throw new Error("Missing portal status bounds");
          }
          return {
            x: Math.abs(
              messageBounds.x + messageBounds.width / 2 - hostBounds.x - hostBounds.width / 2,
            ),
            y: Math.abs(
              messageBounds.y + messageBounds.height / 2 - hostBounds.y - hostBounds.height / 2,
            ),
          };
        });
        expect(offset.x).toBeLessThanOrEqual(1);
        expect(offset.y).toBeLessThanOrEqual(1);
      },
    );
  });

  it.each([
    ["tall", 1440, 1000],
    ["short", 1280, 520],
    ["narrow", 390, 844],
  ] as const)("preserves Portal geometry in a %s window", async (kind, width, height) => {
    await suite.withPage(
      { ...createControlUiE2eContextOptions(), viewport: { width, height } },
      async ({ page }) => {
        const fixturePath = "/portals-layout-fixture.html",
          origin = new URL(suite.server.baseUrl).origin;
        const portal = {
          id: "p3000",
          title: "Documentation preview for the autumn release handoff · Amber",
          port: 3000,
          listenPort: 43_123,
          tokenQuery: "openclaw_portal=e2e",
          url: `${origin}${fixturePath}?openclaw_portal=e2e`,
          publicUrl: `${origin}${fixturePath}`,
          description: "Layout fixture app.",
          createdAtMs: 1_000,
        } satisfies PortalSummary;
        const second = {
          ...portal,
          id: "p3001",
          title: portal.title.replace("Amber", "Cobalt"),
          publicUrl: portal.publicUrl + "/cobalt",
          url: portal.publicUrl + "/cobalt?" + portal.tokenQuery,
        };
        await page.route(`**${fixturePath}**`, (route) =>
          route.fulfill({
            status: 200,
            contentType: "text/html",
            body:
              '<!doctype html><title>Portal fixture</title><body style="margin:0">' +
              (new URL(route.request().url()).pathname.endsWith("/cobalt") ? "Cobalt" : "Amber") +
              "</body>",
          }),
        );
        const sessionKey = "agent:main:session-a";
        const gateway = await installMockGateway(page, {
          sessionKey,
          featureMethods: [...defaultControlUiFeatureMethods, "portal.close", "portal.list"],
          methodResponses: { "portal.list": { portals: [portal, second] } },
        });
        await page.goto(`${suite.server.baseUrl}portals`);
        if (kind !== "narrow") {
          await page
            .getByRole("navigation", { name: "Portals", exact: true })
            .getByRole("link", { name: /Amber/ })
            .waitFor();
          expect(await page.locator(".portals-rail").count()).toBe(0);
          await page.getByRole("button", { name: "Collapse sidebar", exact: true }).click();
        }
        await page.locator(".portals-rail").waitFor();
        if (kind === "narrow") {
          await page.getByRole("button", { name: "Expand sidebar", exact: true }).click();
          const drawer = page.getByRole("dialog", { name: "Navigation", exact: true });
          await drawer.waitFor();
          expect(await drawer.getByRole("navigation", { name: "Portals" }).count()).toBe(0);
          await drawer.locator(".sidebar-session-content").waitFor();
          await page.keyboard.press("Escape");
          await drawer.waitFor({ state: "hidden" });
          await page.locator(".portals-rail").waitFor();
        }
        if (kind === "tall") {
          await evaluateControlUiContext(page, ({ navigation }) =>
            navigation.update({ sidebarEntries: ["route:portals"] }),
          );
          const rail = page.locator(".sidebar-rail");
          await page.clock.install();
          await rail.locator('[data-sidebar-entry="route:portals"]').hover();
          await page.clock.runFor(350);
          expect(await page.locator("openclaw-app-sidebar[data-peek]").count()).toBe(0);
          expect(await page.locator(".portals-rail").isVisible()).toBe(true);
        }
        await page.locator(".portals-preview__frame").waitFor();
        const choices = page
          .getByRole("complementary", { name: "Active portals" })
          .getByRole("button");
        expect(await choices.count()).toBe(2);
        for (const name of await choices.locator(".portals-rail__title").all()) {
          expect(await name.evaluate(endingFitsOnOneLine)).toBe(true);
        }
        await choices.nth(1).focus();
        await page.keyboard.press("Enter");
        await expect.poll(() => choices.nth(1).getAttribute("aria-current")).toBe("true");
        await page
          .getByTitle(second.title + " portal preview")
          .contentFrame()
          .getByText("Cobalt", { exact: true })
          .waitFor();
        if (kind === "narrow") {
          await page.setViewportSize({ width: 1280, height: 900 });
          await page
            .locator('.sidebar-portals a[aria-current="page"]')
            .filter({ hasText: "Cobalt" })
            .waitFor();
          await page.locator(".portals-rail").waitFor({ state: "detached" });
          await page.setViewportSize({ width, height });
          await choices.nth(1).waitFor();
          expect(await choices.nth(1).getAttribute("aria-current")).toBe("true");
        }
        const geometry = await page.locator(".portals-layout").evaluate((layout) => {
          const content = layout.closest("main.content");
          const preview = layout.querySelector(".portals-preview");
          const frame = layout.querySelector(".portals-preview__frame");
          const rail = layout.querySelector(".portals-rail");
          if (!content || !preview || !frame || !rail) {
            throw new DOMException("Incomplete Portal layout", "DataError");
          }
          const box = (element: Element) => {
            const { top, bottom, left, right, height: boxHeight } = element.getBoundingClientRect();
            return { top, bottom, left, right, height: boxHeight };
          };
          const bounds = content.getBoundingClientRect(),
            style = getComputedStyle(content);
          return {
            contentInnerBottom: bounds.bottom - Number.parseFloat(style.paddingBottom),
            contentInnerLeft: bounds.left + Number.parseFloat(style.paddingLeft),
            contentInnerRight: bounds.right - Number.parseFloat(style.paddingRight),
            contentScrollHeight: content.scrollHeight,
            contentClientHeight: content.clientHeight,
            gridTemplateColumns: getComputedStyle(layout).gridTemplateColumns,
            layout: box(layout),
            preview: box(preview),
            frame: box(frame),
            rail: box(rail),
          };
        });
        const { layout, preview, frame, rail } = geometry;
        if (kind === "tall") {
          expect(layout.height).toBeGreaterThan(720);
          expect(Math.abs(layout.bottom - geometry.contentInnerBottom)).toBeLessThanOrEqual(1);
          expect(geometry.contentScrollHeight).toBeLessThanOrEqual(
            geometry.contentClientHeight + 1,
          );
          expect(frame.height).toBeGreaterThan(720);
          expect(Math.abs(frame.bottom - preview.bottom)).toBeLessThanOrEqual(2);
        } else if (kind === "short") {
          expect(frame.height).toBeGreaterThanOrEqual(480);
          expect(frame.bottom).toBeLessThanOrEqual(preview.bottom + 2);
          expect(preview.bottom).toBeLessThanOrEqual(layout.bottom + 1);
          expect(geometry.contentScrollHeight).toBeGreaterThan(geometry.contentClientHeight);
        } else {
          expect(geometry.gridTemplateColumns.split(" ")).toHaveLength(1);
          expect(rail.bottom).toBeLessThanOrEqual(preview.top);
          expect(preview.height).toBeGreaterThanOrEqual(560);
          for (const panel of [rail, preview]) {
            expect(Math.abs(panel.left - geometry.contentInnerLeft)).toBeLessThanOrEqual(1);
            expect(Math.abs(panel.right - geometry.contentInnerRight)).toBeLessThanOrEqual(1);
          }
          await page.addInitScript(
            (key) => localStorage.setItem(key, JSON.stringify({ textScale: 140 })),
            controlUiBundledSettingsStorageKey(suite.server.baseUrl),
          );
          await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
          await page.locator(".agent-chat__composer-combobox textarea").waitFor();
          await gateway.emitGatewayEvent("ui.command", {
            command: { kind: "panel", panel: "portal", open: true, portalId: second.id },
            sessionKey,
          });
          await page
            .frameLocator("openclaw-portals-page[embedded] iframe")
            .getByText("Cobalt", { exact: true })
            .waitFor();
          const headerName = page.locator(
            ".portals-page--embedded[data-mobile] .portals-embedded__name",
          );
          expect(await headerName.textContent()).toBe(second.title);
          expect(await headerName.evaluate(endingFitsOnOneLine)).toBe(true);
          expect(await headerName.evaluate((label) => getComputedStyle(label).fontSize)).toBe(
            "19.6px",
          );

          const short = { ...second, id: "p3002", title: "Cobalt notes" };
          await gateway.setMethodResponse("portal.list", { portals: [portal, second, short] });
          await gateway.emitGatewayEvent("ui.command", {
            command: { kind: "panel", panel: "portal", open: true, portalId: short.id },
            sessionKey,
          });
          await headerName.getByText(short.title, { exact: true }).waitFor();
          const textOffset = await headerName.evaluate((label) => {
            const title = label.querySelector("bdi");
            const originElement = label.nextElementSibling?.firstElementChild;
            if (!title || !originElement) {
              throw new Error("Missing Portal header identity");
            }
            const range = document.createRange();
            range.selectNodeContents(title);
            const titleLeft = range.getBoundingClientRect().left;
            range.selectNodeContents(originElement);
            return Math.abs(titleLeft - range.getBoundingClientRect().left);
          });
          expect(textOffset).toBeLessThanOrEqual(1);
        }
      },
    );
  });
});
