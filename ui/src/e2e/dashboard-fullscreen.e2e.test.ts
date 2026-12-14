import { writeFile } from "node:fs/promises";
import type { Server as HttpServer } from "node:http";
import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import { GATEWAY_SERVER_CAPS } from "../../../packages/gateway-protocol/src/server-capabilities.js";
import { SANDBOX_HOST_PATH } from "../../../src/agents/sandbox-host.js";
import { buildWidgetDocument } from "../../../src/canvas/wrap.js";
import { createSandboxHostHttpServer } from "../../../src/gateway/mcp-app-sandbox-http.js";
import { createDeferred } from "../../../test/helpers/promise.ts";
import { selectChatLayoutAction } from "../test-helpers/chat-layout-menu.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import {
  controlUiBundledSettingsStorageKey,
  controlUiSessionUrl,
  installMockGateway,
  type ControlUiMockGatewayScenario,
} from "../test-helpers/control-ui-e2e.ts";
import { focusChatSidePanel } from "./chat-side-panel.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "dashboard fullscreen modes",
  startServerBeforeBrowser: true,
});

const sessionKey = "agent:main:dashboard:12345678-90ab-cdef-1234-567890abcdef";
const initialFocusPath = "focus/dashboard/main/12345678";
const canonicalFocusPath = "/focus/dashboard/main/deploy-monitor-12345678";
const sessionRow = {
  key: sessionKey,
  kind: "direct",
  boardFace: "dashboard",
  displayName: "Deploy monitor",
  updatedAt: 1,
};
const resolvedSession = {
  ok: true,
  key: sessionKey,
  agentId: "main",
  displayName: sessionRow.displayName,
  boardFace: sessionRow.boardFace,
};
const makeWidget = (name: string, title: string, position: number) => ({
  name,
  title,
  position,
  tabId: "main",
  contentKind: "html",
  sizeW: 6,
  sizeH: 4,
  grantState: "pending",
  revision: 1,
  frameUrl: `about:blank#${name}`,
});
const boardSnapshot = {
  sessionKey,
  revision: 1,
  tabs: [
    { tabId: "main", title: "Main", position: 0, chatDock: "right" },
    { tabId: "research", title: "Research", position: 1, chatDock: "right" },
  ],
  widgets: [
    makeWidget("status", "Status", 0),
    {
      ...makeWidget("permissions", "Permissions", 1),
      declared: { tools: ["openclaw.data.read"], netOrigins: [] },
    },
  ],
};

function installBoard(page: Page, scenario: ControlUiMockGatewayScenario = {}) {
  return installMockGateway(page, {
    sessionKey,
    featureMethods: ["board.get"],
    ...scenario,
    methodResponses: {
      "sessions.resolve": resolvedSession,
      "sessions.describe": { session: sessionRow },
      "board.get": boardSnapshot,
      ...scenario.methodResponses,
    },
  });
}
const resetScroll = (page: Locator) =>
  page.evaluate((element) => {
    element.scrollTop = 0;
  });
const scrollTop = (page: Locator) => page.evaluate((element) => element.scrollTop);
const scrollRemaining = (board: Locator) =>
  board.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop);
async function expectWidgetReady(board: Locator, frame: Locator) {
  await expect.poll(() => frame.getAttribute("inert")).toBeNull();
  expect(await frame.evaluate((element) => getComputedStyle(element).opacity)).toBe("1");
  await expect
    .poll(() => board.getByRole("status", { name: "Loading…", exact: true }).count())
    .toBe(0);
}

async function rememberMainTab(page: Page): Promise<void> {
  const settingsKey = controlUiBundledSettingsStorageKey(suite.server.baseUrl);
  await page.addInitScript(
    ({ key, storageKey }) => {
      const settings = JSON.parse(localStorage.getItem(storageKey) ?? "{}") as Record<
        string,
        unknown
      >;
      settings.boardSessionViews = {
        ...(settings.boardSessionViews as Record<string, unknown> | undefined),
        [key]: { activeTabId: "main" },
      };
      localStorage.setItem(storageKey, JSON.stringify(settings));
    },
    { key: sessionKey, storageKey: settingsKey },
  );
}

async function openFocusFromDashboards(page: Page, focusPath: string): Promise<void> {
  await page.goto(`${suite.server.baseUrl}dashboards`);
  await page.locator("openclaw-app-shell").waitFor();
  await page.goto(`${suite.server.baseUrl}${focusPath}`);
}

async function closeFocusedView(page: Page, label: "Back" | "Close dashboard"): Promise<void> {
  const action = page.getByRole("button", { name: label, exact: true });
  await action.waitFor();
  await action.click();
  await page.waitForURL(`${suite.server.baseUrl}dashboards`);
}

async function listenOnLoopback(server: HttpServer): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("sandbox host did not bind a TCP address");
  }
  return address.port;
}

async function closeServer(server: HttpServer): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

