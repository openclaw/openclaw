import { expect, type Locator, type Page } from "playwright/test";
import { it } from "vitest";
import { waitForLayoutSettled } from "../pages/chat/chat-layout.browser.test-support.ts";
import {
  waitForControlUiGatewayReady,
  waitForControlUiGatewayReconnecting,
} from "../test-helpers/control-ui-e2e-readiness.ts";
import {
  waitForControlUiFrameLayout,
  waitForControlUiProofSurface,
} from "../test-helpers/control-ui-e2e-screenshot.ts";
import {
  controlUiSessionUrl,
  installMockGateway,
  navigateToControlUiSession,
  waitForControlUiRoute,
} from "../test-helpers/control-ui-e2e.ts";
import { navigationDrawerToggle } from "../test-helpers/control-ui-navigation.ts";
import { createControlUiSessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import {
  createCronRunsResult,
  cronJobsListResponse,
  cronListResponseFixture,
} from "../test-helpers/cron.ts";
import { chatSessionListResponse } from "./chat-flow.test-support.ts";
import { seedChatSettings } from "./chat-layout-fixtures.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { cronSidebarFeatureMethods } from "./cron-fixtures.test-support.ts";
import { closeDrawerWithBrowserBack } from "./drawer-history.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Mobile shell geometry" });
const sessionKey = "agent:main:main";

async function waitForMessageGeometry(surface: Locator, content: readonly Locator[]) {
  const targets = [surface, ...content];
  await Promise.all(targets.map((target) => waitForControlUiProofSurface(target, [target])));
  await waitForControlUiFrameLayout(targets);
  await Promise.all(targets.map((target) => expect(target).toBeInViewport()));
}

function viewportScenario(
  name: string,
  width: number,
  height: number,
  insets?: [top: number, bottom: number, left: number, right: number],
  largeUnit = false,
  mobile = true,
) {
  return { name, width, height, mobile, largeUnit, insets };
}
const scenarios = [
  viewportScenario("standalone-large-unit-contract", 402, 874, [62, 34, 0, 0], true),
  viewportScenario("desktop-zero", 1440, 900, undefined, false, false),
  viewportScenario("phone-zero", 390, 844),
  viewportScenario("landscape-zero", 844, 390),
  viewportScenario("compact-landscape", 560, 390),
  viewportScenario("standalone-zero-contract", 390, 844, [0, 0, 0, 0]),
  viewportScenario("standalone-insets-contract", 390, 844, [48, 30, 0, 0]),
  viewportScenario("standalone-landscape-contract", 844, 390, [0, 20, 48, 48]),
];

async function activateStandaloneStyles(page: Page, largeUnitDifference = 0, shortCanvas = false) {
  await page.evaluate(
    async ({ difference, shortCanvas: short }) => {
      const visit = (rules: CSSRuleList) => {
        for (const rule of rules) {
          if (rule instanceof CSSMediaRule) {
            rule.media.mediaText = rule.conditionText.replaceAll(
              "(display-mode: standalone)",
              "(min-width: 0px)",
            );
          }
          if ((difference || short) && rule instanceof CSSStyleRule) {
            const base = rule.style.getPropertyValue("--shell-viewport-base");
            if (base === "100lvh" || base === "100dvh") {
              rule.style.setProperty(
                "--shell-viewport-base",
                `calc(${base} ${short && base === "100dvh" ? "-" : "+"} ${short ? 62 : difference}px)`,
              );
            }
          }
          if (rule instanceof CSSGroupingRule) {
            visit(rule.cssRules);
          }
        }
      };
      for (const sheet of document.styleSheets) {
        visit(sheet.cssRules);
      }
      window.dispatchEvent(new Event("resize"));
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      });
    },
    { difference: largeUnitDifference, shortCanvas },
  );
}

async function expectReachableAction(
  page: Page,
  label: string,
  visibleBottom: number,
  mobile: boolean,
) {
  const action = page.getByRole("button", { name: label, exact: true });
  const bounds = await action.boundingBox();
  expect(bounds).not.toBeNull();
  expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(visibleBottom);
  const point = { x: bounds!.x + bounds!.width / 2, y: bounds!.y + bounds!.height / 2 };
  if (mobile) {
    const compact = await page
      .locator(".agent-chat__composer-shell:visible")
      .evaluate((element) => element.getBoundingClientRect().width <= 560);
    expect(Math.min(bounds!.width, bounds!.height)).toBeGreaterThanOrEqual(32);
    for (const picker of await page
      .locator(".chat-controls__model-trigger, .chat-controls__effort-trigger")
      .all()) {
      if (compact && (await picker.isVisible())) {
        const box = await picker.boundingBox();
        expect(Math.min(box!.width, box!.height)).toBeGreaterThanOrEqual(44);
      }
    }
  }
  expect(
    await action.evaluate(
      (element, center) => element.contains(document.elementFromPoint(center.x, center.y)),
      point,
    ),
  ).toBe(true);
  return { ...point, width: bounds!.width, height: bounds!.height };
}

