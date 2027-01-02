import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Locator, Page } from "playwright";
import { expect as expectBrowser } from "playwright/test";
import { expect, it } from "vitest";
import { CONTROL_UI_BOOTSTRAP_CONFIG_PATH } from "../../../src/gateway/control-ui-bootstrap-contract.js";
import type { DesktopClient } from "../components/desktop/desktop-client.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import {
  controlUiBundledSettingsStorageKey,
  controlUiSessionUrl,
  createControlUiMockBootstrapConfig,
  createControlUiMockGatewayInitScript,
  installMockGateway,
  type ControlUiMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { readMiddleTruncation } from "../test-helpers/middle-truncation.ts";
import {
  chatSessionListResponse,
  copiedViaExec,
  installPlainHttpClipboardCapture,
} from "./chat-flow.test-support.ts";
import {
  activateChatHeaderPanelAction,
  openChatSidePanelType,
} from "./chat-side-panel.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import {
  createRfbClipboardProvide,
  createRfbCursor,
  createRfbRawFrame,
  installScriptedRfbServer,
} from "./desktop-rfb-test-support.ts";
import { canvasPixel } from "./panel-fixtures.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "desktop document mode",
  startServerBeforeBrowser: true,
  unavailableMessage: (executablePath) =>
    `Playwright Chromium is not installed or cannot start at ${executablePath}. Run \`pnpm --dir ui exec playwright install --with-deps chromium\`.`,
});

const desktopContextOptions = { locale: "en-US", serviceWorkers: "block" } as const;

const button = (root: Page | Locator, name: string) =>
  root.getByRole("button", { name, exact: true });
const exactText = (root: Page | Locator, name: string) => root.getByText(name, { exact: true });
const remoteView = (panel: Locator) => panel.locator("[data-test-remote-desktop='true']");
const unavailable = "This desktop is unavailable. Try again when the device is ready.";
const observe = (token: string, control = false) => ({
  transport: "rfb",
  wsPath: `/desktop/observe?token=${token}`,
  expiresAtMs: 60_000,
  control,
});
const activeLabel = (panel: Locator) =>
  panel.evaluate((element) =>
    (element.getRootNode() as Document | ShadowRoot).activeElement?.getAttribute("aria-label"),
  );
type GatewayWindow = Window & { openclawControlUiE2eGateway?: ControlUiMockGateway };
type Gateway = Awaited<ReturnType<typeof installMockGateway>>;
type DesktopHost = HTMLElement & {
  desktopClientFactory: () => Pick<DesktopClient, "connect">;
  desktopClipboardChanged?: () => void;
};
const makeEnvironment = (id: string) => ({
  id,
  type: id === "gateway" ? "local" : id.startsWith("node:") ? "node" : "worker",
  status: "available",
  desktop: true,
});
const gatewayEnvironment = makeEnvironment("gateway");
const desktopMethods = ["desktop.observe", "environments.list", "environments.status"];
const source = (id: string) =>
  id === "gateway"
    ? { kind: "host" }
    : id.startsWith("node:")
      ? { kind: "node", nodeId: id.slice(5) }
      : { kind: "environment", environmentId: id };
const sessionRow = <T extends Record<string, unknown>>(key: string, fields: T, updatedAt = 1) => ({
  key,
  kind: "direct",
  updatedAt,
  ...fields,
});
async function expectObserve(gateway: Gateway, id: string, control = false, after = 0) {
  expect((await gateway.waitForRequest("desktop.observe", { after })).params).toEqual({
    source: source(id),
    control,
  });
}
async function expectRequests(gateway: Gateway, counts: Record<string, number>) {
  for (const [method, count] of Object.entries(counts)) {
    expect(await gateway.getRequests(method)).toHaveLength(count);
  }
}

async function installDesktopClientFake(panel: Locator) {
  await panel.evaluate((element) => {
    (element as DesktopHost).desktopClientFactory = () => ({
      async connect(options) {
        element.dataset.viewOnly = String(options.viewOnly);
        element.dataset.scaleViewport = String(options.sizingMode !== "actual");
        const remote = document.createElement("div");
        remote.dataset.testRemoteDesktop = "true";
        remote.textContent = "Remote desktop";
        remote.style.cssText =
          "display:grid;place-items:center;width:100%;height:100%;color:#e8edf5;background:linear-gradient(145deg,#26364d,#111823);font:600 18px system-ui";
        options.target.replaceChildren(remote);
        (element as DesktopHost).desktopClipboardChanged = options.onClipboardChange;
        options.onConnect?.();
        return {
          get clipboardText() {
            return options.viewOnly ? undefined : element.dataset.clipboardText;
          },
          setPresented: () => true,
          disableInput() {
            element.dataset.viewOnly = "true";
          },
          disconnect: () => remote.remove(),
          sendKeyboardEvent(event) {
            element.dataset.lastKeyboardEvent = `${event.type}:${event.key}`;
          },
          sendText(text) {
            element.dataset.lastKeyboardText = text;
          },
          sendBackspace() {
            element.dataset.lastKeyboardText = "Backspace";
          },
          setSizingMode(mode) {
            element.dataset.scaleViewport = String(mode !== "actual");
          },
        };
      },
    });
  });
}

type DesktopOptions = {
  desktopObserve?: unknown;
  session?: unknown;
  inventoryMethod?: "environments.list" | "environments.status";
  environments?: Array<{ id: string } & Record<string, unknown>>;
};
async function startDesktopDocument(page: Page, route: string, options: DesktopOptions = {}) {
  const {
    desktopObserve = observe("document"),
    session: describedSession,
    inventoryMethod = route === "focus/desktop" ? "environments.list" : "environments.status",
  } = options;
  await page.setViewportSize({ width: 390, height: 844 });
  const gateway = await installMockGateway(page, {
    deferredMethods: [inventoryMethod],
    featureMethods: [...desktopMethods, "openclaw.setup.detect"],
    methodResponses: {
      "desktop.observe": desktopObserve,
      ...(describedSession === undefined
        ? {}
        : { "sessions.describe": { session: describedSession } }),
      "openclaw.setup.detect": {
        candidates: [],
        manualProviders: [],
        workspace: "/tmp/openclaw-desktop-document",
        setupComplete: false,
      },
    },
  });
  await page.goto(`${suite.server.baseUrl}${route}`);
  const panel = page.locator("openclaw-desktop-panel");
  await panel.waitFor({ state: "attached" });
  const inventoryRequest = await gateway.waitForRequest(inventoryMethod);
  return { gateway, panel, inventoryMethod, inventoryRequest };
}

