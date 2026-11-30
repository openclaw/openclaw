import { afterAll, expect, it, vi } from "vitest";
import {
  GATEWAY_CLIENT_CAPS,
  GATEWAY_CLIENT_IDS,
} from "../../../packages/gateway-protocol/src/client-info.js";
import {
  validateUiCommandParams,
  validateUiCommandReportParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { createGatewayToolCallerWrapper } from "../../../src/agents/tools/gateway-caller-context.js";
import * as gatewayTransport from "../../../src/agents/tools/in-process-gateway.js";
import { createScreenTool } from "../../../src/agents/tools/screen-tool.js";
import type {
  GatewayClient,
  GatewayRequestContext,
} from "../../../src/gateway/server-methods/types.js";
import { uiCommandHandlers } from "../../../src/gateway/server-methods/ui-command.js";
import { defaultControlUiFeatureMethods } from "../test-helpers/control-ui-e2e.ts";
import {
  captureUiProof,
  chatSessionListResponse,
  controlUiSessionPath,
  controlUiSessionUrl,
  createChatFlowE2eSuite,
  expectDefined,
  installMockGateway,
} from "./chat-flow.test-support.ts";
import { observe } from "./desktop-panel.test-support.ts";
import { createRfbRawFrame, installScriptedRfbServer } from "./desktop-rfb-test-support.ts";
import { installNativeWebChrome } from "./native-nav.test-support.ts";

const suite = createChatFlowE2eSuite();
const callGateway = vi.spyOn(gatewayTransport, "callInProcessGatewayTool");

// The nested suite owns browser teardown before this transport is restored.
afterAll(() => callGateway.mockRestore());

suite.define(() => {
  it("keeps the reader in their chat when a background session opens a portal", async () => {
    const source = "agent:main:session-a";
    const background = "agent:main:session-b";
    const page = await (
      await suite.newBrowserContext({ viewport: { width: 1100, height: 800 } })
    ).newPage();
    const gateway = await installMockGateway(page, {
      sessionKey: source,
      featureMethods: [...defaultControlUiFeatureMethods, "portal.list"],
      methodResponses: {
        "sessions.list": chatSessionListResponse(),
        "portal.list": {
          portals: [
            {
              id: "preview-web",
              title: "Preview",
              port: 3000,
              listenPort: 43210,
              tokenQuery: "openclaw_portal=synthetic",
              publicUrl: "http://127.0.0.1:43210/",
              url: "http://127.0.0.1:43210/?openclaw_portal=synthetic",
              createdAtMs: 1,
            },
          ],
        },
      },
      historyMessages: [
        { role: "assistant", content: [{ type: "text", text: "Keep reading this chat." }] },
      ],
    });
    await page.route("http://127.0.0.1:43210/**", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: "<!doctype html><h1>Preview app</h1>",
      }),
    );
    await page.goto(controlUiSessionUrl(suite.server.baseUrl, source));
    const composer = page.locator(".agent-chat__composer-combobox textarea");
    await composer.fill("Unfinished thought");
    await composer.evaluate((element: HTMLTextAreaElement) => element.setSelectionRange(4, 4));
    const command = { kind: "panel", panel: "portal", open: true, portalId: "preview-web" };
    await gateway.emitGatewayEvent("ui.command", { command, sessionKey: background });
    expect(new URL(page.url()).pathname).toBe(controlUiSessionPath(source));
    expect(await composer.inputValue()).toBe("Unfinished thought");
    expect(
      await composer.evaluate((element: HTMLTextAreaElement) => ({
        focused: document.activeElement === element,
        caret: element.selectionStart,
      })),
    ).toEqual({ focused: true, caret: 4 });
    expect(await page.locator("openclaw-portals-page[embedded]").count()).toBe(0);
    expect(await gateway.getRequests("portal.list")).toHaveLength(0);

    await gateway.emitGatewayEvent("ui.command", { command, sessionKey: source });
    await page
      .frameLocator("openclaw-portals-page[embedded] iframe")
      .getByRole("heading", { name: "Preview app" })
      .waitFor();
    expect(new URL(page.url()).pathname).toBe(controlUiSessionPath(source));
    expect(await composer.inputValue()).toBe("Unfinished thought");
  });

  it("opens the selected session and app views only in the native desktop UI that asked the agent", async () => {
    const source = "agent:main:session-a";
    const destination = "agent:main:session-b";
    const browsers = await Promise.all(
      ["requester", "other-user"].map(async (connId) => {
        const browser = await suite.newBrowserContext({ viewport: { width: 1100, height: 800 } });
        const page = await browser.newPage();
        if (connId === "requester") {
          await installNativeWebChrome(page);
        }
        const gateway = await installMockGateway(
          page,
          {
            sessionKey: source,
            featureMethods: [
              ...defaultControlUiFeatureMethods,
              "agents.list",
              "browser.request",
              "config.get",
              "desktop.observe",
              "environments.status",
              "portal.list",
              "tools.catalog",
              "tools.effective",
              "ui.command.result",
            ],
            methodResponses: {
              "sessions.list": chatSessionListResponse(),
              "browser.request": {
                cases: [{ match: { path: "/tabs" }, response: { running: true, tabs: [] } }],
              },
              "environments.status": {
                id: "preview-desktop",
                type: "worker",
                status: "starting",
                desktop: false,
              },
              "desktop.observe": observe("synthetic"),
              "portal.list": {
                portals: [
                  {
                    id: "preview-web",
                    title: "Crabbox web app",
                    port: 3000,
                    listenPort: 43210,
                    tokenQuery: "openclaw_portal=synthetic",
                    publicUrl: "http://127.0.0.1:43210/",
                    url: "http://127.0.0.1:43210/?openclaw_portal=synthetic",
                    createdAtMs: 1,
                  },
                ],
              },
            },
            historyMessages: [
              {
                role: "assistant",
                content: [{ type: "text", text: "Synthetic navigation proof." }],
              },
            ],
          },
          {
            requestHandlers: {
              "ui.command.result": async (params) => {
                if (!validateUiCommandReportParams(params)) {
                  throw new Error("Invalid renderer report");
                }
                const respond = vi.fn();
                await expectDefined(
                  uiCommandHandlers["ui.command.result"],
                  "ui.command.result",
                )({
                  params,
                  client,
                  respond,
                  context,
                } as never);
                return expectDefined(respond.mock.calls[0], "Gateway report response")[1];
              },
            },
          },
        );
        await page.route("http://127.0.0.1:43210/**", (route) =>
          route.fulfill({
            contentType: "text/html",
            body: "<!doctype html><title>Crabbox web app</title><h1>Crabbox web app</h1><button onclick=\"this.textContent='Clicked'\">Click me</button>",
          }),
        );
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, source));
        await gateway.waitForRequest("sessions.messages.subscribe");
        await page.getByText("Synthetic navigation proof.").first().waitFor();
        const client = {
          connId,
          connect: {
            client: {
              id:
                connId === "requester"
                  ? GATEWAY_CLIENT_IDS.MACOS_APP
                  : GATEWAY_CLIENT_IDS.CONTROL_UI,
              version: "test",
              platform: "web",
              mode: "ui",
            },
            caps: [GATEWAY_CLIENT_CAPS.UI_COMMANDS, GATEWAY_CLIENT_CAPS.UI_AGENT_GITHUB_SETTINGS],
          },
        } as GatewayClient;
        return { page, gateway, client, connId };
      }),
    );
    const deliveries: Promise<void>[] = [];
    const context: Pick<
      GatewayRequestContext,
      "getRuntimeConfig" | "getClientConnIds" | "broadcastToConnIds"
    > = {
      getRuntimeConfig: () => ({}),
      getClientConnIds: (filter?: (client: GatewayClient) => boolean) =>
        new Set(
          browsers.filter(({ client }) => filter?.(client) !== false).map(({ connId }) => connId),
        ),
      broadcastToConnIds: (event, payload, connIds) => {
        for (const browser of browsers) {
          if (connIds.has(browser.connId)) {
            deliveries.push(browser.gateway.emitGatewayEvent(event, payload));
          }
        }
      },
    };
    callGateway.mockImplementation(
      async <T>(_method: string, params: Record<string, unknown>): Promise<T> => {
        const respond = vi.fn();
        await expectDefined(
          uiCommandHandlers["ui.command"],
          "ui.command",
        )({ params, respond, context } as never);
        if (!validateUiCommandParams(params)) {
          throw new Error("Screen tool emitted an invalid UI command");
        }
        const command = params.command;
        if (command.kind === "panel" && command.panel === "portal" && command.open) {
          expect(respond).toHaveBeenCalledWith(true, {
            ok: true,
            delivery: "dispatched",
            presentation:
              "portalId" in command && command.portalId
                ? {
                    portalId: command.portalId,
                    status: "unverified",
                    reason: "network-reachable",
                  }
                : { status: "unverified", reason: "waiting-for-app" },
          });
        } else if (!(command.kind === "panel" && command.panel === "browser" && command.open)) {
          expect(respond).toHaveBeenCalledWith(true, { ok: true });
        }
        return expectDefined(respond.mock.calls[0], "Gateway response")[1] as T;
      },
    );
    const screen = createGatewayToolCallerWrapper("main", {
      agentSessionKey: source,
      gatewayUiCommandTarget: { connId: "requester" },
    })(
      createScreenTool({
        agentSessionKey: source,
        agentId: "main",
        githubIdentitySettingsAvailable: true,
      }),
    );

    await screen.execute("select", { action: "navigate", sessionKey: destination });
    await Promise.all(deliveries);
    await expect
      .poll(() => new URL(expectDefined(browsers[0], "requester").page.url()).pathname)
      .toBe(controlUiSessionPath(destination));
    await Promise.all(
      browsers.map(({ page, client }) =>
        captureUiProof(suite, page, "screen-requester-routing", `${client.connId}.png`),
      ),
    );
    expect(new URL(expectDefined(browsers[1], "other user").page.url()).pathname).toBe(
      controlUiSessionPath(source),
    );
    expect(deliveries).toHaveLength(1);

    const requester = expectDefined(browsers[0], "requester");
    const other = expectDefined(browsers[1], "other user");
    const showBrowser = (sessionKey: string) =>
      screen.execute("show-browser", { action: "browser_show", sessionKey });
    // The requester stays connected and on destination. A request for source is
    // delivered, but intentionally ignored by the shell rather than stealing focus.
    expect((await showBrowser(source)).details).toEqual({
      ok: true,
      delivery: "dispatched",
      presentation: { panel: "browser", status: "unverified", reason: "client-timeout" },
    });
    await Promise.all(deliveries);
    expect(await requester.gateway.getRequests("ui.command.result")).toHaveLength(0);
    expect(new URL(requester.page.url()).pathname).toBe(controlUiSessionPath(destination));
    // Both browser contexts are open. Only a foreground document can attest to display.
    await requester.page.bringToFront();
    expect(await requester.page.evaluate(() => document.visibilityState)).toBe("visible");
    const foreground = showBrowser(destination);
    const panel = requester.page.locator("openclaw-browser-panel[embedded]");
    await expect
      .poll(async () => (await panel.getByRole("status").allInnerTexts()).join("\n"), {
        timeout: 8_000,
      })
      .toContain("A shared browser for you and the agent.");
    expect((await foreground).details).toEqual({
      ok: true,
      delivery: "dispatched",
      presentation: { panel: "browser", status: "opened-empty" },
    });
    await Promise.all(deliveries);
    expect(await other.gateway.getRequests("ui.command.result")).toHaveLength(0);
    await screen.execute("hide-browser", { action: "browser_hide", sessionKey: destination });
    await Promise.all(deliveries);

    await captureUiProof(suite, requester.page, "github-reconnect", "before.png");
    await screen.execute("reconnect-github", { action: "github_identity_settings" });
    await Promise.all(deliveries);
    await expect.poll(() => new URL(requester.page.url()).pathname).toBe("/settings/profile");
    await requester.gateway.waitForRequest("tools.github.status", {
      match: { agentId: "main", selectedScope: "agent" },
    });
    // Every agent's account is reconnected in Profile, on that agent's row.
    const identity = requester.page.locator(
      '#settings-profile-github-connections [data-agent-id="main"]',
    );
    await identity.waitFor();
    await identity.scrollIntoViewIfNeeded();
    await captureUiProof(suite, requester.page, "github-reconnect", "after.png");
    expect(new URL(other.page.url()).pathname).toBe(controlUiSessionPath(source));
    expect(await other.gateway.getRequests("tools.github.status")).toHaveLength(0);
    await screen.execute("return-to-chat", { action: "navigate", sessionKey: destination });
    await Promise.all(deliveries);
    await expect
      .poll(() => new URL(requester.page.url()).pathname)
      .toBe(controlUiSessionPath(destination));
    const rfb = await installScriptedRfbServer(requester.page);
    await screen.execute("show-native", {
      action: "desktop_show",
      environmentId: "preview-desktop",
      sessionKey: destination,
    });
    await Promise.all(deliveries);
    const desktop = requester.page.locator("openclaw-desktop-panel[embedded]");
    await requester.gateway.waitForRequest("environments.status");
    await desktop.locator(".desktop-status-surface[role='status']").waitFor();
    await desktop.getByText("Starting your device…", { exact: true }).waitFor();
    expect(await requester.gateway.getRequests("desktop.observe")).toHaveLength(0);
    await captureUiProof(suite, requester.page, "screen-requester-routing", "pending-desktop.png");
    await requester.gateway.setMethodResponse("environments.status", {
      id: "preview-desktop",
      type: "worker",
      status: "available",
      desktop: true,
    });
    await requester.gateway.waitForRequest("desktop.observe", {
      match: { source: { kind: "environment", environmentId: "preview-desktop" } },
    });
    await desktop.locator("canvas").waitFor();
    await expect.poll(rfb.events).toContain("authenticated:1");
    await rfb.send([createRfbRawFrame()]);
    expect(await other.gateway.getRequests("desktop.observe")).toHaveLength(0);

    await requester.gateway.setMethodResponse(
      "desktop.observe",
      observe("synthetic-control", true),
    );
    const desktopControls = desktop.locator(".desktop-connection-rail");
    await desktopControls.getByRole("button", { name: "Take control", exact: true }).click();
    await expect.poll(rfb.events).toContain("authenticated:2");
    await desktopControls.getByRole("button", { name: "Back to viewing", exact: true }).waitFor();
    expect(await desktop.locator(".desktop-note").count()).toBe(0);
    const controlledCanvas = await desktop.locator("canvas").elementHandle();
    const requestsBeforeShow = await Promise.all(
      ["environments.status", "desktop.observe", "desktop.release"].map((method) =>
        requester.gateway.getRequests(method),
      ),
    );
    for (const [environmentId, dock] of [
      ["preview-desktop", "bottom"],
      [undefined, "right"],
    ] as const) {
      await screen.execute("show-current-desktop", {
        action: "desktop_show",
        sessionKey: destination,
        dock,
        ...(environmentId ? { environmentId } : {}),
      });
      await Promise.all(deliveries);
      await requester.page.locator(`.sidebar-region--${dock}`).filter({ has: desktop }).waitFor();
      await expect
        .poll(() =>
          desktop.evaluate(
            (element) =>
              (element as HTMLElementTagNameMap["openclaw-desktop-panel"]).refreshOnPresentation,
          ),
        )
        .toBe(true);
      expect(
        await Promise.all(
          ["environments.status", "desktop.observe", "desktop.release"].map((method) =>
            requester.gateway.getRequests(method),
          ),
        ),
      ).toEqual(requestsBeforeShow);
      expect(await controlledCanvas?.evaluate((element) => element.isConnected)).toBe(true);
      expect(await rfb.connectionCount()).toBe(2);
      await desktopControls.getByRole("button", { name: "Back to viewing", exact: true }).waitFor();
      expect(await desktop.locator(".desktop-note").count()).toBe(0);
    }
    await captureUiProof(
      suite,
      requester.page,
      "screen-requester-routing",
      "human-control-preserved.png",
    );
    await requester.gateway.setMethodResponse("desktop.observe", observe("synthetic"));
    // The Gateway revokes the human controller when the agent explicitly takes over.
    await rfb.disconnect("control-taken:Agent", 4000);
    await desktop.getByText("Agent took control", { exact: true }).waitFor();
    await expect.poll(rfb.events).toContain("authenticated:3");
    expect((await requester.gateway.getRequests("desktop.observe")).at(-1)).toMatchObject({
      params: { control: false },
    });

    await screen.execute("prepare-web", {
      action: "portal_show",
      environmentId: "preview-desktop",
      sessionKey: destination,
    });
    await Promise.all(deliveries);
    const portal = requester.page.locator("openclaw-portals-page[embedded]");
    await portal.getByText("Device ready. Waiting for your app…", { exact: true }).waitFor();
    expect(await requester.gateway.getRequests("portal.list")).toHaveLength(0);
    await captureUiProof(suite, requester.page, "screen-requester-routing", "pending-portal.png");
    await requester.page.reload();
    await portal.getByText("Device ready. Waiting for your app…", { exact: true }).waitFor();
    expect(await requester.gateway.getRequests("portal.list")).toHaveLength(0);

    await screen.execute("show-web", {
      action: "portal_show",
      portalId: "preview-web",
      sessionKey: destination,
    });
    await Promise.all(deliveries);
    await portal.locator("iframe").waitFor();
    await requester.page
      .frameLocator("openclaw-portals-page[embedded] iframe")
      .getByRole("button", { name: "Click me" })
      .click();
    await requester.page
      .frameLocator("openclaw-portals-page[embedded] iframe")
      .getByRole("button", { name: "Clicked" })
      .waitFor();
    expect(await other.gateway.getRequests("portal.list")).toHaveLength(0);
    await captureUiProof(suite, requester.page, "screen-requester-routing", "ready-portal.png");
    await installScriptedRfbServer(requester.page);

    await screen.execute("inspect-desktop", {
      action: "desktop_show",
      environmentId: "preview-desktop",
      sessionKey: destination,
    });
    await Promise.all(deliveries);
    await portal.waitFor({ state: "hidden" });
    await screen.execute("show-web-again", {
      action: "portal_show",
      portalId: "preview-web",
      sessionKey: destination,
    });
    await Promise.all(deliveries);
    await requester.page
      .frameLocator("openclaw-portals-page[embedded] iframe")
      .getByRole("button", { name: "Clicked" })
      .waitFor();

    await requester.page.reload();
    await requester.page
      .frameLocator("openclaw-portals-page[embedded] iframe")
      .getByRole("heading", { name: "Crabbox web app" })
      .waitFor();
    expect(
      await desktop.evaluate(
        (element) => (element as HTMLElementTagNameMap["openclaw-desktop-panel"]).requestedSource,
      ),
    ).toBe("preview-desktop");

    await screen.execute("hide-web", { action: "portal_hide", sessionKey: destination });
    await Promise.all(deliveries);
    await portal.waitFor({ state: "detached" });
    expect(await requester.gateway.getRequests("portal.close")).toHaveLength(0);
  });
});