async function expectEditableDraft(page: Page, visibleBottom: number, mobile: boolean) {
  await expect(
    page.locator(
      ".chat-details:popover-open, .sidebar-region--mobile-host > .chat-mobile-host:not([hidden]), .chat-footer__context .session-progress-card, .chat-footer__context .chat-prs",
    ),
  ).toHaveCount(0);
  const textarea = page.locator(".agent-chat__composer-combobox textarea");
  const measure = () =>
    textarea.evaluate((editor: HTMLTextAreaElement) => {
      const box = editor.getBoundingClientRect();
      const conversation = editor.closest(".chat-main__conversation")!.getBoundingClientRect();
      const style = getComputedStyle(editor);
      const line = Number.parseFloat(style.lineHeight);
      const paddingTop = Number.parseFloat(style.paddingTop);
      const paddingBottom = Number.parseFloat(style.paddingBottom);
      const selectedLine = editor.value.slice(0, editor.selectionStart).split("\n").length - 1;
      const lineTop = box.top + paddingTop + selectedLine * line - editor.scrollTop;
      return {
        top: box.top,
        bottom: box.bottom,
        conversationTop: conversation.top,
        availableHeight: editor.clientHeight - paddingTop - paddingBottom,
        scrollTop: editor.scrollTop,
        line,
        lineTop,
        lineBottom: lineTop + line,
        reachable:
          document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2) === editor,
      };
    });
  const before = await measure();

  expect(before.top).toBeGreaterThanOrEqual(before.conversationTop);
  expect(before.bottom).toBeLessThanOrEqual(visibleBottom);
  expect(before.availableHeight).toBeGreaterThanOrEqual(before.line);
  expect(before.reachable).toBe(true);
  const box = (await textarea.boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect(textarea).toBeFocused();
  await textarea.fill("First line\nSecond line\nThird line\nLast line");
  await page.keyboard.press(process.platform === "darwin" ? "Meta+ArrowDown" : "Control+End");
  await page.keyboard.type(" typed");
  await expect(textarea).toHaveValue("First line\nSecond line\nThird line\nLast line typed");
  await waitForLayoutSettled(page, ".agent-chat__composer-combobox textarea");
  await textarea.hover();
  await page.mouse.wheel(0, 1000);
  await expect
    .poll(() => textarea.evaluate((editor) => editor.scrollTop + editor.clientHeight))
    .toBe(await textarea.evaluate((editor) => editor.scrollHeight));
  const last = await measure();
  expect(last.scrollTop).toBeGreaterThan(0);
  await expectReachableAction(page, "Send message", visibleBottom, mobile);
  await page.keyboard.press(process.platform === "darwin" ? "Meta+ArrowUp" : "Control+Home");
  await page.keyboard.type("Edited ");
  await waitForLayoutSettled(page, ".agent-chat__composer-combobox textarea");
  await textarea.hover();
  await page.mouse.wheel(0, -1000);
  await expect.poll(() => textarea.evaluate((editor) => editor.scrollTop)).toBe(0);
  const first = await measure();
  for (const reading of [last, first]) {
    expect(reading.lineTop).toBeGreaterThanOrEqual(Math.max(reading.top, reading.conversationTop));
    expect(reading.lineBottom).toBeLessThanOrEqual(Math.min(reading.bottom, visibleBottom));
  }
  await expect(textarea).toHaveValue("Edited First line\nSecond line\nThird line\nLast line typed");
  await textarea.fill("");
}

async function geometry(page: Page) {
  await waitForLayoutSettled(
    page,
    ".shell, .agent-chat__composer-shell, .sidebar-region--mobile-host > .chat-mobile-host:not([hidden])",
  );
  return page.evaluate(() => {
    const rect = (selector: string) => {
      const el = Array.from(document.querySelectorAll(selector)).find(
        (node) => node.getClientRects().length > 0,
      );
      if (!el) {
        return null;
      }
      const { left, right, top, bottom } = el.getBoundingClientRect();
      return { left, right, top, bottom };
    };
    return {
      shell: rect(".shell")!,
      composer: rect(".agent-chat__composer-shell")!,
      thread: rect(".chat-thread-inner"),
      scrollWidth: document.documentElement.scrollWidth,
      layoutHeight: document.documentElement.clientHeight,
      visualHeight: window.visualViewport?.height,
    };
  });
}

async function visualViewport(
  page: Page,
  viewportHeight: number,
  viewportOffset = 0,
  viewportScale = 1,
) {
  await page.evaluate(
    ({ height, offsetTop, scale }) => {
      const viewport = window.visualViewport!;
      for (const [key, value] of Object.entries({ height, offsetTop, scale })) {
        Object.defineProperty(viewport, key, { configurable: true, value });
      }
      viewport.dispatchEvent(new Event("resize"));
      viewport.dispatchEvent(new Event("scroll"));
      return new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      });
    },
    { height: viewportHeight, offsetTop: viewportOffset, scale: viewportScale },
  );
}

