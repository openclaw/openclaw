import { expect, it } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.ts";
import { navigationDrawerToggle } from "../test-helpers/control-ui-navigation.ts";
import {
  chatSessionListResponse,
  controlUiSessionUrl,
  createChatFlowE2eSuite,
  installMockGateway,
} from "./chat-flow.test-support.ts";
import { controlUiE2eBuiltModuleRequest } from "./control-ui-built-module.test-support.ts";

const suite = createChatFlowE2eSuite();

suite.define(() => {
  it.each([390, 1440])("keeps a pressed sidebar link clickable at %i pixels", async (width) => {
    const selectedSessionKey = "agent:main:selected-pointer";
    const sessionKey = "agent:main:pointer-destination";
    await suite.withPage(
      {
        hasTouch: false,
        locale: "en-US",
        serviceWorkers: "block",
        viewport: { width, height: 844 },
      },
      async ({ page }) => {
        await installMockGateway(page, {
          featureMethods: ["chat.metadata", "chat.startup", "progressCard.get"],
          methodResponses: {
            "progressCard.get": { card: null },
            "sessions.list": chatSessionListResponse([
              { key: selectedSessionKey, kind: "direct", label: "Selected session", updatedAt: 2 },
              { key: sessionKey, kind: "direct", label: "Destination session", updatedAt: 1 },
            ]),
          },
          sessionKey: selectedSessionKey,
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, selectedSessionKey));
        if (width === 390) {
          await navigationDrawerToggle(page).press("Enter");
        }
        const link = page.locator(
          `.sidebar-recent-session[data-session-key="${sessionKey}"] .sidebar-recent-session__link`,
        );
        const card = page.locator(".session-progress-hovercard");
        await link.waitFor({ state: "visible" });
        await link.focus();
        await card.waitFor({ state: "visible" });
        await page.mouse.move(width - 5, 10);
        await link.evaluate((element) => element.blur());
        await card.waitFor({ state: "detached" });
        await expect
          .poll(() => link.evaluate((element) => element.getBoundingClientRect().left))
          .toBeGreaterThanOrEqual(0);
        const bounds = await link.boundingBox();
        expect(bounds).not.toBeNull();
        if (!bounds) {
          throw new Error("Expected sidebar link bounds");
        }
        const point = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
        await page.mouse.move(point.x, point.y);
        await card.waitFor({ state: "visible" });
        await page.mouse.down();
        try {
          await card.waitFor({ state: "detached" });
          expect(
            await link.evaluate((element, coordinates) => {
              const hit = document.elementFromPoint(coordinates.x, coordinates.y);
              return hit !== null && element.contains(hit);
            }, point),
          ).toBe(true);
        } finally {
          await page.mouse.up();
        }
        await expect
          .poll(() => new URL(page.url()).pathname)
          .toBe("/chat/main/pointer-destination");
        if (width === 390) {
          await expect
            .poll(() => page.locator(".shell-nav").getAttribute("aria-hidden"))
            .toBe("true");
        }
      },
    );
  });

  it("opens for keyboard focus returning to a row pressed while the preview loads", async () => {
    const sessionKey = "agent:main:selected-pointer";
    await suite.withPage({ hasTouch: false, serviceWorkers: "block" }, async ({ page }) => {
      await installMockGateway(page, {
        methodResponses: {
          "sessions.list": chatSessionListResponse([
            { key: sessionKey, kind: "direct", label: "Selected session", updatedAt: 1 },
          ]),
        },
        sessionKey,
      });
      const requested = createDeferred<void>();
      const held = createDeferred<void>();
      await page.route(
        controlUiE2eBuiltModuleRequest("ui/src/components/session-progress-hovercard.runtime.tsx"),
        async (route) => {
          requested.resolve();
          await held.promise;
          await route.fallback();
        },
      );
      try {
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
        const link = page.locator(
          `.sidebar-recent-session[data-session-key="${sessionKey}"] .sidebar-recent-session__link`,
        );
        await link.hover();
        await requested.promise;
        await link.click();
        await page.mouse.move(0, 0);
        await page.keyboard.press("Tab");
        await link.focus();
      } finally {
        held.resolve();
      }
      await page.locator(".session-progress-hovercard").waitFor({ state: "visible" });
    });
  });
});
