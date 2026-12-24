import { expect, it } from "vitest";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import {
  controlUiBundledSettingsStorageKey,
  controlUiSessionUrl,
  defaultControlUiFeatureMethods,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { chatSessionListResponse } from "./chat-flow.test-support.ts";
import { activateChatHeaderPanelAction } from "./chat-side-panel.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Chat Desktop Disconnect focus" });
const sessionKey = "agent:main:calibration-desktop";
const devices = ["amber", "violet"].map((name) => ({
  id: "node:calibration-" + name,
  label: "Calibration display " + name,
  type: "node",
  status: "available",
  desktop: true,
}));
const violet = devices[1]!;
const expectedObserve = { source: { kind: "node", nodeId: "calibration-violet" }, control: false };

suite.define(() => {
  it.each([
    { width: 390, height: 844, touch: true, after: "reconnect" },
    { width: 1440, height: 900, touch: false, after: "reconnect" },
    { width: 1440, height: 900, touch: false, after: "keep tab focus" },
    { width: 390, height: 844, touch: true, after: "leave pane" },
  ])(
    "lands on $after after Desktop Disconnect at $width",
    async ({ width, height, touch, after }) => {
      await suite.withPage(
        {
          viewport: { width, height },
          isMobile: touch,
          hasTouch: touch,
          locale: "en-US",
          reducedMotion: "reduce",
          colorScheme: "dark",
        },
        async ({ context, page }) => {
          const origin = new URL(suite.server.baseUrl).origin;
          await context.route("**/*", (route) =>
            new URL(route.request().url()).origin === origin ? route.fallback() : route.abort(),
          );
          await page.addInitScript(
            ({ key, storageKey }) => {
              localStorage.setItem(
                storageKey,
                JSON.stringify({
                  sessionKey: key,
                  sidebarSessionLayouts: {
                    [key]: { columns: [], resourceAutoOpenDismissed: true },
                  },
                }),
              );
            },
            {
              key: sessionKey,
              storageKey: controlUiBundledSettingsStorageKey(suite.server.baseUrl),
            },
          );
          const row = {
            key: sessionKey,
            kind: "direct",
            sessionId: "calibration-session-fixture",
            label: "Violet calibration session",
            updatedAt: 1,
            placement: { state: "active", environmentId: violet.id },
          };
          const gateway = await installMockGateway(page, {
            sessionKey,
            featureMethods: [
              ...defaultControlUiFeatureMethods,
              "desktop.observe",
              "environments.status",
            ],
            deferredMethods: ["desktop.observe"],
            methodResponses: {
              "sessions.list": chatSessionListResponse([row]),
              "sessions.describe": { session: row },
              "environments.list": { environments: devices },
              "environments.status": {
                cases: devices.map((device) => ({
                  match: { environmentId: device.id },
                  response: device,
                })),
              },
            },
          });
          await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
          await waitForControlUiGatewayReady(page);
          await activateChatHeaderPanelAction(page, "Desktop");
          const panel = page.locator('[data-panel-slot="desktop"] openclaw-desktop-panel');
          await panel.waitFor({ state: "attached" });
          await panel.evaluate((element) => {
            const desktop = element as HTMLElementTagNameMap["openclaw-desktop-panel"];
            desktop.desktopClientFactory = () => ({
              async connect(options) {
                if (!options.viewOnly || options.wsUrl !== "/fixture-view/violet") {
                  throw new Error("Unexpected Desktop transport request");
                }
                const frame = document.createElement("div");
                frame.dataset.fixtureView = "violet";
                options.target.replaceChildren(frame);
                options.onConnect?.();
                return {
                  disconnect: () => frame.remove(),
                  setPresented: () => true,
                  disableInput() {},
                  sendBackspace() {
                    throw new Error("Unexpected viewer input");
                  },
                  sendKeyboardEvent() {
                    throw new Error("Unexpected viewer input");
                  },
                  sendText() {
                    throw new Error("Unexpected viewer input");
                  },
                  setSizingMode() {},
                };
              },
            });
          });
          expect((await gateway.waitForRequest("desktop.observe")).params).toEqual(expectedObserve);
          await gateway.resolveDeferred("desktop.observe", {
            transport: "rfb",
            wsPath: "/fixture-view/violet",
            expiresAtMs: 60_000,
            control: false,
          });
          const rendered = panel.locator('[data-fixture-view="violet"]');
          await rendered.waitFor({ state: "attached" });
          const actions = panel.getByRole("button", { name: "Desktop actions", exact: true });
          if (touch) {
            await actions.tap();
          } else {
            await actions.press("Enter");
          }
          const disconnect = page.getByRole("menuitem", { name: "Disconnect", exact: true });
          await disconnect.waitFor();
          if (!touch) {
            await page.waitForFunction(() =>
              document.activeElement?.closest('.desktop-rail__menu[data-phase="open"]'),
            );
            for (
              let step = 0;
              step < 10 && !(await disconnect.evaluate((el) => document.activeElement === el));
              step++
            ) {
              await page.keyboard.press("ArrowDown");
            }
            expect(await disconnect.evaluate((el) => document.activeElement === el)).toBe(true);
          }

          const tab = page.getByRole("tab", { name: "Desktop", exact: true });
          if (after === "keep tab focus") {
            await tab.evaluate((element) => {
              document.addEventListener("menu-select", () => (element as HTMLElement).focus(), {
                once: true,
              });
            });
          } else if (after === "leave pane") {
            const close = page
              .locator(".chat-mobile-host__header")
              .getByRole("button", { name: "Close", exact: true });
            await close.evaluate((element) => {
              document.addEventListener(
                "menu-select",
                () => {
                  document.addEventListener("focusin", (event) => {
                    if (
                      event.target instanceof HTMLButtonElement &&
                      event.target.textContent?.trim() === "Reconnect"
                    ) {
                      document.body.dataset.focusedRetiredDesktop = "true";
                    }
                  });
                  (element as HTMLElement).click();
                },
                { once: true },
              );
            });
          }
          if (touch) {
            await disconnect.tap();
          } else {
            await page.keyboard.press("Enter");
          }
          await rendered.waitFor({ state: "detached" });
          const reconnect = panel.getByRole("button", { name: "Reconnect", exact: true });
          if (after === "leave pane") {
            await reconnect.waitFor({ state: "hidden" });
            expect(
              await page.locator("body").getAttribute("data-focused-retired-desktop"),
            ).toBeNull();
          } else {
            await reconnect.waitFor();
            expect(
              await (after === "reconnect" ? reconnect : tab).evaluate(
                (el) => document.activeElement === el,
              ),
            ).toBe(true);
          }
          expect(await gateway.getRequests("desktop.observe")).toHaveLength(1);
        },
      );
    },
  );
});