async function openDesktopDocument(
  page: Page,
  route: string,
  { environments = [gatewayEnvironment], ...options }: DesktopOptions = {},
) {
  const document = await startDesktopDocument(page, route, options);
  await installDesktopClientFake(document.panel);
  await document.gateway.setMethodResponse("environments.list", { environments });
  if (document.inventoryMethod === "environments.status") {
    const params = document.inventoryRequest.params;
    const environmentId =
      params && typeof params === "object" && "environmentId" in params
        ? params.environmentId
        : undefined;
    expect(environmentId, "targeted environment status request").toBeTypeOf("string");
    const environment = environments.find((entry) => entry.id === environmentId);
    if (environment) {
      await document.gateway.setMethodResponse("environments.status", environment);
      await document.gateway.resolveDeferred("environments.status", environment);
    } else {
      await document.gateway.rejectDeferred("environments.status", {
        code: "INVALID_REQUEST",
        message: "unknown environmentId",
      });
    }
  } else {
    await document.gateway.resolveDeferred("environments.list", { environments });
  }
  return document;
}

suite.define(() => {
  it("paints the session desktop without waiting for global inventory", async () => {
    await suite.withPage(desktopContextOptions, async ({ page }) => {
      const sessionKey = "agent:main:targeted-desktop";
      const targetEnvironment = makeEnvironment("worker-targeted");
      const gateway = await installMockGateway(page, {
        sessionKey,
        deferredMethods: ["environments.list", "environments.status"],
        featureMethods: desktopMethods,
        methodResponses: {
          "sessions.describe": {
            session: sessionRow(sessionKey, {
              placement: { state: "active", environmentId: targetEnvironment.id },
            }),
          },
          "desktop.observe": observe("targeted", false),
        },
      });
      await page.goto(
        `${suite.server.baseUrl}focus/desktop/session/${encodeURIComponent(sessionKey)}`,
      );
      const panel = page.locator("openclaw-desktop-panel");
      await panel.waitFor({ state: "attached" });
      const rfb = await installScriptedRfbServer(page);
      const status = await gateway.waitForRequest("environments.status");
      expect(status.params).toEqual({ environmentId: targetEnvironment.id });
      await expectRequests(gateway, { "sessions.describe": 1, "environments.list": 0 });
      await gateway.resolveDeferred("environments.status", targetEnvironment);
      await expect.poll(rfb.events).toEqual(["authenticated:1"]);
      await rfb.send([createRfbRawFrame()]);
      await expect
        .poll(() =>
          panel.evaluate((element) => {
            const canvas = element.querySelector<HTMLCanvasElement>("canvas");
            return [...(canvas?.getContext("2d")?.getImageData(0, 0, 1, 1).data ?? [])].join(",");
          }),
        )
        .toBe("24,180,160,255");
      expect(await gateway.getRequests("environments.list")).toHaveLength(0);

      for (let index = 0; index < 32; index += 1) {
        await gateway.emitGatewayEvent("sessions.changed", { sessionKey, phase: "message" });
      }
      await expectRequests(gateway, { "sessions.describe": 1, "desktop.observe": 1 });
      expect(await rfb.events()).toEqual(["authenticated:1"]);

      const replacement = makeEnvironment("worker-replacement");
      await gateway.setMethodResponse("environments.status", replacement);
      await gateway.deferNext("sessions.describe");
      await gateway.emitGatewayEvent("sessions.changed", { sessionKey, reason: "placement" });
      await gateway.waitForRequest("sessions.describe", { after: 1 });
      for (let index = 0; index < 32; index += 1) {
        await gateway.emitGatewayEvent("sessions.changed", { sessionKey, phase: "message" });
      }
      await expectRequests(gateway, { "sessions.describe": 2, "desktop.observe": 1 });
      await gateway.resolveDeferred("sessions.describe", {
        session: { key: sessionKey, placement: { state: "active", environmentId: replacement.id } },
      });
      await expectObserve(gateway, replacement.id, false, 1);
      await expect.poll(async () => (await rfb.events()).includes("authenticated:2")).toBe(true);
      await gateway.setMethodResponse("environments.status", targetEnvironment);
      await gateway.emitGatewayEvent("sessions.changed", { sessionKey, phase: "start" });
      await expectObserve(gateway, targetEnvironment.id, false, 2);
      expect(await gateway.getRequests("environments.list")).toHaveLength(0);
    });
  });

  it.each(["active", "starting", "offline"])(
    "opens the %s chat session desktop and follows an explicit pop-out selection",
    async (initialState) => {
      await suite.withPage(desktopContextOptions, async ({ context, page }) => {
        const sessionKey = "agent:main:cloud-desktop";
        await page.addInitScript(
          ({ key, sessionKey: scopedSessionKey }) => {
            localStorage.setItem(
              key,
              JSON.stringify({
                sessionKey: scopedSessionKey,
                sidebarSessionLayouts: {
                  [scopedSessionKey]: { columns: [], resourceAutoOpenDismissed: true },
                },
              }),
            );
          },
          { key: controlUiBundledSettingsStorageKey(suite.server.baseUrl), sessionKey },
        );
        const session = sessionRow(sessionKey, {
          sessionId: "cloud-desktop-session",
          label: "Cloud desktop session",
          placement: {
            state: initialState === "offline" ? "active" : initialState,
            environmentId: "worker-cloud",
            ...(initialState === "offline"
              ? { runner: { kind: "device", status: "offline", deviceId: "workstation" } }
              : {}),
          },
        });
        const gateway = await installMockGateway(page, {
          sessionKey,
          deferredMethods: ["environments.status"],
          featureMethods: desktopMethods,
          methodResponses: {
            "sessions.list": chatSessionListResponse([session]),
            "desktop.observe": observe("chat-session", false),
          },
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
        await waitForControlUiGatewayReady(page);
        if (initialState !== "active") {
          await openChatSidePanelType(page, "Desktop");
        } else {
          await activateChatHeaderPanelAction(page, "Desktop");
        }
        const panel = page.locator("openclaw-desktop-panel");
        await panel.waitFor({ state: "attached" });
        await installDesktopClientFake(panel);
        const sessionEnvironment = makeEnvironment(
          initialState === "offline" ? "node:workstation" : "worker-cloud",
        );
        const inventory = {
          environments: [
            gatewayEnvironment,
            sessionEnvironment,
            makeEnvironment("node:maintenance"),
          ],
        };
        await gateway.setMethodResponse("environments.list", inventory);
        await gateway.setMethodResponse("environments.status", {
          cases: inventory.environments.map((environment) => ({
            match: { environmentId: environment.id },
            response: environment,
          })),
        });
        if (initialState !== "active") {
          await exactText(panel, unavailable).waitFor();
          await button(panel, "Retry").waitFor();
          await expectRequests(gateway, { "environments.status": 0, "desktop.observe": 0 });
          await gateway.setSessionsListResponse(
            chatSessionListResponse([
              {
                ...session,
                placement: {
                  state: "active",
                  environmentId: "worker-cloud",
                  ...(initialState === "offline"
                    ? { runner: { kind: "device", deviceId: "workstation", status: "available" } }
                    : {}),
                },
              },
            ]),
          );
          await gateway.emitGatewayEvent("sessions.changed", { sessionKey });
        }

        const target = await gateway.waitForRequest("environments.status");
        expect(target.params).toEqual({ environmentId: sessionEnvironment.id });
        expect(await gateway.getRequests("environments.list")).toHaveLength(
          initialState === "offline" ? 1 : 0,
        );
        expect(await exactText(panel, "Desktop sources").count()).toBe(0);
        await gateway.resolveDeferred("environments.status", sessionEnvironment);
        await expectObserve(gateway, sessionEnvironment.id);
        await remoteView(panel).waitFor();
        const popout = panel.getByRole("link", { name: "Open desktop in new window", exact: true });
        expect(await popout.getAttribute("href")).toBe(
          `/focus/desktop/session/${encodeURIComponent(sessionKey)}`,
        );

        await page.evaluate(() => {
          window.dispatchEvent(
            new CustomEvent("openclaw:desktop-toggle", {
              detail: { open: true, environmentId: "node:maintenance" },
            }),
          );
        });
        await expectObserve(gateway, "node:maintenance", false, 1);
        await remoteView(panel).waitFor();
        const controlResponse = observe("manual-selection", true);
        await gateway.setMethodResponse("desktop.observe", controlResponse);
        await panel
          .locator(".desktop-connection-rail")
          .getByRole("button", { name: "Take control", exact: true })
          .click();
        await expectObserve(gateway, "node:maintenance", true, 2);
        await expect.poll(() => panel.getAttribute("data-view-only")).toBe("false");
        const focusPath = "/focus/desktop/control/source/node%3Amaintenance";
        await expect.poll(() => popout.getAttribute("href")).toBe(focusPath);

        const selectedDesktop = await remoteView(panel).elementHandle();
        const hrefChanges = await popout.evaluateHandle((link) => {
          const previousHrefs: Array<string | null> = [];
          const observer = new MutationObserver((changes) => {
            previousHrefs.push(...changes.map((change) => change.oldValue));
          });
          observer.observe(link, {
            attributes: true,
            attributeFilter: ["href"],
            attributeOldValue: true,
          });
          return { observer, previousHrefs };
        });
        await gateway.setSessionsListResponse(
          chatSessionListResponse([
            {
              ...session,
              placement: { state: "active", environmentId: "worker-replacement" },
            },
          ]),
        );
        await gateway.emitGatewayEvent("sessions.changed", { sessionKey, reason: "placement" });
        await expect
          .poll(() =>
            panel.evaluate(
              (element) => (element as HTMLElement & { requestedSource: string }).requestedSource,
            ),
          )
          .toBe("worker-replacement");
        expect(await selectedDesktop?.evaluate((element) => element.isConnected)).toBe(true);
        expect(await gateway.getRequests("desktop.observe")).toHaveLength(3);
        expect(await panel.getAttribute("data-view-only")).toBe("false");
        expect(await popout.getAttribute("href")).toBe(focusPath);
        const observedHrefs = await hrefChanges.evaluate(({ observer, previousHrefs }) => {
          previousHrefs.push(...observer.takeRecords().map((change) => change.oldValue));
          observer.disconnect();
          return previousHrefs;
        });
        expect(observedHrefs.filter((href) => href !== focusPath)).toEqual([]);

        const popupScenario = {
          sessionKey,
          deferredMethods: ["environments.status"],
          featureMethods: desktopMethods,
          methodResponses: { "desktop.observe": controlResponse },
        };
        await context.route(`**${CONTROL_UI_BOOTSTRAP_CONFIG_PATH}`, (route) =>
          route.fulfill({ json: createControlUiMockBootstrapConfig(popupScenario) }),
        );
        await context.addInitScript({
          content: createControlUiMockGatewayInitScript(popupScenario),
        });
        const [popup] = await Promise.all([context.waitForEvent("page"), popout.click()]);
        try {
          await popup.waitForLoadState("domcontentloaded");
          expect(new URL(popup.url()).pathname).toBe(focusPath);
          const focusedPanel = popup.locator("openclaw-desktop-panel");
          await focusedPanel.waitFor({ state: "attached" });
          await popup.waitForFunction(
            () =>
              (window as GatewayWindow).openclawControlUiE2eGateway?.findRequests(
                "environments.status",
              ).length,
          );
          await installDesktopClientFake(focusedPanel);
          await popup.evaluate((environment) => {
            (window as GatewayWindow).openclawControlUiE2eGateway?.resolveDeferred(
              "environments.status",
              environment,
            );
          }, inventory.environments[2]);
          await remoteView(focusedPanel).waitFor();
          expect(
            await popup.evaluate(() =>
              (window as GatewayWindow).openclawControlUiE2eGateway
                ?.findRequests("desktop.observe")
                .map((request) => request.params),
            ),
          ).toEqual([{ source: { kind: "node", nodeId: "maintenance" }, control: true }]);
          await expect.poll(() => focusedPanel.getAttribute("data-view-only")).toBe("false");
        } finally {
          await popup.close();
        }
      });
    },
  );

  it.each(["source", "session"] as const)(
    "recovers Host Desktop setup in a focused %s document",
    async (selector) => {
      await suite.withPage(desktopContextOptions, async ({ page }) => {
        const sessionKey = "agent:main:host-setup";
        const host = { ...gatewayEnvironment, desktop: false, platform: "darwin" };
        const needsServer = selector === "session";
        const config = { desktop: { host: { enabled: false } } };
        const gateway = await installMockGateway(page, {
          sessionKey,
          operatorScopes: ["operator.admin"],
          deferredMethods: ["config.patch"],
          featureMethods: [...desktopMethods, "config.get", "config.patch"],
          methodResponses: {
            "sessions.describe": { session: sessionRow(sessionKey, {}) },
            "environments.status": host,
            "environments.list": {
              environments: [
                { ...host, desktopSetup: { state: needsServer ? "needs-server" : "ready" } },
              ],
            },
            "config.get": { config, raw: JSON.stringify(config), hash: "host-off", valid: true },
            "desktop.observe": {
              __mockError: {
                code: "INVALID_REQUEST",
                message: "macOS account credentials are required to observe Screen Sharing",
                details: { code: "DESKTOP_CREDENTIALS_REQUIRED", auth: "ard-account" },
              },
            },
          },
        });
        await page.goto(suite.server.baseUrl + "dashboards");
        await page.locator("openclaw-app-shell").waitFor();
        const route =
          selector === "source"
            ? "focus/desktop/source/gateway"
            : "focus/desktop/session/" + encodeURIComponent(sessionKey);
        await page.goto(suite.server.baseUrl + route);
        const panel = page.locator("openclaw-desktop-panel");
        await panel.locator(".desktop-status").waitFor();
        for (const width of [390, 1280]) {
          const frame = await takeControlUiScreenshotFrame(
            page,
            panel.locator("section.desktop-document"),
            [panel.locator(".desktop-status")],
            { viewport: { width, height: 844 }, animations: "disabled" },
          );
          await writeFile(
            path.join(suite.artifactDir, selector + "-setup-" + width + ".png"),
            frame.png,
          );
          expect(
            await panel
              .locator(".desktop-status")
              .evaluate((element) => element.scrollWidth <= element.clientWidth),
          ).toBe(true);
        }
        await exactText(
          panel,
          needsServer ? "Turn on Screen Sharing" : "Screen Sharing is available",
        ).waitFor();
        expect(await panel.textContent()).not.toContain(unavailable);
        expect(await gateway.getRequests("desktop.observe")).toHaveLength(0);
        expect(await gateway.getRequests("config.patch")).toHaveLength(0);
        expect(
          (await gateway.getRequests("environments.list")).map((request) => request.params),
        ).toContainEqual({ includeDesktopSetup: true });
        const enable = button(panel, "Enable desktop access in OpenClaw");
        await page.setViewportSize({ width: 390, height: 844 });
        await button(panel, "Back").focus();
        await page.keyboard.press("Tab");
        expect(await page.evaluate(() => document.activeElement?.textContent?.trim())).toBe(
          needsServer ? "Check again" : "Enable desktop access in OpenClaw",
        );
        if (needsServer) {
          expect(await enable.count()).toBe(0);
          await gateway.setMethodResponse("environments.status", { ...host, desktop: true });
          await page.keyboard.press("Enter");
        } else {
          await page.keyboard.press("Enter");
          const patch = await gateway.waitForRequest("config.patch");
          expect(patch.params).toMatchObject({
            raw: '{"desktop":{"host":{"enabled":true}}}',
          });
          await gateway.setMethodResponse("environments.status", { ...host, desktop: true });
          await gateway.resolveDeferred("config.patch", {
            ok: true,
            config: { desktop: { host: { enabled: true } } },
            hash: "host-on",
          });
        }
        await panel.getByLabel("macOS username", { exact: true }).waitFor();
        await expectObserve(gateway, "gateway");
        expect(await gateway.getRequests("config.patch")).toHaveLength(needsServer ? 0 : 1);
        expect(await page.locator("openclaw-app-shell").count()).toBe(0);
        await button(panel, "Back").focus();
        await page.keyboard.press("Enter");
        await page.waitForURL(suite.server.baseUrl + "dashboards");
      });
    },
  );

  it.each([
    { access: "unadvertised", operatorScopes: ["operator.admin"], featureMethods: [] },
    { access: "non-admin", operatorScopes: ["operator.read"], featureMethods: desktopMethods },
  ])("returns from an unavailable focused desktop ($access)", async (scenario) => {
    await suite.withPage(desktopContextOptions, async ({ page }) => {
      const gateway = await installMockGateway(page, scenario);
      await page.goto(`${suite.server.baseUrl}dashboards`);
      await page.locator("openclaw-app-shell").waitFor();
      await page.goto(`${suite.server.baseUrl}focus/desktop`);

      await exactText(page, "Desktop viewing is unavailable for this connection.").waitFor();
      expect(await button(page, "Enable desktop access in OpenClaw").count()).toBe(0);
      await expectRequests(gateway, { "config.patch": 0, "desktop.observe": 0 });
      const back = button(page, "Back");
      await back.waitFor();
      await back.click();
      await page.waitForURL(`${suite.server.baseUrl}dashboards`);
    });
  });

  it("identifies a focused Desktop source before connecting on a phone", async () => {
    await suite.withPage(desktopContextOptions, async ({ page }) => {
      const prefix = "node:" + "a".repeat(63);
      const devices = ["Mac Studio", "Mac Studio", "Review laptop", undefined].map((label, index) =>
        Object.assign(makeEnvironment(prefix + index), { label }),
      );
      const { gateway, panel } = await openDesktopDocument(page, "focus/desktop", {
        environments: [gatewayEnvironment, ...devices],
      });
      const rows = panel.locator(".desktop-environment");
      await rows.nth(4).waitFor();
      expect(await rows.nth(0).locator(".desktop-environment__id").textContent()).toBe(
        "This computer",
      );
      for (const direction of ["ltr", "rtl"]) {
        await page.evaluate((dir) => (document.documentElement.dir = dir), direction);
        for (const [index, device] of devices.entries()) {
          const row = rows.nth(index + 1);
          const texts = index < 2 ? [device.label!, device.id] : [device.label ?? device.id];
          const lines = row.locator(".desktop-environment__id > *");
          expect(await lines.allTextContents()).toEqual(texts);
          await expectBrowser(row.getByRole("button")).toHaveAccessibleDescription(texts.join(" "));
          const name = lines.last();
          expect(await name.evaluate((element) => getComputedStyle(element).direction)).toBe("ltr");
          expect(await name.evaluate(readMiddleTruncation)).toMatchObject({
            title: texts.at(-1),
            clipped: index !== 2,
            oneLine: true,
            ending: `…${texts.at(-1)!.slice(-12)}`,
            endingFits: true,
          });
        }
      }
      await rows.nth(2).getByRole("button").press("Enter");
      await expectObserve(gateway, devices[1]!.id);
    });
  });

  it("keeps keyboard focus in the Desktop picker through a view-only retry and return", async () => {
    await suite.withPage(
      { ...desktopContextOptions, viewport: { width: 1440, height: 900 } },
      async ({ page }) => {
        const gateway = await installMockGateway(page, {
          featureMethods: desktopMethods,
          deferredMethods: ["desktop.observe"],
          methodResponses: {
            "environments.list": {
              environments: [
                makeEnvironment("node:calibration-amber"),
                makeEnvironment("node:calibration-violet"),
              ],
            },
          },
        });
        await page.goto(suite.server.baseUrl + "dashboards");
        await waitForControlUiGatewayReady(page);
        await page.keyboard.press("ControlOrMeta+K");
        await exactText(page.locator("openclaw-command-palette"), "Desktop").click();

        const panel = page.locator("openclaw-desktop-panel");
        const content = panel.getByRole("group", { name: "Desktop", exact: true });
        const focused = (element: Locator) =>
          element.evaluate((node) => node.ownerDocument.activeElement === node);
        const violet = "node:calibration-violet";
        await button(
          panel.locator(".desktop-environment").filter({ hasText: violet }),
          "Connect",
        ).press("Enter");
        await expectObserve(gateway, violet);
        expect(
          await panel.evaluate((node) => node.contains(node.ownerDocument.activeElement)),
        ).toBe(true);
        await gateway.rejectDeferred("desktop.observe", {
          code: "UNAVAILABLE",
          message: "Calibration display temporarily unavailable",
          retryable: true,
        });
        const reconnect = button(panel, "Reconnect");
        await reconnect.waitFor();
        await page.keyboard.press("Tab");
        expect(await focused(reconnect)).toBe(true);

        const after = await gateway.deferNext("desktop.observe");
        await page.keyboard.press("Enter");
        await expectObserve(gateway, violet, false, after);
        expect(await focused(content)).toBe(true);
        await button(panel, "Disconnect").press("Enter");
        const refresh = button(panel, "Refresh");
        await refresh.waitFor();
        expect(await focused(content)).toBe(true);
        await page.keyboard.press("Tab");
        expect(await focused(refresh)).toBe(true);
        await expectRequests(gateway, { "desktop.observe": 2 });
      },
    );
  });

  it("reserves the full label in the focused Desktop size control", async () => {
    await suite.withPage(
      { ...desktopContextOptions, isMobile: true, hasTouch: true },
      async ({ page }) => {
        const { panel } = await openDesktopDocument(page, "focus/desktop/source/gateway");
        const sizing = panel.locator(".desktop-touch-toolbar select");
        await sizing.waitFor();
        await page.setViewportSize({ width: 820, height: 1180 });
        await page.evaluate(() => document.fonts.ready);
        await expect
          .poll(() =>
            panel.locator(".desktop-document").evaluate((document) => document.clientHeight),
          )
          .toBe(1180);
        const fit = await sizing.boundingBox();
        await sizing.selectOption("actual");
        const remaining = await sizing.evaluate((el: HTMLSelectElement) => {
          const style = getComputedStyle(el);
          const context = document.createElement("canvas").getContext("2d")!;
          context.font = style.font;
          return (
            el.clientWidth -
            Number.parseFloat(style.paddingLeft) -
            Number.parseFloat(style.paddingRight) -
            context.measureText(el.selectedOptions[0]!.label).width
          );
        });
        expect(remaining).toBeGreaterThanOrEqual(-0.5);
        expect(await sizing.boundingBox()).toEqual(fit);
      },
    );
  });

  it.each([true, false])(
    "keeps the browser pointer over a view-only desktop (touch: %s)",
    async (hasTouch) => {
      await suite.withPage({ ...desktopContextOptions, hasTouch }, async ({ page }) => {
        const { gateway, panel } = await startDesktopDocument(page, "focus/desktop");
        const rfb = await installScriptedRfbServer(page);
        await gateway.resolveDeferred("environments.list", { environments: [gatewayEnvironment] });
        await button(panel, "Connect").click();
        await expect.poll(() => rfb.events()).toContain("authenticated:1");
        const screen = panel.locator(".desktop-surface canvas");
        await expect.poll(() => screen.evaluate((el) => el.style.pointerEvents)).toBe("none");
        await rfb.send([createRfbCursor()]);
        if (hasTouch) {
          const drawn = page.locator("body > canvas");
          await expect.poll(() => drawn.evaluate((el: HTMLCanvasElement) => el.width)).toBe(32);
        } else {
          await expect.poll(() => screen.evaluate((el) => el.style.cursor)).toMatch(/^url\(/);
        }
        const box = (await screen.boundingBox())!;
        const x = box.x + box.width / 2;
        const y = box.y + box.height / 2;
        await page.mouse.move(x, y);
        const pointerAt = () =>
          page.evaluate(
            ([left, top]) => {
              const hit = document.querySelector(".desktop-surface")!.getRootNode() as
                | Document
                | ShadowRoot;
              return {
                cursor: getComputedStyle(hit.elementFromPoint(left!, top!)!).cursor,
                drawn: [...document.querySelectorAll("body > canvas")].filter(
                  (el) => getComputedStyle(el).visibility === "visible",
                ).length,
              };
            },
            [x, y],
          );
        await expect.poll(pointerAt).toEqual({ cursor: "auto", drawn: 0 });
      });
    },
  );

  it("renders a full-bleed shell-free picker", async () => {
    await suite.withPage(desktopContextOptions, async ({ page }) => {
      const { panel } = await openDesktopDocument(page, "focus/desktop");
      const viewer = panel.locator("section.desktop-document");
      await viewer.waitFor();
      await exactText(panel, "Desktop sources").waitFor();

      expect(await page.locator("openclaw-app-shell").count()).toBe(0);
      expect(page.url()).not.toContain("model-setup");
      const bounds = await viewer.boundingBox();
      expect(bounds?.width).toBeGreaterThanOrEqual(389);
      expect(bounds?.height).toBeGreaterThanOrEqual(843);
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      ).toBe(true);
    });
  });

  it("falls back to the picker with a notice for an unobservable source", async () => {
    await suite.withPage(desktopContextOptions, async ({ page }) => {
      const { gateway, panel } = await openDesktopDocument(
        page,
        "focus/desktop/source/missing-machine",
      );

      await exactText(panel, unavailable).waitFor();
      await exactText(panel, "Desktop sources").waitFor();
      expect(await gateway.getRequests("desktop.observe")).toHaveLength(0);
    });
  });

  it.each([
    {
      name: "execution node",
      session: { execNode: "workstation" },
      environment: { id: "node:workstation", type: "node" },
      source: { kind: "node", nodeId: "workstation" },
    },
    {
      name: "paired device placement",
      session: {
        placement: {
          state: "active",
          environmentId: "worker-device",
          runner: { kind: "device", deviceId: "workstation", status: "available" },
        },
      },
      environment: { id: "node:workstation", type: "node" },
      source: { kind: "node", nodeId: "workstation" },
    },
    {
      name: "cloud placement",
      session: { placement: { state: "active", environmentId: "worker-cloud" } },
      environment: { id: "worker-cloud", type: "worker" },
      source: { kind: "environment", environmentId: "worker-cloud" },
    },
  ])("resolves a $name session to its observable machine and auto-connects", async (scenario) => {
    await suite.withPage(desktopContextOptions, async ({ page }) => {
      const sessionKey = "agent:main:mobile-session";
      const { gateway, panel } = await openDesktopDocument(
        page,
        `focus/desktop/session/${encodeURIComponent(sessionKey)}`,
        {
          environments: [gatewayEnvironment, makeEnvironment(scenario.environment.id)],
          session: sessionRow(sessionKey, scenario.session),
        },
      );

      const request = await gateway.waitForRequest("desktop.observe");
      expect(request.params).toEqual({
        source: scenario.source,
        control: false,
      });
      await remoteView(panel).waitFor();
      await gateway.setMethodResponse("sessions.describe", {
        session: sessionRow(
          sessionKey,
          { ...scenario.session, placement: { state: "reclaimed" } },
          2,
        ),
      });
      await gateway.setMethodResponse("environments.list", {
        environments: [gatewayEnvironment, { ...scenario.environment, desktop: true }],
      });
      await gateway.emitGatewayEvent("sessions.changed", { sessionKey, reason: "reclaim" });
      await exactText(panel, "Desktop sources").waitFor();
      expect(await remoteView(panel).count()).toBe(0);
      expect(await gateway.getRequests("desktop.observe")).toHaveLength(1);

      await gateway.setMethodResponse("sessions.describe", {
        session: sessionRow(sessionKey, scenario.session, 3),
      });
      await gateway.emitGatewayEvent("sessions.changed", { sessionKey, reason: "placement" });
      await remoteView(panel).waitFor();
      expect((await gateway.getRequests("desktop.observe")).at(-1)?.params).toEqual({
        source: scenario.source,
        control: false,
      });
    });
  });

  it.each([
    { name: "unknown", session: null },
    {
      name: "reclaimed cloud",
      session: sessionRow("agent:main:missing", {
        placement: { state: "reclaimed", environmentId: "worker-stopped" },
      }),
    },
  ])("falls back to the picker with a notice for a $name session", async ({ session }) => {
    await suite.withPage(desktopContextOptions, async ({ page }) => {
      const { gateway, panel } = await openDesktopDocument(
        page,
        "focus/desktop/session/agent%3Amain%3Amissing",
        { session, inventoryMethod: "environments.list" },
      );

      await exactText(panel, unavailable).waitFor();
      await exactText(panel, "Desktop sources").waitFor();
      expect(await gateway.getRequests("desktop.observe")).toHaveLength(0);
    });
  });

  it.each([false, true])(
    "retries a preselected desktop after inventory failure (session=%s)",
    async (sessionSelected) => {
      await suite.withPage(desktopContextOptions, async ({ page }) => {
        const sessionKey = "agent:main:mobile-session";
        const id = sessionSelected ? "node:workstation" : "gateway";
        const { gateway, panel } = await startDesktopDocument(
          page,
          sessionSelected
            ? `focus/desktop/session/${encodeURIComponent(sessionKey)}`
            : "focus/desktop/source/gateway",
          {
            session: sessionSelected
              ? sessionRow(sessionKey, { execNode: "workstation" })
              : undefined,
          },
        );
        await installDesktopClientFake(panel);
        await gateway.rejectDeferred("environments.status", {
          code: "UNAVAILABLE",
          message: "desktop inventory is temporarily unavailable",
        });

        if (!sessionSelected) {
          await panel.getByRole("alert").filter({ hasText: "inventory" }).waitFor();
        }
        const retry = button(panel, "Retry");
        await retry.waitFor();
        expect(await gateway.getRequests("desktop.observe")).toHaveLength(0);

        await gateway.setMethodResponse("environments.status", makeEnvironment(id));
        await retry.click();
        await expectObserve(gateway, id);
        await remoteView(panel).waitFor();
      });
    },
  );

  it("does not hand off focus when retrying Desktop source inventory", async () => {
    await suite.withPage(desktopContextOptions, async ({ page }) => {
      const target = "node:calibration-violet";
      const { gateway, panel } = await startDesktopDocument(
        page,
        "focus/desktop/source/" + encodeURIComponent(target),
      );
      await installDesktopClientFake(panel);
      expect((await gateway.waitForRequest("environments.status")).params).toEqual({
        environmentId: target,
      });
      await gateway.rejectDeferred("environments.status", {
        code: "UNAVAILABLE",
        message: "Calibration inventory temporarily unavailable",
      });
      const retry = button(panel, "Retry");
      await retry.waitFor();
      const after = await gateway.deferNext("environments.status");
      await retry.press("Enter");
      expect((await gateway.waitForRequest("environments.status", { after })).params).toEqual({
        environmentId: target,
      });
      await retry.waitFor({ state: "hidden" });
      expect(
        await panel.evaluate((element) =>
          element.ownerDocument.activeElement?.matches(".desktop-content"),
        ),
      ).toBe(false);
      await expectRequests(gateway, { "desktop.observe": 0 });
    });
  });

  it.each([
    { audio: false, locale: "en" },
    { audio: true, locale: "en" },
    { audio: true, locale: "de" },
  ] as const)(
    "keeps touch controls reachable outside the desktop in narrow and short viewports (audio=$audio, locale=$locale)",
    async ({ audio, locale }) => {
      await suite.withPage({ serviceWorkers: "block", hasTouch: true }, async ({ page }) => {
        await page.addInitScript(
          (selectedLocale) => localStorage.setItem("openclaw.i18n.locale", selectedLocale),
          locale,
        );
        const labels =
          locale === "de"
            ? {
                control: "Steuerung übernehmen",
                keyboard: "Tastatur",
                back: "Zurück",
                audio: "Desktop-Audio einschalten",
                audioUnavailable: "Audio nicht verfügbar",
                pip: "Desktop im Bild-in-Bild-Modus öffnen",
                copy: "Auf meinen Computer kopieren",
                sizing: "Desktopgröße",
              }
            : {
                control: "Take control",
                keyboard: "Keyboard",
                back: "Back",
                audio: "Unmute desktop audio",
                audioUnavailable: "Audio unavailable",
                pip: "Open desktop in Picture-in-Picture",
                copy: "Copy to my computer",
                sizing: "Desktop size",
              };
        if (audio) {
          await page.routeWebSocket("**/desktop/audio?token=layout", () => {});
        }
        const observation = (token: string, control = false) => ({
          ...observe(token, control),
          ...(audio
            ? {
                audio: {
                  wsPath: "/desktop/audio?token=layout",
                  encoding: "pcm-s16le",
                  sampleRate: 48000,
                  channels: 2,
                },
              }
            : {}),
        });
        const { gateway, panel } = await openDesktopDocument(page, "focus/desktop/source/gateway", {
          desktopObserve: { sequence: [observation("view", false), observation("control", true)] },
        });

        await expectObserve(gateway, "gateway");
        await expect.poll(() => panel.getAttribute("data-view-only")).toBe("true");
        const touchActions = panel.locator(".desktop-touch-action, .desktop-sizing");
        await expect.poll(() => touchActions.count()).toBe(6);
        await expect
          .poll(() =>
            panel
              .getByRole("button", {
                name: audio ? labels.audio : labels.audioUnavailable,
                exact: true,
                includeHidden: true,
              })
              .isDisabled(),
          )
          .toBe(!audio);
        if (audio) {
          await expect.poll(() => button(panel, labels.pip).isEnabled()).toBe(true);
        }
        await button(panel, labels.back).waitFor();

        for (const [width, height] of [
          [320, 844],
          [390, 844],
          [390, 300],
          [320, 160],
          [844, 200],
          [1280, 844],
        ] as const) {
          await page.setViewportSize({ width, height });
          const surface = await panel.locator(".desktop-surface").boundingBox();
          const toolbar = await panel.locator(".desktop-touch-toolbar").boundingBox();
          expect(surface, "desktop has layout space").not.toBeNull();
          expect(toolbar, "touch controls have layout space").not.toBeNull();
          expect(surface!.height).toBeGreaterThan(0);
          expect(toolbar!.height, "touch controls reserve only one row").toBeLessThanOrEqual(55);
          const controlLabel = panel.locator(
            ".desktop-touch-action--control .desktop-touch-action__label",
          );
          expect(await controlLabel.isVisible(), "taking control has a visible label").toBe(true);
          expect(await controlLabel.textContent()).toBe(labels.control);
          const labelWidth = await controlLabel.evaluate((label) => ({
            visible: label.clientWidth,
            text: label.scrollWidth,
          }));
          if (locale === "en") {
            expect(
              labelWidth.text,
              "the full Take control label stays readable",
            ).toBeLessThanOrEqual(labelWidth.visible + 1);
          }
          if (locale === "de" && width === 320 && process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
            const stage = process.env.OPENCLAW_DESKTOP_PROOF_STAGE ?? "after";
            const frame = await takeControlUiScreenshotFrame(
              page,
              panel.locator(".desktop-document"),
              [remoteView(panel)],
              {
                animations: "disabled",
              },
            );
            await writeFile(
              path.join(suite.artifactDir, `${stage}-german-compact-${width}x${height}.png`),
              frame.png,
            );
          }
          for (const label of [
            labels.control,
            labels.keyboard,
            labels.back,
            ...(audio ? [labels.audio, labels.pip] : []),
          ]) {
            expect(await button(panel, label).isVisible(), `${label} remains available`).toBe(true);
          }
          expect(
            surface!.y + surface!.height,
            "controls must not obscure remote pixels",
          ).toBeLessThanOrEqual(toolbar!.y);
          const actions = await panel
            .locator(".desktop-touch-action:visible, .desktop-sizing:visible")
            .evaluateAll(
              (elements, viewportWidth) =>
                elements.map((element) => {
                  const rect = element.getBoundingClientRect();
                  const root = element.getRootNode() as ShadowRoot;
                  const icon = element.querySelector("svg")?.getBoundingClientRect();
                  const reachable = [
                    [rect.left + 2, rect.top + rect.height / 2],
                    [rect.right - 2, rect.top + rect.height / 2],
                    [rect.left + rect.width / 2, rect.top + 2],
                    [rect.left + rect.width / 2, rect.bottom - 2],
                    [rect.left + rect.width / 2, rect.top + rect.height / 2],
                  ].every(([x, y]) => element.contains(root.elementFromPoint(x!, y!)));
                  return {
                    label: element.getAttribute("aria-label"),
                    bounds: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
                    size: rect.width >= 44 && rect.height >= 44,
                    inset: rect.left >= 12 && rect.right <= viewportWidth - 12,
                    reachable,
                    iconContained:
                      !icon ||
                      (icon.width === 0 && icon.height === 0) ||
                      (icon.left >= rect.left &&
                        icon.right <= rect.right &&
                        icon.top >= rect.top &&
                        icon.bottom <= rect.bottom),
                  };
                }),
              width,
            );
          if (locale === "de" && width === 320 && process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
            const stage = process.env.OPENCLAW_DESKTOP_PROOF_STAGE ?? "after";
            await writeFile(
              path.join(suite.artifactDir, `${stage}-german-compact-${width}x${height}.json`),
              JSON.stringify({ width, height, actions, labelWidth }, null, 2),
            );
          }
          for (const action of actions) {
            expect(action, action.label ?? "touch control").toMatchObject({
              size: true,
              inset: true,
              reachable: true,
              iconContained: true,
            });
          }
        }
        await page.setViewportSize({ width: 320, height: 844 });
        await panel.getByRole("combobox", { name: labels.sizing, exact: true }).focus();
        await page.keyboard.press("Tab");
        expect(await activeLabel(panel)).toBe(labels.back);
        await page.keyboard.press("Shift+Tab");
        await page.keyboard.press("Shift+Tab");
        expect(await activeLabel(panel)).toBe(labels.control);
        await page.keyboard.press("Enter");
        await expect
          .poll(async () => (await gateway.getRequests("desktop.observe")).length)
          .toBe(2);
        await expectObserve(gateway, "gateway", true, 1);
        await expect.poll(() => panel.getAttribute("data-view-only")).toBe("false");
        await panel.evaluate((element) => {
          element.dataset.clipboardText = "Synthetic copied text";
          (element as DesktopHost).desktopClipboardChanged?.();
        });
        const copy = button(panel, labels.copy);
        await copy.waitFor();
        for (const [width, height] of [
          [320, 160],
          [844, 200],
        ] as const) {
          await page.setViewportSize({ width, height });
          const surface = await panel.locator(".desktop-surface").boundingBox();
          const toolbar = await panel.locator(".desktop-touch-toolbar").boundingBox();
          const copied = await copy.boundingBox();
          expect(surface!.height).toBeGreaterThan(0);
          expect(surface!.y + surface!.height).toBeLessThanOrEqual(toolbar!.y);
          expect(copied!.height).toBeGreaterThanOrEqual(44);
          expect(copied!.x).toBeGreaterThanOrEqual(12);
          expect(copied!.x + copied!.width).toBeLessThanOrEqual(width - 12);
          expect(copied!.y + copied!.height).toBeLessThanOrEqual(height);
          expect(await button(panel, labels.back).isVisible()).toBe(true);
        }
        await page.setViewportSize({ width: 320, height: 844 });

        const sizing = panel.getByRole("combobox", { name: labels.sizing, exact: true });
        await sizing.selectOption("actual");
        await expect.poll(() => panel.getAttribute("data-scale-viewport")).toBe("false");

        await button(panel, labels.keyboard).click();
        expect(
          await panel.evaluate((element) =>
            (element.getRootNode() as Document | ShadowRoot).activeElement?.classList.contains(
              "desktop-keyboard-input",
            ),
          ),
        ).toBe(true);
        await page.keyboard.type("k");
        await expect.poll(() => panel.getAttribute("data-last-keyboard-event")).toBe("keyup:k");
        await panel.locator(".desktop-keyboard-input").evaluate((element) => {
          const input = element as HTMLTextAreaElement;
          input.value += "m";
          input.dispatchEvent(
            new InputEvent("input", { data: "m", inputType: "insertText", bubbles: true }),
          );
        });
        await expect.poll(() => panel.getAttribute("data-last-keyboard-text")).toBe("m");
      });
    },
  );

  it.each([{ hasTouch: false }, { hasTouch: true }])(
    "keeps desktop controls above a visual keyboard without resizing the layout viewport (touch=$hasTouch)",
    async ({ hasTouch }) => {
      await suite.withPage({ serviceWorkers: "block", hasTouch }, async ({ page }) => {
        const { gateway, panel } = await openDesktopDocument(
          page,
          "focus/desktop/control/source/gateway",
          {
            desktopObserve: observe("control", true),
          },
        );
        await expectObserve(gateway, "gateway", true);
        await expect.poll(() => panel.getAttribute("data-view-only")).toBe("false");
        expect(
          await panel
            .locator(".desktop-keyboard-input")
            .evaluate((input) => Number.parseFloat(getComputedStyle(input).fontSize)),
        ).toBeGreaterThanOrEqual(16);
        await button(panel, "Keyboard").click();
        // iOS keeps the landscape layout viewport behind its software keyboard.
        // Resizing the browser alone does not exercise that visual viewport boundary.
        await page.setViewportSize({ width: 844, height: 390 });
        for (const offsetTop of [0, 24]) {
          await page.evaluate((offset) => {
            const viewport = window.visualViewport!;
            for (const [key, value] of Object.entries({ height: 160, offsetTop: offset })) {
              Object.defineProperty(viewport, key, { configurable: true, value });
            }
            viewport.dispatchEvent(new Event("resize"));
            viewport.dispatchEvent(new Event("scroll"));
          }, offsetTop);
          await expect
            .poll(async () => {
              const toolbar = await panel.locator(".desktop-touch-toolbar").boundingBox();
              const stage = await panel.locator(".desktop-stage").boundingBox();
              return Boolean(
                toolbar &&
                stage &&
                toolbar.y >= offsetTop &&
                toolbar.y + toolbar.height <= offsetTop + 160 &&
                stage.height > 0 &&
                stage.y + stage.height <= toolbar.y,
              );
            })
            .toBe(true);
          expect(await activeLabel(panel)).toBe("Remote desktop keyboard input");
        }
        await expectRequests(gateway, { "desktop.observe": 1 });
      });
    },
  );

  it.each([
    { route: "focus/desktop/source/gateway", control: false, formats: ["text"] },
    {
      route: "focus/desktop/control/source/gateway",
      control: true,
      formats: ["unsupported", "text"],
    },
  ] as const)(
    "honors initial control=$control and renders the next frame after clipboard updates",
    async ({ route, control, formats }) => {
      await suite.withPage(desktopContextOptions, async ({ page }) => {
        await installPlainHttpClipboardCapture(page);
        const { gateway, panel } = await startDesktopDocument(page, route, {
          desktopObserve: observe("clipboard", control),
        });
        const peer = await installScriptedRfbServer(page);
        await gateway.resolveDeferred("environments.status", gatewayEnvironment);
        await expectObserve(gateway, "gateway", control);
        const canvas = panel.locator(".desktop-surface canvas");
        await expect.poll(() => canvasPixel(canvas)).toEqual([3, 5, 7, 255]);
        const copy = button(panel, "Copy to my computer");
        let red = 24;
        for (const format of formats) {
          for (const fragmented of [false, true]) {
            // Distinct text and pixels prevent the previous delivery from satisfying either check.
            const text = fragmented ? "Café Ω fragmented" : "Café Ω coalesced";
            const provide = createRfbClipboardProvide(format, text);
            const frame = createRfbRawFrame();
            red += 1;
            frame[16] = red;
            await peer.send(
              fragmented ? [...provide.map((byte) => [byte]), frame] : [[...provide, ...frame]],
            );
            await expect.poll(() => canvasPixel(canvas)).toEqual([red, 180, 160, 255]);
            if (control && format === "text") {
              await copy.click();
              expect((await copiedViaExec(page)).at(-1)).toBe(text);
            } else {
              expect(await copy.count()).toBe(0);
            }
          }
        }
        expect(await peer.events()).toEqual(["authenticated:1"]);
        await expectRequests(gateway, { "desktop.observe": 1 });
      });
    },
  );
});