suite.define(() => {
  it("fills a rotated browser without stretching beyond its visible viewport", async () => {
    await suite.withPage(
      { viewport: { width: 669, height: 867 }, isMobile: true, hasTouch: true },
      async ({ page }) => {
        await installMockGateway(page);
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
        await expect(page.locator(".agent-chat__composer-combobox textarea")).toBeVisible();
        await page.setViewportSize({ width: 951, height: 585 });
        await page.evaluate(() =>
          document.documentElement.style.setProperty(
            "--shell-viewport-base",
            "calc(100dvh - 62px)",
          ),
        );
        expect((await geometry(page)).shell.bottom).toBe(585);
        await visualViewport(page, 0);
        expect((await geometry(page)).shell.bottom).toBe(523);
        await visualViewport(page, 585);
        expect((await geometry(page)).shell.bottom).toBe(585);
        await visualViewport(page, 867);
        expect((await geometry(page)).shell.bottom).toBe(585);
        await visualViewport(page, 210, 128);
        expect((await geometry(page)).shell.bottom).toBe(338);
        await visualViewport(page, 290, 0, 2);
        expect((await geometry(page)).shell.bottom).toBe(523);
      },
    );
  });

  it.each([false, true])(
    "keeps a shorter CSS canvas without promoting lvh (VisualViewport missing: %s)",
    async (missing) => {
      await suite.withPage(
        { viewport: { width: 402, height: 874 }, isMobile: true, hasTouch: true },
        async ({ page }) => {
          if (missing) {
            await page.addInitScript(() =>
              Object.defineProperty(window, "visualViewport", {
                value: undefined,
                configurable: true,
              }),
            );
          }
          await installMockGateway(page);
          await page.goto(suite.server.baseUrl + "new");
          await expect(page.locator(".new-session-page__message")).toBeVisible();
          await activateStandaloneStyles(page, 0, true);
          const frame = await geometry(page);
          expect(frame.shell.bottom).toBe(812);
          expect(frame.composer.bottom).toBeLessThanOrEqual(812);
        },
      );
    },
  );

  it("keeps New Session above a panned keyboard beside the mobile sidebar", async () => {
    await suite.withPage(
      {
        viewport: { width: 951, height: 585 },
        hasTouch: true,
        isMobile: true,
        userAgent: "iPhone",
      },
      async ({ page }) => {
        const gateway = await installMockGateway(page, {
          sessions: Array.from({ length: 5 }, (_, i) =>
            createControlUiSessionRow(`agent:main:recent-${i}`, `Project ${i}`, Date.now() - i),
          ),
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, "agent:main:recent-0"));
        await page.getByRole("link", { name: "New session" }).first().tap();
        const editor = page.locator(".new-session-page__message");
        await expect(editor).toBeVisible();
        await expect(page.locator(".agent-chat__recents")).toBeVisible();
        const initial = await geometry(page);
        await gateway.setOnline(false);
        await waitForControlUiGatewayReconnecting(page);
        expect((await geometry(page)).composer).toEqual(initial.composer);
        await gateway.setOnline(true);
        await waitForControlUiGatewayReady(page);
        await editor.tap();
        await visualViewport(page, 210, 128);
        const typing = await geometry(page);
        expect(typing.composer.top).toBeGreaterThanOrEqual(128);
        expect(typing.composer.bottom).toBeLessThanOrEqual(338);
        await gateway.setOnline(false);
        await waitForControlUiGatewayReconnecting(page);
        await expect(editor).toBeFocused();
        expect((await geometry(page)).composer).toEqual(typing.composer);
        const draft = "First line\nSecond line\nKeep this draft";
        await editor.fill(draft);
        await gateway.setOnline(true);
        await waitForControlUiGatewayReady(page);
        await expect(editor).toBeFocused();
        await expect(editor).toHaveValue(draft);
        await expectReachableAction(page, "Start session", 338, true);
        await visualViewport(page, 585);
        const restored = await geometry(page);
        expect(restored.composer.top).toBe(initial.composer.top);
        expect(restored.composer.bottom).toBeLessThanOrEqual(585);
        await editor.fill("");
        await expect(page.locator(".agent-chat__recents")).toBeVisible();
      },
    );
  });

  it.each(scenarios)("keeps $name routes and controls in one usable canvas", async (scenario) => {
    const { name, width, height, mobile, largeUnit, insets } = scenario;
    const [top = 0, bottom = 0, left = 0, right = 0] = insets ?? [];
    const standalone = insets !== undefined;
    await suite.withPage(
      { viewport: { width, height }, hasTouch: mobile, isMobile: mobile, colorScheme: "dark" },
      async ({ page, context }) => {
        const reach = (label: string, visibleBottom: number) =>
          expectReachableAction(page, label, visibleBottom, mobile);
        await page.clock.setFixedTime(new Date("2026-09-20T16:50:10Z"));
        await page.emulateMedia({ reducedMotion: "reduce" });
        if (standalone) {
          const cdp = await context.newCDPSession(page);
          await cdp.send("Emulation.setSafeAreaInsetsOverride", {
            insets: { top, bottom, left, right },
          });
        }
        const assistantText =
          "The transcript and composer should share a comfortable reading column.";
        const gateway = await installMockGateway(page, {
          workspace: "/workspace/example",
          historyMessages: ["Please check the mobile layout.", assistantText].map(
            (content, index) => ({
              role: index ? "assistant" : "user",
              content,
              timestamp: 1_789_923_000_000 + index * 1_000,
            }),
          ),
        });
        await page.goto(suite.server.baseUrl + "new");
        await expect(page.locator(".new-session-page__message")).toBeVisible();
        if (standalone) {
          await activateStandaloneStyles(page, largeUnit ? top : 0);
        }
        const fresh = await geometry(page);
        if (largeUnit) {
          await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
        } else {
          await navigateToControlUiSession(page, sessionKey);
        }
        const textarea = page.locator(".agent-chat__composer-combobox textarea");
        await expect(textarea).toBeVisible();
        await page.getByText(assistantText).waitFor();
        if (standalone) {
          await activateStandaloneStyles(page, largeUnit ? top : 0);
        }
        const firstMessage = page.locator(".chat-group.user").first();
        const bubble = firstMessage.locator(".chat-bubble").first();
        const headerControl = page
          .locator(".mobile-header__title, .chat-header-session-menu__trigger")
          .filter({ visible: true })
          .first();
        await waitForMessageGeometry(bubble, [headerControl, textarea]);
        await (mobile ? bubble.tap() : bubble.hover());
        const actions = firstMessage.locator(".chat-group-footer-actions");
        await expect(actions.locator(".chat-copy-btn")).toBeVisible();
        await waitForMessageGeometry(bubble, [headerControl, actions]);
        const headerControlBox = (await headerControl.boundingBox())!;
        const transcriptBoxes = await Promise.all([bubble.boundingBox(), actions.boundingBox()]);
        for (const box of transcriptBoxes) {
          expect(
            box &&
              (headerControlBox.x + headerControlBox.width <= box.x ||
                box.x + box.width <= headerControlBox.x ||
                headerControlBox.y + headerControlBox.height <= box.y ||
                box.y + box.height <= headerControlBox.y),
            `${name}: Header controls must clear the first message and its actions`,
          ).toBe(true);
        }
        const chat = await geometry(page);
        await textarea.fill("Please continue the layout check.");
        const sendPoint = await reach("Send message", height - bottom);
        await (mobile
          ? page.touchscreen.tap(sendPoint.x, sendPoint.y)
          : page.mouse.click(sendPoint.x, sendPoint.y));
        await gateway.waitForRequest("chat.send");
        const stop = page.getByRole("button", { name: "Stop", exact: true });
        await expect(stop).toBeVisible();
        const stopBounds = await stop.boundingBox();
        expect(stopBounds && { width: stopBounds.width, height: stopBounds.height }).toEqual({
          width: sendPoint.width,
          height: sendPoint.height,
        });
        const generating = await geometry(page);
        if (mobile) {
          await textarea.focus();
          for (const [kind, visibleHeight, offsetTop, scale] of [
            ["small-browser-bar", height - 62, 0, 1],
            ["keyboard-open", height - 240, 0, 1],
            ["keyboard-pan", height - 270, 45, 1],
            ["keyboard-dismissed-focus-retained", height, 0, 1],
            ["pinch-zoom", height / 2, 35, 2],
          ] as const) {
            await visualViewport(page, visibleHeight, offsetTop, scale);
            const frame = await geometry(page);
            const occluded = kind === "keyboard-open" || kind === "keyboard-pan";
            expect(frame.shell.bottom, kind).toBeCloseTo(
              scale !== 1
                ? (largeUnit ? height + top : height) - bottom
                : visibleHeight + offsetTop - (occluded ? 0 : bottom),
              0,
            );
            expect(frame.composer.bottom, kind).toBeLessThanOrEqual(frame.shell.bottom);
            if (kind === "keyboard-open" && width > height) {
              await expectEditableDraft(page, visibleHeight + offsetTop, mobile);
            }
            if (scale === 1) {
              await reach("Stop", visibleHeight + offsetTop);
            }
          }
          await visualViewport(page, height);
          await expect(textarea).toBeFocused();
        }
        if (!mobile) {
          const frame = page.locator(".chat-main__conversation-frame");
          await frame.evaluate((element: HTMLElement) => {
            element.style.flex = "0 0 94px";
          });
          await waitForLayoutSettled(page, ".chat-main__conversation-frame");
          const bounds = (await frame.boundingBox())!;
          await expectEditableDraft(page, bounds.y + bounds.height, mobile);
          await reach("Stop", bounds.y + bounds.height);
          await frame.evaluate((element: HTMLElement) => {
            element.style.removeProperty("flex");
          });
        }
        if (mobile && width > height) {
          await visualViewport(page, height - 240);
          const point = await reach("Stop", height - 240);
          await page.touchscreen.tap(point.x, point.y);
        } else {
          await stop.click();
        }
        await gateway.waitForRequest("sessions.abort");
        if (mobile) {
          await visualViewport(page, height);
          const readSurface = async (selector: string, surfaceName: string) => {
            await waitForLayoutSettled(page, selector);
            const bounds = await page.locator(selector).evaluate((el) => {
              const box = el.getBoundingClientRect();
              return { left: box.left, right: box.right, top: box.top, bottom: box.bottom };
            });
            expect(bounds.left, surfaceName).toBeGreaterThanOrEqual(left);
            expect(bounds.right, surfaceName).toBeLessThanOrEqual(width - right);
            expect(bounds.top, surfaceName).toBeGreaterThanOrEqual(top);
            expect(bounds.bottom, surfaceName).toBeLessThanOrEqual(height);
          };
          await textarea.tap();
          await page.locator("[data-chat-model-select]").click();
          await expect(page.locator(".chat-controls__model-menu")).toBeVisible();
          await readSurface(".chat-controls__model-menu", "model-menu");
          await page.keyboard.press("Escape");
          await navigationDrawerToggle(page).click();
          await expect(page.locator(".shell--nav-drawer-open")).toBeVisible();
          await readSurface(".shell-nav", "drawer");
          await page.getByRole("button", { name: /^Filter & sort · /, exact: true }).click();
          await expect(page.locator(".sidebar-session-filter-panel")).toBeVisible();
          await readSurface(".sidebar-session-filter-panel", "filter-sheet");
          await page.keyboard.press("Escape");
          await page.keyboard.press("Escape");
        }
        expect([chat.layoutHeight, chat.visualHeight]).toEqual([height, height]);
        expect(chat.composer.bottom).toBeLessThanOrEqual(height - bottom);
        expect(chat.shell.top).toBeCloseTo(top, 0);
        expect(chat.shell.bottom).toBeCloseTo(height - bottom, 0);
        expect(generating.scrollWidth).toBeLessThanOrEqual(width);
        if (mobile) {
          const usableWidth = width - left - right;
          for (const frame of [fresh, generating]) {
            const margin = Math.max(16, (usableWidth - 768) / 2);
            expect(frame.composer.left).toBeCloseTo(left + margin, 0);
            expect(frame.composer.right).toBeCloseTo(width - right - margin, 0);
          }
          expect(generating.composer.left).toBeCloseTo(chat.composer.left, 0);
          expect(generating.composer.right).toBeCloseTo(chat.composer.right, 0);
          expect(chat.thread!.left).toBeGreaterThanOrEqual(chat.composer.left);
          expect(chat.thread!.right).toBeLessThanOrEqual(chat.composer.right);
          expect(chat.thread!.left + chat.thread!.right).toBeCloseTo(
            chat.composer.left + chat.composer.right,
            0,
          );
        }
      },
    );
  });

  const phoneBackOptions = {
    viewport: { width: 412, height: 860 },
    isMobile: true,
    hasTouch: true,
    colorScheme: "dark",
    reducedMotion: "reduce",
    locale: "en-US",
  } as const;

  async function openSessionAFromSessions(
    page: Page,
    sessions?: Parameters<typeof chatSessionListResponse>[0],
  ) {
    await installMockGateway(page, {
      methodResponses: { "sessions.list": chatSessionListResponse(sessions) },
    });
    await page.goto(suite.server.baseUrl + "sessions");
    const row = page.locator(
      '.session-row[data-session-key="agent:main:session-a"] a.session-row__main',
    );
    await row.waitFor();
    await row.tap();
    await waitForControlUiRoute(page, { routeId: "chat", pathname: "/chat/main/session-a" });
  }

  async function expectDrawerState(page: Page, open: boolean) {
    const toggle = navigationDrawerToggle(page);
    if (open) {
      await expect(page.locator(".shell--nav-drawer-open")).toBeVisible();
      await expect.poll(() => toggle.getAttribute("aria-expanded")).toBe("true");
    } else {
      await expect(page.locator(".shell--nav-drawer-open")).toHaveCount(0);
      await expect(page.locator(".shell-nav")).toHaveAttribute("inert", "");
      await expect.poll(() => toggle.getAttribute("aria-expanded")).toBe("false");
      await expect(toggle).toBeVisible();
      await expect(page.locator("main#control-ui-main")).toBeVisible();
    }
  }

  it("closes the mobile drawer on first Back and returns to Sessions on second Back", async () => {
    await suite.withPage(phoneBackOptions, async ({ page }) => {
      await openSessionAFromSessions(page);
      const composer = page.locator(".agent-chat__composer-combobox textarea");
      await composer.fill("unsent draft");
      await navigationDrawerToggle(page).tap();
      await expectDrawerState(page, true);

      await closeDrawerWithBrowserBack(page);
      await expectDrawerState(page, false);
      await waitForControlUiRoute(page, { routeId: "chat", pathname: "/chat/main/session-a" });
      await expect(composer).toBeVisible();
      await expect(composer).toHaveValue("unsent draft");

      await page.goBack();
      await waitForControlUiRoute(page, { routeId: "sessions", pathname: "/sessions" });
      await expect(
        page.locator('.session-row[data-session-key="agent:main:session-a"]'),
      ).toBeVisible();
    });
  });

  it("leaves no extra Back step after closing the mobile drawer via Escape", async () => {
    await suite.withPage(phoneBackOptions, async ({ page }) => {
      await openSessionAFromSessions(page);
      await navigationDrawerToggle(page).tap();
      await expectDrawerState(page, true);

      await page.keyboard.press("Escape");
      await expectDrawerState(page, false);
      await waitForControlUiRoute(page, { routeId: "chat", pathname: "/chat/main/session-a" });

      await page.goBack();
      await waitForControlUiRoute(page, { routeId: "sessions", pathname: "/sessions" });
    });
  });

  it.each(["unvisited", "previously visited"] as const)(
    "returns keyboard focus after choosing the %s chat from the drawer",
    async (destination) => {
      await suite.withPage(phoneBackOptions, async ({ page }) => {
        const errors: string[] = [];
        const onError = (error: Error) => errors.push(error.message);
        page.on("pageerror", onError);
        const destinationKey = "agent:main:8a4812e8-3423-4b57-9abd-7e6acfc26100";
        const destinationPath = "/chat/main/canonical-target-8a4812e834234b579abd7e6acfc26100";
        await openSessionAFromSessions(page, [
          { key: "agent:main:session-a", kind: "direct", label: "Session A", updatedAt: 2 },
          {
            key: destinationKey,
            sessionId: "8a4812e8-3423-4b57-9abd-7e6acfc26100",
            kind: "direct",
            label: "Canonical target",
            displayName: "Canonical target",
            updatedAt: 1,
          },
        ]);
        const target = page.locator(
          `.shell-nav .sidebar-recent-session[data-session-key="${destinationKey}"] a.sidebar-recent-session__link`,
        );
        if (destination === "previously visited") {
          await navigationDrawerToggle(page).tap();
          await expectDrawerState(page, true);
          await target.tap();
          await waitForControlUiRoute(page, {
            routeId: "chat",
            pathname: destinationPath,
            search: "",
          });
          await page.goBack();
          await waitForControlUiRoute(page, { routeId: "chat", pathname: "/chat/main/session-a" });
        }
        const toggle = navigationDrawerToggle(page);
        try {
          await toggle.tap();
          await expectDrawerState(page, true);
          await expect(target).toHaveCount(1);
          await expect(target).toHaveAttribute("href", destinationPath);
          await target.focus();
          await expect(target).toBeFocused();
          await page.keyboard.press("Enter");
          await waitForControlUiRoute(page, {
            routeId: "chat",
            pathname: destinationPath,
            search: "",
          });
          await expectDrawerState(page, false);
          const content = page.locator("main#control-ui-main");
          await expect(content).toBeFocused();
          await page.evaluate(
            () =>
              new Promise<void>((resolve) => {
                requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
              }),
          );
          await expect(content).toBeFocused();
          expect(errors).toEqual([]);
        } finally {
          page.off("pageerror", onError);
        }
      });
    },
  );

  it("closes only the drawer on Back after opening Automations from the menu", async () => {
    await suite.withPage(phoneBackOptions, async ({ page }) => {
      await installMockGateway(page, {
        featureMethods: [...cronSidebarFeatureMethods, "cron.get", "cron.runs", "cron.status"],
        methodResponses: {
          "sessions.list": chatSessionListResponse(),
          "cron.list": cronListResponseFixture(cronJobsListResponse([])),
          "cron.runs": createCronRunsResult([]),
          "cron.status": { enabled: true, jobs: 0, nextWakeAtMs: null },
        },
      });
      await seedChatSettings(page, suite.server.baseUrl, { railShortcuts: ["route:cron"] });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, "agent:main:session-a"));
      await waitForControlUiRoute(page, { routeId: "chat", pathname: "/chat/main/session-a" });

      await navigationDrawerToggle(page).tap();
      await expectDrawerState(page, true);
      await page
        .locator(".sidebar-rail")
        .getByRole("link", { name: "Automations", exact: true })
        .tap();
      await waitForControlUiRoute(page, { routeId: "cron", pathname: "/automations" });
      await expectDrawerState(page, true);

      await closeDrawerWithBrowserBack(page);
      await expectDrawerState(page, false);
      await waitForControlUiRoute(page, { routeId: "cron", pathname: "/automations" });

      await page.goBack();
      await waitForControlUiRoute(page, { routeId: "chat", pathname: "/chat/main/session-a" });
    });
  });

  it("preserves Forward to the next chat after opening and closing the menu by hand or Back", async () => {
    await suite.withPage(phoneBackOptions, async ({ page }) => {
      await openSessionAFromSessions(page);
      await navigationDrawerToggle(page).tap();
      await expectDrawerState(page, true);
      await page
        .locator(
          '.shell-nav .sidebar-recent-session[data-session-key="agent:main:session-b"] a.sidebar-recent-session__link',
        )
        .tap();
      await waitForControlUiRoute(page, { routeId: "chat", pathname: "/chat/main/session-b" });

      await page.goBack();
      await waitForControlUiRoute(page, { routeId: "chat", pathname: "/chat/main/session-a" });

      await navigationDrawerToggle(page).tap();
      await expectDrawerState(page, true);
      await page.keyboard.press("Escape");
      await expectDrawerState(page, false);
      await page.goForward();
      await waitForControlUiRoute(page, { routeId: "chat", pathname: "/chat/main/session-b" });

      await page.goBack();
      await waitForControlUiRoute(page, { routeId: "chat", pathname: "/chat/main/session-a" });
      await navigationDrawerToggle(page).tap();
      await expectDrawerState(page, true);
      await closeDrawerWithBrowserBack(page);
      await expectDrawerState(page, false);
      await waitForControlUiRoute(page, { routeId: "chat", pathname: "/chat/main/session-a" });
      await page.goForward();
      await waitForControlUiRoute(page, { routeId: "chat", pathname: "/chat/main/session-b" });
    });
  });

  it("preserves the Dashboard gallery return entry after opening and closing the menu", async () => {
    const dashboardKey = "agent:main:dashboard:12345678-1111-4222-8333-abcdefabcdef";
    const now = Date.now();
    await suite.withPage(phoneBackOptions, async ({ page }) => {
      await installMockGateway(page, {
        methodResponses: {
          "sessions.list": chatSessionListResponse([
            {
              ...createControlUiSessionRow(dashboardKey, "Ops board", now, {
                hasBoard: true,
                boardFace: "dashboard",
              }),
              kind: "direct",
              label: "Ops board",
              updatedAt: now,
            },
          ]),
          "sessions.resolve": {
            ok: true,
            key: dashboardKey,
            agentId: "main",
            boardFace: "dashboard",
          },
        },
      });
      await seedChatSettings(page, suite.server.baseUrl, { railShortcuts: ["route:dashboards"] });
      await page.goto(suite.server.baseUrl + "sessions");
      await waitForControlUiRoute(page, { routeId: "sessions", pathname: "/sessions" });
      await navigationDrawerToggle(page).tap();
      await expectDrawerState(page, true);
      await page
        .locator(".sidebar-rail")
        .getByRole("link", { name: "Dashboards", exact: true })
        .tap();
      await waitForControlUiRoute(page, { routeId: "dashboards", pathname: "/dashboards" });
      await expectDrawerState(page, false);
      const card = page.locator(`[data-dashboard-session="${dashboardKey}"] a`).first();
      await card.waitFor();
      await card.tap();
      await waitForControlUiRoute(page, { routeId: "dashboard" });

      await page.goBack();
      await waitForControlUiRoute(page, { routeId: "dashboards", pathname: "/dashboards" });
      const readGalleryState = () =>
        page.evaluate(() => {
          const nav = window.navigation;
          const current = nav?.currentEntry;
          const forward = current ? nav?.entries()[current.index + 1] : undefined;
          return {
            marker:
              window.history.state &&
              typeof window.history.state === "object" &&
              "openclawDashboardReturn" in window.history.state
                ? window.history.state.openclawDashboardReturn
                : undefined,
            forwardKey: forward?.key,
            forwardUrl: forward?.url,
          };
        });
      const before = await readGalleryState();
      expect(before.marker).toBeTruthy();
      expect(before.forwardKey).toBeTruthy();

      await navigationDrawerToggle(page).tap();
      await expectDrawerState(page, true);
      await page.keyboard.press("Escape");
      await expectDrawerState(page, false);
      expect(await readGalleryState()).toEqual(before);

      await navigationDrawerToggle(page).tap();
      await expectDrawerState(page, true);
      await closeDrawerWithBrowserBack(page);
      await expectDrawerState(page, false);
      await waitForControlUiRoute(page, { routeId: "dashboards", pathname: "/dashboards" });
      expect(await readGalleryState()).toEqual(before);

      const search = page.getByRole("searchbox", { name: "Search dashboards", exact: true });
      await search.fill("Ops");
      await navigationDrawerToggle(page).tap();
      await expectDrawerState(page, true);
      await closeDrawerWithBrowserBack(page);
      await expectDrawerState(page, false);
      await waitForControlUiRoute(page, { routeId: "dashboards", pathname: "/dashboards" });
      await expect(search).toHaveValue("Ops");

      await page.goForward();
      await waitForControlUiRoute(page, { routeId: "dashboard" });
    });
  });

  it.each(["escape", "back"] as const)(
    "keeps a live session rename address, query, hash, and unsent draft after closing the menu via %s",
    async (closeMethod) => {
      const renamedKey = "agent:main:dashboard:12345678-1111-4222-8333-abcdefabcdef";
      const assistantText = "The conversation stays on screen.";
      const now = Date.now();
      const rows = (title: string) => [
        {
          ...createControlUiSessionRow("agent:main:main", "Main", now),
          kind: "direct",
          label: "Main",
          updatedAt: now,
        },
        {
          ...createControlUiSessionRow(renamedKey, title, now + 2),
          kind: "direct",
          label: title,
          updatedAt: now + 2,
        },
      ];
      await suite.withPage(phoneBackOptions, async ({ page }) => {
        const gateway = await installMockGateway(page, {
          sessions: rows("First words"),
          sessionTranscripts: {
            [renamedKey]: { messages: [{ role: "assistant", content: assistantText }] },
          },
          methodResponses: {
            "sessions.resolve": { ok: true, key: renamedKey, agentId: "main", boardFace: "chat" },
          },
        });
        await page.goto(suite.server.baseUrl + "sessions");
        await page
          .locator(`.session-row[data-session-key="${renamedKey}"] a.session-row__main`)
          .tap();
        await page.getByText(assistantText).waitFor();
        await page.evaluate(() => {
          const url = new URL(window.location.href);
          url.search = "?panel=files";
          url.hash = "#retained";
          window.history.replaceState(window.history.state, "", url);
          window.dispatchEvent(new PopStateEvent("popstate"));
        });
        await expect.poll(() => new URL(page.url()).search).toBe("?panel=files");
        await expect.poll(() => new URL(page.url()).hash).toBe("#retained");
        const composer = page.locator(".agent-chat__composer-combobox textarea");
        await composer.fill("unsent draft");

        await navigationDrawerToggle(page).tap();
        await expectDrawerState(page, true);
        await gateway.setMethodResponse(
          "sessions.list",
          chatSessionListResponse(rows("Better title")),
        );
        await gateway.emitGatewayEvent("sessions.changed", {
          ...createControlUiSessionRow(renamedKey, "Better title", now + 5),
          sessionKey: renamedKey,
          agentId: "main",
          reason: "update",
        });
        await waitForControlUiRoute(page, {
          routeId: "chat",
          pathname: "/chat/main/better-title-12345678111142228333abcdefabcdef",
          search: "?panel=files",
          hash: "#retained",
        });

        if (closeMethod === "escape") {
          await page.keyboard.press("Escape");
        } else {
          await closeDrawerWithBrowserBack(page);
        }
        await expectDrawerState(page, false);
        await waitForControlUiRoute(page, {
          routeId: "chat",
          pathname: "/chat/main/better-title-12345678111142228333abcdefabcdef",
          search: "?panel=files",
          hash: "#retained",
        });
        await expect(composer).toHaveValue("unsent draft");
      });
    },
  );

  it("closes only the reopened menu after reloading with the menu open", async () => {
    await suite.withPage(phoneBackOptions, async ({ page }) => {
      await openSessionAFromSessions(page);
      await navigationDrawerToggle(page).tap();
      await expectDrawerState(page, true);

      await page.reload();
      await waitForControlUiRoute(page, { routeId: "chat", pathname: "/chat/main/session-a" });
      await expectDrawerState(page, false);

      await navigationDrawerToggle(page).tap();
      await expectDrawerState(page, true);
      await closeDrawerWithBrowserBack(page);
      await expectDrawerState(page, false);
      await waitForControlUiRoute(page, { routeId: "chat", pathname: "/chat/main/session-a" });

      await page.goBack();
      await waitForControlUiRoute(page, { routeId: "sessions", pathname: "/sessions" });
    });
  });

  it("keeps both histories consistent when Back spans an iframe step", async () => {
    await suite.withPage(phoneBackOptions, async ({ page }) => {
      const frameOneUrl = suite.server.baseUrl + "__proof/frame-1";
      const frameTwoUrl = suite.server.baseUrl + "__proof/frame-2";
      let frameDelay = 0;
      await page.route(suite.server.baseUrl + "__proof/frame-*", async (route) => {
        await new Promise((resolve) => {
          setTimeout(resolve, frameDelay);
        });
        await route.fulfill({
          status: 200,
          contentType: "text/html; charset=utf-8",
          headers: { "cache-control": "no-store" },
          body: "<!doctype html><title>Frame</title><body>Frame</body>",
        });
      });
      await openSessionAFromSessions(page);
      const historyBeforeFrame = await page.evaluate(() => ({
        length: window.history.length,
        topLevel: window.navigation?.entries().length ?? 0,
      }));
      const firstChildKey = await page.evaluate(
        ({ firstUrl, secondUrl }) =>
          new Promise<string | undefined>((resolve, reject) => {
            const frame = document.createElement("iframe");
            frame.setAttribute("data-proof-frame", "1");
            frame.addEventListener(
              "load",
              () => {
                const firstKey = frame.contentWindow?.navigation?.currentEntry?.key;
                frame.addEventListener("load", () => resolve(firstKey), { once: true });
                frame.addEventListener("error", () => reject(new Error("frame 2 failed")), {
                  once: true,
                });
                window.setTimeout(() => frame.contentWindow?.location.assign(secondUrl), 0);
              },
              { once: true },
            );
            frame.addEventListener("error", () => reject(new Error("frame 1 failed")), {
              once: true,
            });
            frame.src = firstUrl;
            document.body.append(frame);
          }),
        { firstUrl: frameOneUrl, secondUrl: frameTwoUrl },
      );
      expect(firstChildKey).toBeTruthy();
      const historyOwners = () =>
        page.evaluate(() => {
          const frame = document.querySelector<HTMLIFrameElement>("iframe[data-proof-frame]");
          return {
            topKey: window.navigation?.currentEntry?.key,
            topUrl: window.location.href,
            childKey: frame?.contentWindow?.navigation?.currentEntry?.key,
            childUrl: frame?.contentWindow?.location.href,
          };
        });
      await expect
        .poll(() =>
          page.evaluate(() => ({
            length: window.history.length,
            topLevel: window.navigation?.entries().length ?? 0,
          })),
        )
        .toEqual({
          length: historyBeforeFrame.length + 1,
          topLevel: historyBeforeFrame.topLevel,
        });

      const initial = await historyOwners();
      await navigationDrawerToggle(page).tap();
      await page.evaluate(() =>
        document
          .querySelector<HTMLIFrameElement>("iframe[data-proof-frame]")
          ?.contentWindow?.history.back(),
      );
      await expect.poll(historyOwners).toEqual({
        ...initial,
        childKey: firstChildKey,
        childUrl: frameOneUrl,
      });
      await expectDrawerState(page, true);
      await page.evaluate(() =>
        document
          .querySelector<HTMLIFrameElement>("iframe[data-proof-frame]")
          ?.contentWindow?.history.forward(),
      );
      await expect.poll(historyOwners).toEqual(initial);
      await page.keyboard.press("Escape");
      await expectDrawerState(page, false);

      await navigationDrawerToggle(page).tap();
      await expectDrawerState(page, true);
      await page
        .locator(
          '.shell-nav .sidebar-recent-session[data-session-key="agent:main:session-b"] a.sidebar-recent-session__link',
        )
        .tap();
      await waitForControlUiRoute(page, { routeId: "chat", pathname: "/chat/main/session-b" });

      const composer = page.locator(
        '.agent-chat__composer-combobox textarea[name="openclaw-route-composer"]',
      );
      await expect(composer).toHaveCount(1);
      await expect(composer).toBeVisible();
      await composer.fill("frame draft");
      await navigationDrawerToggle(page).tap();
      await expectDrawerState(page, true);
      const browserPaths = async () => {
        const browser = await page.context().newCDPSession(page);
        try {
          const { currentIndex, entries } = await browser.send("Page.getNavigationHistory");
          return {
            current: new URL(entries[currentIndex]!.url).pathname,
            previous: new URL(entries[currentIndex - 1]!.url).pathname,
          };
        } finally {
          await browser.detach();
        }
      };
      frameDelay = 300;
      const beforeCancel = await historyOwners();
      await closeDrawerWithBrowserBack(page, 2);
      expect(
        await page.evaluate(() => {
          const frame = document.querySelector<HTMLIFrameElement>("iframe[data-proof-frame]");
          if (!frame?.contentWindow) {
            throw new Error("Proof iframe must remain available");
          }
          return {
            mainBinding: "openclawDrawerHistoryReceipt" in window,
            mainObserver: "openclawStopDrawerHistoryObservation" in window,
            childBinding: "openclawDrawerHistoryReceipt" in frame.contentWindow,
            childObserver: "openclawStopDrawerHistoryObservation" in frame.contentWindow,
          };
        }),
      ).toEqual({
        mainBinding: false,
        mainObserver: false,
        childBinding: false,
        childObserver: false,
      });
      await expectDrawerState(page, false);
      await waitForControlUiRoute(page, { routeId: "chat", pathname: "/chat/main/session-b" });
      expect(await historyOwners()).toEqual(beforeCancel);
      await expect(composer).toHaveValue("frame draft");

      const frameReloaded = page.waitForResponse(frameOneUrl);
      await page.evaluate(() => {
        window.history.go(-2);
      });

      await waitForControlUiRoute(page, { routeId: "chat", pathname: "/chat/main/session-a" });
      await (await frameReloaded).finished();
      await expect.poll(historyOwners).toEqual({
        topKey: initial.topKey,
        topUrl: initial.topUrl,
        childKey: firstChildKey,
        childUrl: frameOneUrl,
      });
      expect(new URL(page.url()).pathname).toBe("/chat/main/session-a");
      expect((await browserPaths()).current).toBe("/chat/main/session-a");
      await page.reload();
      await waitForControlUiRoute(page, { routeId: "chat", pathname: "/chat/main/session-a" });

      await navigationDrawerToggle(page).tap();
      await expectDrawerState(page, true);
      await page
        .locator(
          '.shell-nav .sidebar-recent-session[data-session-key="agent:main:session-b"] a.sidebar-recent-session__link',
        )
        .tap();
      await waitForControlUiRoute(page, { routeId: "chat", pathname: "/chat/main/session-b" });
      expect(await browserPaths()).toEqual({
        current: "/chat/main/session-b",
        previous: "/chat/main/session-a",
      });
      await page.reload();
      await waitForControlUiRoute(page, { routeId: "chat", pathname: "/chat/main/session-b" });
      await page.goBack();
      await waitForControlUiRoute(page, { routeId: "chat", pathname: "/chat/main/session-a" });
    });
  });
});