suite.define(() => {
  it("fails an unsupported focus target visibly without mounting the application shell", async () => {
    await suite.withPage({ serviceWorkers: "block" }, async ({ page }) => {
      await installMockGateway(page);
      await openFocusFromDashboards(page, "focus/not-supported");
      await page.getByRole("alert").getByText("This focused view is not supported.").waitFor();
      expect(await page.locator("openclaw-app-shell").count()).toBe(0);
      await closeFocusedView(page, "Back");
    });
  });

  it("renders a live interactive board in the shell-free dashboard document", async () => {
    await suite.withPage({ serviceWorkers: "block" }, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        sessionKey,
        deferredMethods: ["sessions.resolve"],
        featureCapabilities: [GATEWAY_SERVER_CAPS.BOARD_WIDGET_PUT_CANVAS_DOC],
        featureMethods: ["board.get", "board.update", "board.widget.grant", "board.widget.put"],
        methodResponses: {
          "sessions.describe": { session: sessionRow },
          "board.get": boardSnapshot,
          "board.widget.grant": {
            ...boardSnapshot,
            revision: 2,
            widgets: boardSnapshot.widgets.map((widget) =>
              widget.name === "permissions" ? { ...widget, grantState: "rejected" } : widget,
            ),
          },
        },
      });

      await page.goto(`${suite.server.baseUrl}${initialFocusPath}`);
      await gateway.waitForRequest("sessions.resolve");
      expect(await gateway.getRequests("board.get")).toHaveLength(0);
      expect(await gateway.getRequests("sessions.describe")).toHaveLength(0);
      const initialSessionListCount = (await gateway.getRequests("sessions.list")).length;
      await gateway.resolveDeferred("sessions.resolve", resolvedSession);
      const document = page.locator("openclaw-board-document");
      await document.locator("openclaw-board-view").waitFor();

      expect(await gateway.getRequests("sessions.resolve")).toHaveLength(1);
      expect(await gateway.getRequests("sessions.describe")).toHaveLength(0);
      expect(await gateway.getRequests("sessions.list")).toHaveLength(initialSessionListCount);
      expect(await page.locator("openclaw-app-shell").count()).toBe(0);
      expect(await page.locator(".agent-chat").count()).toBe(0);
      expect((await gateway.getRequests("board.get"))[0]?.params).toEqual({
        sessionKey,
        agentId: "main",
      });
      await document.getByRole("tab", { name: "Research" }).waitFor();
      const widget = document.locator('[data-widget-name="status"]');
      await widget.waitFor();
      expect(await widget.getAttribute("aria-label")).toContain("Dashboard widget: Status.");
      await document.getByRole("button", { name: "Close dashboard" }).waitFor();
      expect(new URL(page.url()).pathname).toBe(canonicalFocusPath);

      await document
        .locator('[data-widget-name="permissions"]')
        .getByRole("button", { name: "Reject" })
        .click();
      const grant = await gateway.waitForRequest("board.widget.grant");
      expect(grant.params).toEqual({
        sessionKey,
        agentId: "main",
        name: "permissions",
        decision: "rejected",
        revision: 1,
      });

      await gateway.setMethodResponse("board.get", {
        ...boardSnapshot,
        revision: 2,
        widgets: [{ ...boardSnapshot.widgets[0], title: "Updated status", revision: 2 }],
      });
      await gateway.emitGatewayEvent("board.changed", { sessionKey, widget: "status" });
      await expect.poll(() => widget.getAttribute("aria-label")).toContain("Updated status");

      await gateway.setMethodResponse("board.get", {
        sessionKey,
        revision: 3,
        tabs: [],
        widgets: [],
      });
      await gateway.emitGatewayEvent("board.changed", { sessionKey });
      await document.getByText("No widgets yet.", { exact: true }).waitFor();
    });
  });

  it("fits dashboard tabs to the available space and keeps the selected tab visible", async () => {
    await suite.withPage(
      { serviceWorkers: "block", viewport: { width: 1200, height: 720 } },
      async ({ page }) => {
        const names = [
          "Overview",
          "Deployments",
          "Latency",
          "Traffic",
          "Errors",
          "Capacity",
          "Dependencies",
          "Incidents",
          "Runbooks",
        ];
        await installBoard(page, {
          methodResponses: {
            "board.get": {
              ...boardSnapshot,
              tabs: names.map((title, position) => ({
                tabId: position === 0 ? "main" : title.toLowerCase(),
                title,
                position,
                chatDock: "right",
              })),
            },
          },
        });
        await page.goto(`${suite.server.baseUrl}${initialFocusPath}`);
        const board = page.locator("openclaw-board-document");
        const tabs = board.getByRole("tab");
        const more = board.getByRole("button", { name: "More dashboard tabs" });
        await board.getByRole("tab", { name: "Overview" }).waitFor();
        await expect.poll(() => tabs.allTextContents()).toEqual(names);
        expect(await more.count()).toBe(0);

        await page.setViewportSize({ width: 390, height: 720 });
        await more.click();
        await board.getByRole("menuitem", { name: "Runbooks" }).click();
        const selected = board.getByRole("tab", { name: "Runbooks", selected: true });
        await selected.waitFor();
        expect(await more.evaluate((button) => button === document.activeElement)).toBe(true);
        await expect.poll(() => tabs.count()).toBeLessThan(names.length);

        await page.setViewportSize({ width: 1200, height: 720 });
        await expect.poll(() => tabs.allTextContents()).toEqual(names);
        expect(await more.count()).toBe(0);
        expect(await selected.count()).toBe(1);
        expect(await selected.evaluate((tab) => tab === document.activeElement)).toBe(true);
      },
    );
  });

  it("keeps widget and tab menus separate from document dismissal on touch screens", async () => {
    await suite.withPage(
      { hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } },
      async ({ page }) => {
        const cards = Array.from({ length: 4 }, (_, index) => ({
          ...makeWidget(`card-${index}`, `Card ${index + 1}`, index),
          sizeW: 12,
          sizeH: 6,
        }));
        const snapshot = { ...boardSnapshot, tabs: boardSnapshot.tabs.slice(0, 1), widgets: cards };
        const gateway = await installBoard(page, { methodResponses: { "board.get": snapshot } });
        await openFocusFromDashboards(page, initialFocusPath);
        const document = page.locator("openclaw-board-document");
        const close = document.getByRole("button", { name: "Close dashboard", exact: true });
        const options = document.locator(".board-widget__menu-trigger");
        await options.first().tap();
        await page.locator('[role="menu"][data-state="open"]').waitFor();
        await page.keyboard.press("Escape");
        const last = options.last();
        await last.scrollIntoViewIfNeeded();
        await last.tap();
        await page.locator('[role="menu"][data-state="open"]').waitFor();
        await page.keyboard.press("Escape");
        expect(
          await close.evaluate((button) => {
            const box = button.getBoundingClientRect();
            return button.contains(
              button.ownerDocument.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2),
            );
          }),
        ).toBe(true);
        await gateway.setMethodResponse("board.get", {
          ...snapshot,
          revision: 2,
          tabs: [
            ...snapshot.tabs,
            ...Array.from({ length: 7 }, (_, index) => ({
              tabId: `tab-${index + 1}`,
              title: `Tab ${index + 1}`,
              position: index + 1,
              chatDock: "right",
            })),
          ],
        });
        await gateway.emitGatewayEvent("board.changed", { sessionKey });
        const overflow = document.locator(".board-tabs__overflow-trigger");
        await overflow.tap();
        await document
          .locator('.board-tabs__overflow-panel[data-state="open"]')
          .getByRole("menuitem", { name: "Tab 7", exact: true })
          .tap();
        await document.getByText("No widgets yet.", { exact: true }).waitFor();
        expect(await gateway.getRequests("board.update")).toHaveLength(0);
        await close.focus();
        await close.press("Enter");
        await page.waitForURL(suite.server.baseUrl + "dashboards");
      },
    );
  });

  it("leaves dashboard dismissal to the native navigation host", async () => {
    await suite.withPage(
      { serviceWorkers: "block", viewport: { width: 393, height: 852 } },
      async ({ page }) => {
        await page.addInitScript(() => {
          Object.defineProperty(window, "__OPENCLAW_NATIVE_WEB_CHROME__", {
            value: true,
            configurable: true,
          });
        });
        await installBoard(page);

        await page.goto(`${suite.server.baseUrl}${initialFocusPath}`);
        const dashboardDocument = page.locator("openclaw-board-document");
        await dashboardDocument.locator("openclaw-board-view").waitFor();

        expect(await page.locator("openclaw-app-shell").count()).toBe(0);
        expect(
          await dashboardDocument.getByRole("button", { name: "Close dashboard" }).count(),
        ).toBe(0);
        const horizontalOverflow = await page.evaluate(() => {
          const board = document.querySelector("openclaw-board-view");
          return {
            document: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            board: board ? board.scrollWidth - board.clientWidth : null,
            shortBoardVertical: board ? board.scrollHeight - board.clientHeight : null,
          };
        });
        expect(horizontalOverflow).toEqual({ document: 0, board: 0, shortBoardVertical: 0 });
      },
    );
  });

  it("hands nested sandbox scroll remainder to the shell-free dashboard document", async () => {
    const sandboxHost = createSandboxHostHttpServer();
    const sandboxPort = await listenOnLoopback(sandboxHost);
    try {
      await suite.withPage(
        {
          hasTouch: true,
          isMobile: true,
          serviceWorkers: "block",
          viewport: { width: 393, height: 852 },
        },
        async ({ context, page }) => {
          let widgetDocument = buildWidgetDocument(
            "Nightly disk cleanup",
            `<style>
            .local-scroll{height:120px;overflow-y:auto}.local-row{height:40px}
            .row{height:48px;border-bottom:1px solid #333}
          </style>
          <section class="local-scroll">${Array.from(
            { length: 8 },
            (_, index) => `<div class="local-row">Local row ${index + 1}</div>`,
          ).join("")}</section>
          <main>${Array.from(
            { length: 28 },
            (_, index) =>
              `<div class="row"${index === 27 ? ' id="dashboard-final-row"' : ""}>Cleanup row ${index + 1}</div>`,
          ).join("")}</main>`,
          );
          const widgetUrl = `${suite.server.baseUrl}__widget/long-dashboard`;
          const widgetSnapshot = {
            ...boardSnapshot,
            widgets: [
              {
                name: "long-dashboard",
                tabId: "main",
                title: "Nightly disk cleanup",
                contentKind: "html",
                sizeW: 12,
                sizeH: 6,
                position: 0,
                grantState: "none",
                revision: 1,
                frameUrl: widgetUrl,
                instanceId: "long-dashboard-instance",
                viewTicket: "long-dashboard-ticket",
                viewTicketTtlMs: 1_200_000,
                viewGeneration: "long-dashboard-generation",
                sandboxUrl: SANDBOX_HOST_PATH,
                sandboxPort,
                sandboxOrigin: `http://127.0.0.1:${sandboxPort}`,
              },
            ],
          };
          const { promise: documentGate, resolve: releaseDocument } = createDeferred();
          await page.route(widgetUrl, async (route) => {
            await documentGate;
            await route.fulfill({
              body: widgetDocument,
              contentType: "text/html; charset=utf-8",
              status: 200,
            });
          });
          const gateway = await installBoard(page, {
            methodResponses: { "board.get": widgetSnapshot },
          });

          await page.goto(`${suite.server.baseUrl}${initialFocusPath}`);
          const board = page.locator("openclaw-board-document openclaw-board-view");
          const frame = page.locator(
            '.board-widget[data-widget-name="long-dashboard"] .board-widget__frame',
          );
          await frame.waitFor();
          try {
            await expect
              .poll(() =>
                page
                  .frames()
                  .some((candidate) => candidate.parentFrame()?.url().includes(SANDBOX_HOST_PATH)),
              )
              .toBe(true);
            await page.screenshot({ path: `${suite.artifactDir}/dashboard-loading.png` });
            expect(await frame.evaluate((element) => getComputedStyle(element).opacity)).toBe("1");
            expect(await frame.getAttribute("inert")).toBe("");
            await board.getByRole("status", { name: "Loading…", exact: true }).waitFor();
          } finally {
            releaseDocument();
          }
          await expectWidgetReady(board, frame);
          await page.screenshot({ path: `${suite.artifactDir}/dashboard-ready.png` });
          await expect
            .poll(() => board.evaluate((element) => element.scrollHeight > element.clientHeight))
            .toBe(true);
          const embeddedFrame = page
            .frames()
            .find((candidate) => candidate.parentFrame()?.url().includes(SANDBOX_HOST_PATH));
          if (!embeddedFrame) {
            throw new Error("Dashboard widget document is not mounted");
          }
          const localScroller = embeddedFrame.locator(".local-scroll");
          const localScrollerBox = await localScroller.boundingBox();
          const boardBox = await board.boundingBox();
          const frameBox = await frame.boundingBox();
          if (!localScrollerBox || !boardBox || !frameBox) {
            throw new Error("Dashboard scroll owner or widget frame is not visible");
          }

          await resetScroll(board);
          await page.mouse.move(
            localScrollerBox.x + localScrollerBox.width / 2,
            localScrollerBox.y + localScrollerBox.height / 2,
          );
          await page.mouse.wheel(0, 80);
          await expect.poll(() => scrollTop(localScroller)).toBeGreaterThan(0);
          expect(await scrollTop(board)).toBe(0);

          await embeddedFrame.evaluate(() => {
            document.body.dispatchEvent(
              new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 500 }),
            );
          });
          expect(await scrollTop(board)).toBe(0);

          await page.mouse.move(
            frameBox.x + frameBox.width / 2,
            Math.min(frameBox.y + frameBox.height / 2, boardBox.y + boardBox.height / 2),
          );
          await page.mouse.wheel(0, 500);
          await expect.poll(() => scrollTop(board)).toBeGreaterThan(0);

          await embeddedFrame.evaluate(() => {
            if (document.scrollingElement) {
              document.scrollingElement.scrollTop = 0;
            }
          });
          await resetScroll(board);
          const cdp = await context.newCDPSession(page);
          for (let attempt = 0; attempt < 4; attempt += 1) {
            const currentBoardBox = await board.boundingBox();
            const currentFrameBox = await frame.boundingBox();
            if (!currentBoardBox || !currentFrameBox) {
              throw new Error("Dashboard scroll owner or widget frame disappeared");
            }
            const touchX = currentFrameBox.x + currentFrameBox.width / 2;
            const touchStartY = Math.min(
              currentFrameBox.y + currentFrameBox.height - 24,
              currentBoardBox.y + currentBoardBox.height - 24,
            );
            const touchEndY = Math.max(
              currentFrameBox.y + 24,
              currentBoardBox.y + 24,
              touchStartY - 300,
            );
            await cdp.send("Input.dispatchTouchEvent", {
              type: "touchStart",
              touchPoints: [{ x: touchX, y: touchStartY }],
            });
            await cdp.send("Input.dispatchTouchEvent", {
              type: "touchMove",
              touchPoints: [{ x: touchX, y: touchEndY }],
            });
            await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
            const remaining = await scrollRemaining(board);
            if (remaining <= 1) {
              break;
            }
          }
          await expect.poll(() => scrollRemaining(board)).toBeLessThanOrEqual(1);
          const finalRowBox = await embeddedFrame.locator("#dashboard-final-row").boundingBox();
          const finalBoardBox = await board.boundingBox();
          if (!finalRowBox || !finalBoardBox) {
            throw new Error("Dashboard final row or scroll owner is not visible");
          }
          expect(finalRowBox.y + finalRowBox.height).toBeLessThanOrEqual(
            finalBoardBox.y + finalBoardBox.height + 1,
          );

          widgetDocument = buildWidgetDocument(
            "Cleanup controls",
            `<button style="position:fixed;top:24px;left:24px"
              onclick="this.textContent='Cleanup requested'">Run cleanup</button>`,
          );
          await gateway.setMethodResponse("board.get", {
            ...widgetSnapshot,
            revision: 2,
            widgets: [{ ...widgetSnapshot.widgets[0], revision: 2 }],
          });
          await gateway.emitGatewayEvent("board.changed", { sessionKey, widget: "long-dashboard" });
          const replacement = page.frameLocator(".board-widget__frame").frameLocator("iframe");
          const cleanup = replacement.getByRole("button", { name: "Run cleanup", exact: true });
          await cleanup.waitFor();
          expect(
            await replacement.locator("body").evaluate((body) => {
              if (!(body instanceof HTMLElement)) {
                throw new Error("Widget body is not an HTML element");
              }
              return Math.max(
                body.scrollHeight,
                body.offsetHeight,
                body.getBoundingClientRect().height,
              );
            }),
          ).toBe(0);
          await expectWidgetReady(board, frame);
          await cleanup.tap();
          await replacement
            .getByRole("button", { name: "Cleanup requested", exact: true })
            .waitFor();
          await page.screenshot({ path: `${suite.artifactDir}/dashboard-fixed-controls.png` });
        },
      );
    } finally {
      await closeServer(sandboxHost);
    }
  });

  it.each([true, false])(
    "keeps long auto-height touch widgets in the board scrollport without resizing fixed cards (touch=%s)",
    async (hasTouch) => {
      const sandboxHost = createSandboxHostHttpServer();
      const sandboxPort = await listenOnLoopback(sandboxHost);
      try {
        await suite.withPage(
          { hasTouch, serviceWorkers: "block", viewport: { width: 1376, height: 867 } },
          async ({ context, page }) => {
            const widgetUrl = `${suite.server.baseUrl}__widget/touch-grid`;
            await page.route(`${widgetUrl}*`, (route) =>
              route.fulfill({
                contentType: "text/html",
                body: buildWidgetDocument(
                  "Touch grid",
                  `<style>
              .section{height:168px;margin-bottom:12px;padding:16px;border:1px solid #466}
              footer{padding:24px;background:#a4ebcb;color:#123}</style>
              <main>${Array.from(
                { length: 10 },
                (_, i) =>
                  `<section class="section"><h2>Dashboard section ${i + 1}</h2>Ordinary content outside nested controls.</section>`,
              ).join(
                "",
              )}</main><footer id="grid-final">FINAL ROW — dashboard content is reachable.</footer>`,
                ),
              }),
            );
            const widget = {
              ...boardSnapshot.widgets[0],
              sizeW: 12,
              grantState: "none",
              frameUrl: widgetUrl,
              instanceId: "touch-grid-instance",
              viewTicket: "touch-grid-ticket",
              viewTicketTtlMs: 1_200_000,
              viewGeneration: "touch-grid-generation",
              sandboxUrl: SANDBOX_HOST_PATH,
              sandboxPort,
              sandboxOrigin: `http://127.0.0.1:${sandboxPort}`,
            };
            await installBoard(page, {
              methodResponses: {
                "board.get": {
                  ...boardSnapshot,
                  tabs: [boardSnapshot.tabs[0]],
                  widgets: [
                    { ...widget, heightMode: "auto" },
                    { ...widget, name: "fixed", heightMode: "fixed", sizeH: 4, position: 1 },
                    {
                      ...widget,
                      name: "second-auto",
                      title: "Second Auto",
                      heightMode: "auto",
                      position: 2,
                    },
                  ],
                },
              },
            });
            await rememberMainTab(page);
            await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey, "dashboard"));
            const board = page.locator(".board-session-surface openclaw-board-view");
            const frame = board.locator('[data-widget-name="status"] .board-widget__frame');
            await expectWidgetReady(board, frame);
            const document = page
              .frameLocator('[data-widget-name="status"] .board-widget__frame')
              .frameLocator("iframe");
            const root = document.locator("html");
            await document.locator("#grid-final").waitFor({ state: "attached" });
            await expect
              .poll(() =>
                frame.evaluate(
                  (node) => node.clientHeight - node.closest("openclaw-board-view")!.clientHeight,
                ),
              )
              .toBeGreaterThan(0);
            const remaining = () =>
              root.evaluate(() => {
                const scroller = window.document.scrollingElement!;
                return scroller.scrollHeight - scroller.clientHeight;
              });
            // Diagnostic inner-end positioning is not proof of native gesture handling.
            await root.evaluate(() => {
              const scroller = window.document.scrollingElement!;
              scroller.scrollTop = scroller.scrollHeight;
            });
            const initial = await takeControlUiScreenshotFrame(page, board, [board], {
              elements: [board],
              animations: "disabled",
            });
            await writeFile(
              `${suite.artifactDir}/${hasTouch ? "touch" : "mouse"}-grid-inner-end.png`,
              initial.elements[0]!.png,
            );
            expect(
              await page.evaluate(() => matchMedia("(hover: hover) and (pointer: fine)").matches),
            ).toBe(!hasTouch);
            expect(
              await board
                .locator('[data-widget-name="fixed"]')
                .evaluate((node) => node.getBoundingClientRect().height),
            ).toBe(260);
            if (!hasTouch) {
              expect(await remaining()).toBeGreaterThan(1);
              return;
            }
            await expect.poll(remaining).toBeLessThanOrEqual(1);
            const cdp = await context.newCDPSession(page);
            const final = document.locator("#grid-final");
            for (let swipe = 0; swipe < 16; swipe += 1) {
              const available = await board.boundingBox();
              const marker = await final.boundingBox();
              if (!available || !marker) {
                throw new Error("Touch grid or final marker disappeared");
              }
              if (marker.y + marker.height <= available.y + available.height) {
                break;
              }
              const x = available.x + available.width / 2;
              const y = available.y + available.height - 48;
              await cdp.send("Input.dispatchTouchEvent", {
                type: "touchStart",
                touchPoints: [{ x, y }],
              });
              await cdp.send("Input.dispatchTouchEvent", {
                type: "touchMove",
                touchPoints: [{ x, y: available.y + 64 }],
              });
              await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
            }
            await expect
              .poll(async () => {
                const available = await board.boundingBox();
                const marker = await final.boundingBox();
                return available && marker
                  ? marker.y + marker.height - available.y - available.height
                  : Infinity;
              })
              .toBeLessThanOrEqual(1);
            expect(await scrollTop(board)).toBeGreaterThan(0);
            expect(await remaining()).toBeLessThanOrEqual(1);
            const after = await takeControlUiScreenshotFrame(page, board, [board], {
              elements: [board],
              animations: "disabled",
            });
            await writeFile(
              `${suite.artifactDir}/touch-grid-final-row.png`,
              after.elements[0]!.png,
            );
            const autoCards = board.locator(
              '[data-widget-name="status"], [data-widget-name="second-auto"]',
            );
            const heights = () =>
              autoCards.evaluateAll((cards) =>
                cards.map((card) => card.getBoundingClientRect().height),
              );
            await expect.poll(async () => Math.min(...(await heights()))).toBeGreaterThan(1350);
            const originalHeights = await heights();
            const expectSeparated = async () => {
              const cards = await board
                .locator('[data-test-id="board-widget"]')
                .evaluateAll((nodes) =>
                  nodes.map((node) => {
                    const { top, bottom } = node.getBoundingClientRect();
                    return { top, bottom };
                  }),
                );
              expect(cards[1]!.top).toBeGreaterThanOrEqual(cards[0]!.bottom + 11);
              expect(cards[2]!.top).toBeGreaterThanOrEqual(cards[1]!.bottom + 11);
              expect(await heights()).toEqual(originalHeights);
            };
            for (const gesture of ["drag", "resize"]) {
              const handle = board.locator(
                `[data-widget-name="fixed"] .board-widget__${gesture}-handle`,
              );
              await handle.scrollIntoViewIfNeeded();
              const bounds = await handle.boundingBox();
              if (!bounds) {
                throw new Error("Gesture handle disappeared");
              }
              const point = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
              await cdp.send("Input.dispatchTouchEvent", {
                type: "touchStart",
                touchPoints: [point],
              });
              try {
                await expect.poll(() => board.locator(".board-widget--dragging").count()).toBe(1);
                const preview = await takeControlUiScreenshotFrame(page, board, [board], {
                  elements: [board],
                  animations: "disabled",
                });
                await writeFile(
                  `${suite.artifactDir}/touch-gesture-${gesture}.png`,
                  preview.elements[0]!.png,
                );
                await expectSeparated();
                await cdp.send("Input.dispatchTouchEvent", {
                  type: "touchMove",
                  touchPoints: [{ x: point.x, y: point.y + (gesture === "resize" ? 68 : 8) }],
                });
                if (gesture === "resize") {
                  await expect
                    .poll(() =>
                      board
                        .locator(".board-widget--dragging")
                        .evaluate((card) => getComputedStyle(card).height),
                    )
                    .toBe("328px");
                }
                await expectSeparated();
              } finally {
                await cdp.send("Input.dispatchTouchEvent", {
                  type: "touchCancel",
                  touchPoints: [],
                });
              }
              await expect.poll(() => board.locator(".board-widget--dragging").count()).toBe(0);
              await expectSeparated();
            }
          },
        );
      } finally {
        await closeServer(sandboxHost);
      }
    },
  );

  it("expands dashboard and restores split without replacing its iframe", async () => {
    await suite.withPage({ serviceWorkers: "block" }, async ({ page }) => {
      await page.setViewportSize({ width: 2200, height: 850 });
      const widgetUrl = `${suite.server.baseUrl}__widget/seamless-dashboard`;
      await page.route(widgetUrl, (route) =>
        route.fulfill({
          contentType: "text/html",
          body: buildWidgetDocument(
            "Release overview",
            `<style>body{min-height:100vh;background:#e8f0ee;color:#193e35}main{padding:32px}h1{font-size:48px}</style>
            <main><p>RELEASE OVERVIEW</p><h1>Everything in view.</h1><p>One dashboard, one uninterrupted canvas.</p>
            <input aria-label="Release note" placeholder="Release note"></main>`,
          ),
        }),
      );
      const singleWidget = {
        ...boardSnapshot,
        tabs: [boardSnapshot.tabs[0]],
        widgets: [
          { ...boardSnapshot.widgets[0], sizeW: 12, grantState: "none", frameUrl: widgetUrl },
        ],
      };
      const gateway = await installMockGateway(page, {
        sessionKey,
        featureMethods: ["board.get"],
        historyMessages: Array.from({ length: 24 }, (_, index) => ({
          role: index % 2 ? "assistant" : "user",
          content: `Release checkpoint ${index + 1}`,
          __openclaw: { id: `checkpoint-${index}`, seq: index + 1 },
        })),
        methodResponses: { "board.get": singleWidget },
      });
      await rememberMainTab(page);
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey, "dashboard"));
      await gateway.waitForRequest("board.get");

      await page.locator(".board-session-surface").waitFor();
      await expect.poll(() => page.locator(".sidebar-region--expanded").count()).toBe(0);
      await page.locator(".chat-thread").waitFor();
      const widget = page.locator('[data-widget-name="status"]');
      const frame = widget.locator("iframe");
      const note = page.frameLocator('[data-widget-name="status"] iframe').getByRole("textbox");
      await note.fill("Keep this draft");
      const frameHandle = await frame.elementHandle();
      // Side dashboards keep their card chrome; a main dashboard remains a page.
      expect(await widget.evaluate((element) => getComputedStyle(element).borderTopWidth)).toBe(
        "1px",
      );
      const frameInsets = () =>
        frame.evaluate((element) => {
          const board = element.closest("openclaw-board-view")!;
          const outer = board.getBoundingClientRect();
          const inner = element.getBoundingClientRect();
          return {
            left: inner.left - outer.left,
            right: outer.right - inner.right,
            top: inner.top - outer.top,
            bottom: outer.bottom - inner.bottom,
          };
        });
      const marks = page.locator(".chat-position-rail__marks");
      await marks.waitFor();
      await focusChatSidePanel(page);
      await expect.poll(() => page.locator(".sidebar-region--expanded").count()).toBe(1);
      await expect.poll(() => page.locator(".chat-thread").isHidden()).toBe(true);
      await page.mouse.move(0, 0);
      await page.screenshot({
        path: `${suite.artifactDir}/single-widget-focused.png`,
        animations: "disabled",
      });
      expect(await marks.isVisible()).toBe(false);
      await expect.poll(frameInsets).toEqual({ left: 12, right: 12, top: 12, bottom: 12 });
      expect(await widget.evaluate((element) => getComputedStyle(element).borderTopWidth)).toBe(
        "0px",
      );
      expect(await widget.evaluate((element) => getComputedStyle(element).borderRadius)).toBe(
        "0px",
      );
      await selectChatLayoutAction(page, "Restore split");
      await expect.poll(() => page.locator(".sidebar-region--expanded").count()).toBe(0);
      await page.locator('.sidebar-region__primary[data-region="main"] .chat-thread').waitFor();
      await page.locator('[data-panel-slot="dashboard"][data-region="side"]').waitFor();
      await marks.waitFor();
      // Side cards scroll as the widget reports new content height.
      await expect.poll(frameInsets).toMatchObject({ left: 29, right: 29, top: 25 });
      expect(await widget.evaluate((element) => getComputedStyle(element).borderTopWidth)).toBe(
        "1px",
      );
      expect(await frame.evaluate((element, previous) => element === previous, frameHandle)).toBe(
        true,
      );
      expect(await note.inputValue()).toBe("Keep this draft");
      await selectChatLayoutAction(page, "Focus");
      await frame.waitFor({ state: "visible" });
      await expect.poll(frameInsets).toEqual({ left: 12, right: 12, top: 12, bottom: 12 });
      await gateway.setMethodResponse("board.get", {
        ...singleWidget,
        revision: 2,
        widgets: [...singleWidget.widgets, boardSnapshot.widgets[1]],
      });
      await gateway.emitGatewayEvent("board.changed", { sessionKey });
      await expect.poll(() => page.locator(".board-widget").count()).toBe(2);
      expect(await widget.evaluate((element) => getComputedStyle(element).borderTopWidth)).toBe(
        "1px",
      );
      expect((await frameInsets()).left).toBeGreaterThan(0);
      expect(await note.inputValue()).toBe("Keep this draft");
    });
  });

  it("keeps ambiguity candidates inside the focused dashboard namespace", async () => {
    await suite.withPage({ serviceWorkers: "block" }, async ({ page }) => {
      const secondKey = "agent:main:dashboard:12345678-aaaa-cdef-1234-567890abcdef";
      const gateway = await installMockGateway(page, {
        featureMethods: ["board.get"],
        methodResponses: {
          "sessions.resolve": {
            ok: false,
            candidates: [
              {
                key: sessionKey,
                agentId: "main",
                displayName: sessionRow.displayName,
                boardFace: sessionRow.boardFace,
              },
              {
                key: secondKey,
                agentId: "main",
                displayName: "Deploy monitor beta",
                boardFace: sessionRow.boardFace,
              },
            ],
          },
        },
      });

      await openFocusFromDashboards(page, initialFocusPath);
      const links = page.getByRole("link");
      await expect.poll(() => links.count()).toBe(2);
      for (const link of await links.all()) {
        expect(new URL((await link.getAttribute("href")) ?? "", page.url()).pathname).toMatch(
          /^\/focus\/dashboard\/main\//u,
        );
      }
      expect(await gateway.getRequests("sessions.resolve")).toHaveLength(1);
      expect(await gateway.getRequests("sessions.describe")).toHaveLength(0);
      expect(await gateway.getRequests("board.get")).toHaveLength(0);
      expect(await page.locator("openclaw-board-document").count()).toBe(0);
      await closeFocusedView(page, "Close dashboard");
    });
  });

  it("restores the opened dashboard choice only on Back from the dashboard", async () => {
    await suite.withPage({ serviceWorkers: "block" }, async ({ page }) => {
      const violet = {
        key: "agent:main:dashboard:12345678-bbbb-cdef-8123-567890abcdef",
        agentId: "main",
        displayName: "Violet review desk",
        boardFace: "dashboard",
      };
      const ambiguity = { ok: false, candidates: [resolvedSession, violet] };
      const gateway = await installBoard(page, {
        methodResponses: {
          "sessions.resolve": ambiguity,
          "sessions.describe": { session: { ...violet, kind: "direct", updatedAt: 1 } },
          "board.get": { ...boardSnapshot, sessionKey: violet.key, widgets: [] },
        },
      });
      await openFocusFromDashboards(page, initialFocusPath);
      const amberLink = page.getByRole("link", { name: sessionRow.displayName });
      const violetLink = page.getByRole("link", { name: violet.displayName });
      const close = page.getByRole("button", { name: "Close dashboard", exact: true });
      await violetLink.waitFor();
      await page.keyboard.press("Tab");
      await expect
        .poll(() => amberLink.evaluate((link) => document.activeElement === link))
        .toBe(true);
      await page.keyboard.press("Tab");
      await gateway.setMethodResponse("sessions.resolve", { ...violet, ok: true });
      await page.keyboard.press("Enter");
      await page.locator("openclaw-board-document").waitFor();
      expect((await gateway.waitForRequest("board.get")).params).toMatchObject({
        sessionKey: violet.key,
      });

      await gateway.setMethodResponse("sessions.resolve", ambiguity);
      await page.goBack();
      await page.waitForURL(`${suite.server.baseUrl}${initialFocusPath}`);
      await violetLink.waitFor();
      await expect
        .poll(() => violetLink.evaluate((link) => document.activeElement === link))
        .toBe(true);
      await page.keyboard.press("Tab");
      expect(await close.evaluate((button) => document.activeElement === button)).toBe(true);

      await page.reload();
      await violetLink.waitFor();
      expect(await violetLink.evaluate((link) => document.activeElement === link)).toBe(false);
      await closeFocusedView(page, "Close dashboard");
      await page.goForward();
      await violetLink.waitFor();
      expect(await violetLink.evaluate((link) => document.activeElement === link)).toBe(false);
      await page.goto(`${suite.server.baseUrl}dashboards`);
      await page.locator("openclaw-app-shell").waitFor();
      await page.goBack();
      await violetLink.waitFor();
      expect(await violetLink.evaluate((link) => document.activeElement === link)).toBe(false);
    });
  });

  it("shows full choice names and keeps the bounded chooser and its exit reachable on a phone", async () => {
    await suite.withPage(
      { serviceWorkers: "block", viewport: { width: 390, height: 844 }, hasTouch: true },
      async ({ page }) => {
        const candidates = Array.from({ length: 10 }, (_, index) => ({
          key: `agent:main:dashboard:12345678-${index}123-4567-89ab-0123456789ab`,
          agentId: "main",
          displayName: `November team planning notes and cross-platform milestones for the next scheduled release — Dashboard ${index + 1}`,
          boardFace: "dashboard",
        }));
        const gateway = await installMockGateway(page, {
          featureMethods: ["board.get"],
          methodResponses: { "sessions.resolve": { ok: false, candidates } },
        });
        await openFocusFromDashboards(page, initialFocusPath);
        const exit = page.getByRole("button", { name: "Close dashboard", exact: true });
        await exit.waitFor();
        const choices = page.getByRole("list");
        const links = choices.getByRole("link");
        expect(await choices.getByRole("listitem").count()).toBe(10);
        const assertReadableChoice = async (choice: Locator, name: string) => {
          expect(await choice.textContent()).toBe(name);
          const layout = await choice.evaluate((link) => {
            const text = link.firstChild;
            if (!(text instanceof Text)) {
              throw new Error("Expected the dashboard name as visible link text");
            }
            const range = new Range();
            range.setStart(text, text.length - 2);
            range.setEnd(text, text.length);
            const { left, right, top, bottom } = range.getBoundingClientRect();
            const linkBounds = link.getBoundingClientRect();
            return {
              unclipped: left >= linkBounds.left && right <= linkBounds.right,
              hittable: link.contains(
                document.elementFromPoint((left + right) / 2, (top + bottom) / 2),
              ),
              height: linkBounds.height,
            };
          });
          expect(layout).toMatchObject({ unclipped: true, hittable: true });
          expect(layout.height).toBeGreaterThanOrEqual(44);
        };
        const exitCenter = () =>
          exit.evaluate((button) => {
            const bounds = button.getBoundingClientRect();
            const x = bounds.left + bounds.width / 2;
            const y = bounds.top + bounds.height / 2;
            return {
              x,
              y,
              height: bounds.height,
              hittable: button.contains(document.elementFromPoint(x, y)),
            };
          });
        expect((await exitCenter()).hittable).toBe(true);
        await assertReadableChoice(links.first(), candidates[0]!.displayName);
        expect(await scrollTop(choices)).toBe(0);
        for (const link of await links.all()) {
          await page.keyboard.press("Tab");
          expect(await link.evaluate((choice) => document.activeElement === choice)).toBe(true);
        }
        await assertReadableChoice(links.last(), candidates[9]!.displayName);
        expect(await scrollTop(choices)).toBeGreaterThan(0);
        const center = await exitCenter();
        expect(center.hittable).toBe(true);
        expect(center.height).toBeGreaterThanOrEqual(44);
        expect(await gateway.getRequests("board.get")).toHaveLength(0);
        await page.touchscreen.tap(center.x, center.y);
        await page.waitForURL(`${suite.server.baseUrl}dashboards`);
      },
    );
  });

  it("shows a clear outcome when the requested session does not exist", async () => {
    await suite.withPage({ serviceWorkers: "block" }, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        featureMethods: ["board.get"],
        methodResponses: { "sessions.resolve": { ok: false } },
      });

      await openFocusFromDashboards(page, initialFocusPath);
      await page.getByText("This session could not be found.", { exact: true }).waitFor();
      expect(await page.locator("openclaw-app-shell").count()).toBe(0);
      expect(await page.locator("openclaw-board-document").count()).toBe(0);
      expect(await gateway.getRequests("board.get")).toHaveLength(0);
      await closeFocusedView(page, "Close dashboard");
    });
  });

  it("escapes a focused dashboard route-resolution failure", async () => {
    await suite.withPage({ serviceWorkers: "block" }, async ({ page }) => {
      await installMockGateway(page, {
        methodResponses: {
          "sessions.resolve": {
            __mockError: { code: "UNAVAILABLE", message: "session routing is unavailable" },
          },
        },
      });

      await openFocusFromDashboards(page, initialFocusPath);
      const alert = page.getByRole("alert");
      await alert.waitFor();
      await expect.poll(() => alert.textContent()).toContain("session routing is unavailable");
      expect(await page.locator("openclaw-app-shell").count()).toBe(0);
      await closeFocusedView(page, "Close dashboard");
    });
  });

  it("shows an actionable error when the initial board load fails", async () => {
    await suite.withPage({ serviceWorkers: "block" }, async ({ page }) => {
      const gateway = await installBoard(page, {
        methodResponses: {
          "board.get": {
            __mockError: { code: "UNAVAILABLE", message: "dashboard storage is unavailable" },
          },
        },
      });

      await openFocusFromDashboards(page, initialFocusPath);
      await gateway.waitForRequest("board.get");
      const alert = page.getByRole("alert");
      await alert.waitFor();
      await expect.poll(() => alert.textContent()).toContain("dashboard storage is unavailable");
      await expect.poll(() => alert.textContent()).toContain("try again");
      await closeFocusedView(page, "Close dashboard");
    });
  });
});
