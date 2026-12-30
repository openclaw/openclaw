/* @vitest-environment jsdom */

import { createComponent, createSignal } from "solid-js";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { retainGatewayResponsePayload } from "../../../../../packages/gateway-client/src/protocol-request.js";
import type { ClawHubRecommendation } from "../../../../../src/shared/clawhub-recommendations.js";
import { createDeferred as deferred } from "../../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../../api/gateway-connect-errors.ts";
import { i18n } from "../../../i18n/index.ts";
import { prepareChatMessageRender } from "../../../lib/chat/message-display.ts";
import { normalizeMessage } from "../../../lib/chat/message-normalizer.ts";
import * as toast from "../../../lib/toast.ts";
import { gatewayHelloForMethods } from "../../../test-helpers/gateway-methods.ts";
import { useMockCleanup } from "../../../test-helpers/mock-cleanup.ts";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { createSolidApplicationContextProvider } from "../../../test-helpers/solid-application-context.tsx";
import { waitForSolid } from "../../../test-helpers/solid-settle.ts";
import { pluginInstallOperations } from "../../plugins/install-progress.ts";
import {
  createInspectResult,
  createPluginCapabilities,
  createClient,
  createContext,
  createGateway,
} from "../../plugins/plugins-page.test-support.ts";
import { subscribeClawHubCardUpdates } from "./chat-clawhub-card-updates.ts";
import { ChatClawHubCard } from "./chat-clawhub-card.tsx";
import { GroupedMessage } from "./chat-message-bubble-view.tsx";

const iconFetch = vi.hoisted(() => ({ catalog: vi.fn(), plugin: vi.fn() }));
vi.mock("../../plugins/icon-loader.ts", () => ({
  fetchCatalogIconBlobUrl: (...args: unknown[]) => iconFetch.catalog(...args),
  fetchPluginIconBlobUrl: (...args: unknown[]) => iconFetch.plugin(...args),
}));

const recommendation: ClawHubRecommendation = {
  type: "clawhub",
  kind: "plugin",
  id: "ch_d2hhdHNhcHA",
  name: "WhatsApp",
  description: "WhatsApp Web chats",
  official: true,
  installed: false,
};

const skillRecommendation: ClawHubRecommendation = {
  type: "clawhub",
  kind: "skill",
  id: "@openclaw/calendar",
  skillRef: "@openclaw/calendar",
  registry: "https://clawhub.ai",
  name: "Calendar",
  official: true,
  installed: false,
};

function part(card: ParentNode, name: string) {
  return card.querySelector<HTMLElement>(`.chat-clawhub-card__${name}`);
}

function expectPublisher(card: ParentNode, name: string) {
  const title = part(card, "name")!;
  const publisher = title.querySelector(".plugin-card-author");
  expect(publisher?.textContent).toBe("@openclaw");
  expect(title.textContent?.trim().startsWith(name)).toBe(true);
  expect(publisher?.nextElementSibling).toBe(title.querySelector(".plugin-official-badge"));
  expect(publisher?.tagName).toBe("SPAN");
}

function detail(
  installed: boolean,
  catalog: { official?: boolean; author?: string; imageUrl?: string; packageName?: string } = {},
  local: { pluginId?: string } = {},
) {
  return {
    plugin: {
      id: recommendation.id,
      catalog: { name: "WhatsApp", summary: "WhatsApp Web chats", official: true, ...catalog },
      local: { installed, action: installed ? "manage" : "install", ...local },
    },
    detail: { packageName: catalog.packageName ?? "@openclaw/whatsapp" },
  };
}

function mount(
  handler: (method: string, params: unknown) => Promise<unknown>,
  initialRecommendation: ClawHubRecommendation = recommendation,
  agentId = "main",
) {
  const { client, request } = createClient(handler);
  const harness = createGateway(client);
  const context = createContext(harness.gateway);
  const provider = createSolidApplicationContextProvider(context);
  const [currentRecommendation, setRecommendation] = createSignal(initialRecommendation);
  const mounted = mountSolid(
    () =>
      createComponent(ChatClawHubCard, {
        get recommendation() {
          return currentRecommendation();
        },
        agentId,
        sessionKey: "global",
      }),
    { wrapper: provider.wrapper },
  );
  const card = mounted.container.querySelector<HTMLElement>("openclaw-chat-clawhub-card")!;
  return { card, context, request, harness, client, unmount: mounted.unmount, setRecommendation };
}

describe("ClawHub chat recommendations", () => {
  beforeEach(async () => {
    await i18n.setLocale("en");
    iconFetch.catalog.mockReset().mockResolvedValue(null);
    iconFetch.plugin.mockReset().mockResolvedValue(null);
  });
  useMockCleanup({ clearBody: true, realTimers: true, unstubGlobals: true });

  it("shares card wakeups and skips snapshots that cannot change load admission", () => {
    const { client } = createClient(async () => detail(false));
    const harness = createGateway(client);
    const subscribe = vi.spyOn(harness.gateway, "subscribe");
    const documentListen = vi.spyOn(document, "addEventListener");
    const windowListen = vi.spyOn(window, "addEventListener");
    let visible = true;
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() =>
      visible ? "visible" : "hidden",
    );
    const notify = vi.fn();
    const stops = Array.from({ length: 100 }, () =>
      subscribeClawHubCardUpdates(harness.gateway, document, notify),
    );
    onTestFinished(() => stops.forEach((stop) => stop()));
    expect(subscribe).toHaveBeenCalledOnce();
    expect(documentListen.mock.calls.filter(([type]) => type === "visibilitychange")).toHaveLength(
      1,
    );
    expect(windowListen.mock.calls.filter(([type]) => type === "focus")).toHaveLength(1);

    harness.emit(client, true, { lastError: "Unrelated status", sessionKey: "another-session" });
    expect(notify).not.toHaveBeenCalled();
    harness.emit(client, false);
    expect(notify.mock.calls).toEqual(Array.from({ length: 100 }, () => [false]));
    notify.mockClear();
    window.dispatchEvent(new Event("focus"));
    expect(notify).not.toHaveBeenCalled();
    harness.emit(client, true);
    expect(notify).toHaveBeenCalledTimes(100);
    notify.mockClear();

    visible = false;
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("focus"));
    expect(notify).not.toHaveBeenCalled();
    visible = true;
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("focus"));
    window.dispatchEvent(new Event("focus"));
    expect(notify.mock.calls).toEqual(Array.from({ length: 300 }, () => [true]));

    notify.mockClear();
    stops.slice(0, 99).forEach((stop) => stop());
    window.dispatchEvent(new Event("focus"));
    expect(notify).toHaveBeenCalledOnce();
    stops[99]!();
    notify.mockClear();
    window.dispatchEvent(new Event("focus"));
    harness.emit(client, false);
    expect(notify).not.toHaveBeenCalled();
  });

  it("delivers a synchronous connection retirement when a callback replaces the snapshot", () => {
    const { client } = createClient(async () => detail(false));
    const harness = createGateway(client);
    let replaced = false;
    const stopFirst = subscribeClawHubCardUpdates(harness.gateway, document, () => {
      if (!replaced) {
        replaced = true;
        harness.emit(client, false, { lastError: "Nested publication" });
      }
    });
    const notify = vi.fn();
    const stopSecond = subscribeClawHubCardUpdates(harness.gateway, document, notify);
    onTestFinished(() => {
      stopFirst();
      stopSecond();
    });
    harness.emit(client, false);
    expect(notify).toHaveBeenCalledExactlyOnceWith(false);
  });

  it("isolates card callbacks and skips subscribers retired during the same wakeup", () => {
    const { client } = createClient(async () => detail(false));
    const harness = createGateway(client);
    const report = vi.fn();
    vi.stubGlobal("reportError", report);
    const retired = vi.fn();
    const surviving = vi.fn();
    let stopRetired = () => {};
    const failure = new Error("Card refresh failed");
    const stopFirst = subscribeClawHubCardUpdates(harness.gateway, document, () => {
      stopRetired();
      throw failure;
    });
    stopRetired = subscribeClawHubCardUpdates(harness.gateway, document, retired);
    const stopLast = subscribeClawHubCardUpdates(harness.gateway, document, surviving);
    onTestFinished(() => {
      stopFirst();
      stopRetired();
      stopLast();
    });
    harness.emit(client, false);
    expect(retired).not.toHaveBeenCalled();
    expect(surviving).toHaveBeenCalledExactlyOnceWith(false);
    expect(report).toHaveBeenCalledExactlyOnceWith(failure);
  });

  it.each([0, 1, 3])("shows %i ordered cards without a request", async (count) => {
    const { client, request } = createClient(async () => detail(false));
    const harness = createGateway(client);
    const context = createContext(harness.gateway);
    const cards = Array.from({ length: count }, (_, index) => ({
      ...recommendation,
      id: "ch_fixture" + index,
      name: "Fixture " + index,
      installed: index === 0,
      pluginId: "fixture-" + index,
      iconUrl: "https://example.invalid/fixture-" + index + ".png",
      loadOn: "interaction" as const,
    }));
    const preparation = prepareChatMessageRender({
      role: "assistant",
      content: [
        { type: "text", text: "**Welcome**\n\n**Matching apps**" },
        ...cards,
        { type: "text", text: "**Other options**\n\n**What would you like to do?**" },
      ],
    });
    const view = mountSolid(
      () =>
        createComponent(GroupedMessage, {
          preparation,
          messageKey: "dashboard:welcome",
          options: { isStreaming: false, showReasoning: false },
        }),
      { wrapper: createSolidApplicationContextProvider(context).wrapper },
    );
    await waitForSolid(() =>
      expect(view.container.querySelectorAll(".chat-clawhub-card__details")).toHaveLength(count),
    );
    expect(view.container.querySelectorAll(".chat-bubble")).toHaveLength(1);
    await waitForSolid(() =>
      expect(
        [
          ...view.container.querySelectorAll(
            ".chat-bubble :is(strong, .chat-clawhub-card__name > .text-ellipsis)",
          ),
        ].map((el) => el.textContent),
      ).toEqual([
        "Welcome",
        "Matching apps",
        ...cards.map((card) => card.name),
        "Other options",
        "What would you like to do?",
      ]),
    );
    harness.publishPlugins();
    window.dispatchEvent(new Event("focus"));
    document.dispatchEvent(new Event("visibilitychange"));
    harness.emit(client, false);
    harness.emit(client, true);
    await waitForSolid(() =>
      expect(view.container.querySelectorAll('.chat-clawhub-card[aria-busy="false"]')).toHaveLength(
        count,
      ),
    );
    expect(request).not.toHaveBeenCalled();
    expect(iconFetch.plugin).not.toHaveBeenCalled();
    expect(iconFetch.catalog).not.toHaveBeenCalled();
    expect(view.container.querySelectorAll(".chat-clawhub-card__installed")).toHaveLength(
      Math.min(1, count),
    );
    if (count === 3) {
      const clicked = view.container.querySelector('[data-clawhub-id="ch_fixture0"]')!;
      clicked.querySelector<HTMLButtonElement>("button.primary")!.click();
      harness.publishPlugins();
      window.dispatchEvent(new Event("focus"));
      await waitForSolid(() => expect(part(clicked, "install")).not.toBeNull());
      expect(request).toHaveBeenCalled();
      for (const [method, params] of request.mock.calls) {
        expect([method, params]).toEqual(["plugins.catalog.get", { id: "ch_fixture0" }]);
      }
      expect(iconFetch.plugin).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ pluginId: "fixture-0" }),
      );
      expect(iconFetch.catalog).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ iconUrl: cards[0]!.iconUrl }),
      );
    }
  });

  it.each([false, true])(
    "continues the clicked card's inline action (installed=%s)",
    async (installed) => {
      const catalog = deferred<ReturnType<typeof detail>>();
      const { card, request, harness, client, context } = mount(
        async (method) => {
          if (method === "plugins.catalog.get") {
            return catalog.promise;
          }
          if (method === "plugins.inspect") {
            return createInspectResult({
              mcpAuth: [{ serverName: "fixture", state: "requires-authorization" }],
            });
          }
          if (method === "mcp.authLogin") {
            return { done: true, status: "done" };
          }
          if (method === "plugins.install") {
            return { ok: true, restartRequired: false, plugin: { id: "fixture" } };
          }
          throw new Error("Unexpected method: " + method);
        },
        { ...recommendation, loadOn: "interaction", installed },
        "research",
      );
      harness.emit(client, false);
      harness.emit(client, true, {
        hello: gatewayHelloForMethods(["plugins.install", "plugins.inspect", "mcp.authLogin"]),
      });
      const primary = () => card.querySelector<HTMLButtonElement>("button.primary");
      await waitForSolid(() =>
        expect(primary()?.textContent).toBe(installed ? "Continue" : "Install"),
      );
      expect(request).not.toHaveBeenCalled();
      primary()!.click();
      primary()!.click();
      expect(request.mock.calls.map(([method, params]) => [method, params])).toEqual([
        ["plugins.catalog.get", { id: recommendation.id }],
      ]);
      catalog.resolve(
        detail(installed, { packageName: "@openclaw/fixture" }, { pluginId: "fixture" }),
      );
      const action = installed ? "mcp.authLogin" : "plugins.install";
      await waitForSolid(() =>
        expect(request.mock.calls.filter(([method]) => method === action)).toEqual([
          [
            action,
            {
              ...(installed
                ? { serverName: "fixture", sessionId: expect.any(String) }
                : { source: "clawhub", packageName: "@openclaw/fixture" }),
              sessionKey: "global",
              agentId: "research",
            },
            expect.anything(),
          ],
        ]),
      );
      expect(context.navigate).not.toHaveBeenCalled();
    },
  );

  it("keeps a clicked welcome card on live status when the Gateway reconnects", async () => {
    const { card, request, harness, client } = mount(
      async (method) => {
        if (method === "plugins.catalog.get") {
          return detail(true, { packageName: "@openclaw/fixture" }, { pluginId: "fixture" });
        }
        throw new Error("Unexpected method: " + method);
      },
      { ...recommendation, loadOn: "interaction", installed: false },
      "research",
    );
    const primary = () => card.querySelector<HTMLButtonElement>("button.primary");
    await waitForSolid(() => expect(primary()?.textContent).toBe("Install"));
    primary()!.click();
    await waitForSolid(() =>
      expect(card.querySelector(".chat-clawhub-card__installed")).not.toBeNull(),
    );
    harness.emit(client, false);
    harness.emit(client, true);
    await waitForSolid(() =>
      expect(request.mock.calls.map(([method]) => method)).toEqual([
        "plugins.catalog.get",
        "plugins.catalog.get",
      ]),
    );
    await waitForSolid(() =>
      expect(card.querySelector(".chat-clawhub-card__installed")).not.toBeNull(),
    );
    expect(primary()?.textContent).not.toBe("Install");
  });

  it("refreshes translated actions without reloading catalog status", async () => {
    const translate = i18n.t.bind(i18n);
    const subscribe = i18n.subscribe.bind(i18n);
    let notifyLocale: Parameters<typeof i18n.subscribe>[0] | undefined;
    let translated = false;
    vi.spyOn(i18n, "t").mockImplementation((key, params) =>
      translated && key === "pluginsPage.install" ? "Installieren" : translate(key, params),
    );
    vi.spyOn(i18n, "subscribe").mockImplementation((listener) => {
      notifyLocale = listener;
      return subscribe(listener);
    });
    const { card, request } = mount(async () => detail(false));
    await waitForSolid(() => expect(part(card, "install")?.textContent?.trim()).toBe("Install"));
    const reads = request.mock.calls.length;
    translated = true;
    notifyLocale!(i18n.getLocale());
    await waitForSolid(() =>
      expect(part(card, "install")?.textContent?.trim()).toBe("Installieren"),
    );
    expect(request).toHaveBeenCalledTimes(reads);
  });

  it("installs an official plugin from the card and leaves policy review to the plugin page", async () => {
    let installed = false;
    const notify = vi.spyOn(toast, "showToast").mockReturnValue(true);
    const { card, context, request } = mount(
      async (method) => {
        if (method === "plugins.install") {
          installed = true;
          return {
            ok: true,
            plugin: { id: "whatsapp" },
            restartRequired: false,
            warnings: ["Link a phone to finish setup."],
          };
        }
        return detail(installed, { author: "@openclaw" });
      },
      recommendation,
      "research",
    );
    await vi.waitFor(() => expect(part(card, "install")?.textContent?.trim()).toBe("Install"));
    expectPublisher(card, recommendation.name);
    await vi.waitFor(() => expect(part(card, "icon svg")).not.toBeNull());
    expect(card.querySelector("img, .skeleton")).toBeNull();
    expect(iconFetch.plugin).not.toHaveBeenCalled();
    expect(part(card, "dismiss")).toBeNull();
    part(card, "listing")!.click();
    expect(context.navigate).toHaveBeenLastCalledWith("plugins", {
      pathname: `/plugins/${recommendation.id}`,
      search: "",
    });
    vi.mocked(context.navigate).mockClear();

    part(card, "install")!.click();
    part(card, "install")!.click();
    await vi.waitFor(() => expect(part(card, "installed")?.textContent).toContain("Installed"));
    expect(request.mock.calls.filter(([method]) => method === "plugins.install")).toEqual([
      [
        "plugins.install",
        {
          source: "clawhub",
          packageName: "@openclaw/whatsapp",
          sessionKey: "global",
          agentId: "research",
        },
        expect.anything(),
      ],
    ]);
    expect(context.navigate).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ severity: "warning", message: "Link a phone to finish setup." }),
    );
    expect(part(card, "installed svg")).not.toBeNull();
    expect(part(card, "install")).toBeNull();
    expect(part(card, "dismiss")).toBeNull();
    expect(part(card, "listing")).not.toBeNull();

    const warned = mount(async (method) => {
      if (method === "plugins.install") {
        throw new GatewayRequestError({
          code: "INVALID_REQUEST",
          message: "Install policy warning",
          details: {
            installPolicyCode: "install_policy_warning_acknowledgement_required",
            targetName: "@openclaw/whatsapp",
            targetType: "plugin",
            requestMode: "install",
            reason: "ClawScan found issues to review.",
          },
        });
      }
      return detail(false);
    });
    await vi.waitFor(() => expect(part(warned.card, "install")).not.toBeNull());
    part(warned.card, "install")!.click();
    await vi.waitFor(() =>
      expect(warned.context.navigate).toHaveBeenLastCalledWith("plugins", {
        pathname: `/plugins/${recommendation.id}`,
        search: "",
      }),
    );
  });

  it("waits for the authorization URL before opening a tab and offers a primary link if blocked", async () => {
    await import("../../../components/wizard-step-controls.tsx");
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const progress = deferred<unknown>();
    const prompt = deferred<unknown>();
    const completion = deferred<unknown>();
    const next = vi
      .fn()
      .mockReturnValueOnce(progress.promise)
      .mockReturnValueOnce(prompt.promise)
      .mockReturnValue(completion.promise);
    const url = "https://authorization.example/connect";
    const { card, harness, client } = mount(async (method) => {
      if (method === "plugins.inspect") {
        return createInspectResult({
          mcpAuth: [{ serverName: "whatsapp", state: "requires-authorization" }],
        });
      }
      if (method === "mcp.authLogin") {
        return { done: false, status: "running" };
      }
      if (method === "wizard.next") {
        return next();
      }
      return detail(true, {}, { pluginId: "whatsapp" });
    });
    harness.emit(client, false);
    harness.emit(client, true, {
      hello: gatewayHelloForMethods(["plugins.inspect", "mcp.authLogin"]),
    });
    await waitForSolid(() => expect(part(card, "sign-in")?.textContent).toBe("Sign in"));
    part(card, "sign-in")!.click();
    await waitForSolid(() =>
      expect(part(card, "status")?.textContent).toContain("Waiting for authorization"),
    );
    expect.soft(open).not.toHaveBeenCalled();
    expect(part(card, "reopen")).toBeNull();

    progress.resolve({
      done: false,
      status: "running",
      step: { id: "login", type: "progress", executor: "gateway", externalUrl: url },
    });
    await waitForSolid(() => expect(part(card, "reopen")).not.toBeNull());
    expect(open).toHaveBeenCalledExactlyOnceWith(url, "_blank", "noopener,noreferrer");
    const link = part(card, "reopen");
    expect(document.querySelector("openclaw-modal-dialog")).toBeNull();
    expect(link?.hasAttribute("data-link-reader-external")).toBe(true);
    expect(link?.getAttribute("href")).toBe(url);
    expect(link?.getAttribute("target")).toBe("_blank");
    expect(link?.textContent).toBe("Reopen authorization");
    expect([...card.querySelectorAll(".chat-clawhub-card__actions .primary")]).toEqual([link]);
    prompt.resolve({
      done: false,
      status: "running",
      step: { id: "callback", type: "text", executor: "client", externalUrl: url },
    });
    await waitForSolid(() =>
      expect(document.querySelector("openclaw-modal-dialog input")).not.toBeNull(),
    );
  });

  it.each(["requires-authorization", "pending-authorization", "unauthenticated"] as const)(
    "offers sign-in for an installed plugin until its account is connected (%s)",
    async (unauthorized) => {
      const refreshed = deferred<ReturnType<typeof createInspectResult>>();
      let completed = false;
      const { card, context, request, harness, client } = mount(
        async (method) => {
          if (method === "plugins.inspect") {
            return completed
              ? refreshed.promise
              : createInspectResult({ mcpAuth: [{ serverName: "whatsapp", state: unauthorized }] });
          }
          if (method === "mcp.authLogin") {
            completed = true;
            return { done: true, status: "done" };
          }
          return detail(true, {}, { pluginId: "whatsapp" });
        },
        recommendation,
        "research",
      );
      await vi.waitFor(() => expect(part(card, "installed")?.textContent).toContain("Installed"));
      expect(request.mock.calls.some(([method]) => method === "plugins.inspect")).toBe(false);

      const hello = gatewayHelloForMethods(["plugins.inspect", "mcp.authLogin"]);
      harness.emit(client, false);
      harness.emit(client, true, { hello });
      await vi.waitFor(() => expect(part(card, "sign-in")?.textContent?.trim()).toBe("Sign in"));
      expect(request).toHaveBeenCalledWith(
        "plugins.inspect",
        { pluginId: "whatsapp" },
        expect.anything(),
      );
      expect(part(card, "status")?.textContent?.trim()).toBe("Installed");
      expect(part(card, "installed svg")).not.toBeNull();
      expect(part(card, "status .btn__spinner")).toBeNull();
      part(card, "sign-in")!.click();
      await waitForSolid(() =>
        expect(request).toHaveBeenCalledWith(
          "mcp.authLogin",
          {
            serverName: "whatsapp",
            sessionId: expect.any(String),
            sessionKey: "global",
            agentId: "research",
          },
          expect.anything(),
        ),
      );
      expect(context.navigate).not.toHaveBeenCalled();

      await waitForSolid(() =>
        expect(request.mock.calls.filter(([method]) => method === "plugins.inspect")).toHaveLength(
          2,
        ),
      );
      expect(part(card, "status")?.textContent).not.toContain("Signed in");
      refreshed.resolve(
        createInspectResult({ mcpAuth: [{ serverName: "whatsapp", state: "authorized" }] }),
      );
      await waitForSolid(() => expect(part(card, "installed")?.textContent).toBe("Signed in"));
      expect(part(card, "installed svg")).not.toBeNull();
      expect(part(card, "sign-in")).toBeNull();
      const settings = card.querySelector<HTMLButtonElement>("button.primary")!;
      expect(settings.textContent).toBe("Settings");
      settings.click();
      expect(context.navigate).toHaveBeenLastCalledWith("plugin-settings", {
        pathname: "/settings/plugins/whatsapp",
        search: "?view=settings",
      });
    },
  );

  it.each([
    [true, "Sign-in session ended"],
    [false, "Couldn’t finish sign-in"],
  ])(
    "describes a stopped sign-in without reporting a lost connection (missing=%s)",
    async (missing, label) => {
      vi.spyOn(window, "open").mockReturnValue(null);
      const { card, harness, client } = mount(async (method) => {
        if (method === "plugins.inspect") {
          return createInspectResult({
            mcpAuth: [{ serverName: "fixture-calendar", state: "pending-authorization" }],
          });
        }
        if (method === "mcp.authLogin") {
          return { done: false, status: "running" };
        }
        if (method === "wizard.next") {
          if (missing) {
            throw new GatewayRequestError({
              code: "INVALID_REQUEST",
              message: "Fictional wizard is no longer present",
              details: { code: "WIZARD_NOT_FOUND" },
            });
          }
          return { done: true, status: "error", error: "Fictional wizard failed" };
        }
        return detail(true, {}, { pluginId: "fixture-calendar" });
      });
      harness.emit(client, false);
      harness.emit(client, true, {
        hello: gatewayHelloForMethods(["plugins.inspect", "mcp.authLogin", "wizard.next"]),
      });
      await vi.waitFor(() => expect(part(card, "sign-in")?.textContent?.trim()).toBe("Sign in"));
      part(card, "sign-in")!.click();
      await vi.waitFor(() => expect(part(card, "retry")?.textContent?.trim()).toBe("Retry"));
      expect(part(card, "status")?.textContent?.trim()).toBe(label);
      expect(part(card, "details")?.textContent?.trim()).toBe("Details");
      expect(part(card, "manage")).toBeNull();
    },
  );

  it.each(["install", "unavailable"])(
    "only offers community installation when the catalog allows it (%s)",
    async (action) => {
      const result = detail(false, { official: false });
      result.plugin.local.action = action;
      const { card, context, request } = mount(async () => result);
      await vi.waitFor(() =>
        expect(part(card, action === "install" ? "install" : "status")?.textContent?.trim()).toBe(
          action === "install" ? "Install" : "Not available to install",
        ),
      );
      expect(part(card, "status")?.textContent?.trim()).toBe(
        action === "install" ? "Ready to install" : "Not available to install",
      );
      expect(card.querySelector(".plugin-official-badge")).toBeNull();
      expect(part(card, "dismiss")).toBeNull();
      if (action === "install") {
        part(card, "install")!.click();
      } else {
        expect(part(card, "install")).toBeNull();
        part(card, "details")!.click();
      }
      expect(context.navigate).toHaveBeenLastCalledWith("plugins", {
        pathname: `/plugins/${recommendation.id}`,
        search: action === "install" ? "?action=install" : "",
      });
      expect(request.mock.calls.some(([method]) => method === "plugins.install")).toBe(false);
    },
  );

  it.each(["install", "reload", "manual"] as const)(
    "only retries safe unsaved installations directly in chat (%s)",
    async (recovery) => {
      let installed = false;
      const runtime = {
        phase: "drain",
        committed: false,
        pluginIds: ["whatsapp"],
        generation: 1,
        operationId: "wa",
      };
      const details =
        recovery === "install"
          ? { pluginInstallRejected: true }
          : {
              persistence: { operation: "install", pluginId: "whatsapp" },
              runtime,
              retryActivation: recovery === "reload",
            };
      const error = new GatewayRequestError({
        code: "UNAVAILABLE",
        message: "Install failed",
        details,
      });
      retainGatewayResponsePayload(error, undefined);
      const { card, context, request, harness } = mount(async (method) => {
        if (method === "plugins.install") {
          throw error;
        }
        return detail(installed, {}, { pluginId: "whatsapp" });
      });
      const installs = () => request.mock.calls.filter(([method]) => method === "plugins.install");
      await waitForSolid(() => expect(part(card, "install")).not.toBeNull());
      part(card, "install")!.click();
      if (recovery === "install") {
        await waitForSolid(() => expect(part(card, "retry")?.textContent).toBe("Retry"));
        const retry = pluginInstallOperations(context.gateway).progress.get(
          "install:" + recommendation.id,
        )?.retry;
        expect(retry).toEqual({
          kind: "install",
          request: { source: "clawhub", packageName: "@openclaw/whatsapp" },
        });
        part(card, "retry")!.click();
        await waitForSolid(() => expect(installs()).toHaveLength(2));
        expect(context.navigate).not.toHaveBeenCalled();
        return;
      }
      const receipt = () =>
        pluginInstallOperations(context.gateway).progress.get("install:" + recommendation.id);
      for (const state of ["status", "installed"]) {
        await waitForSolid(() => expect(part(card, state)?.textContent).toBe("Installation saved"));
        expect(receipt()?.retry?.kind).toBe(recovery === "reload" ? "reload" : undefined);
        const primary = card.querySelector<HTMLButtonElement>("button.primary")!;
        expect(primary.textContent).toBe("Manage");
        primary.click();
        expect(context.navigate).toHaveBeenLastCalledWith("plugins", {
          pathname: `/plugins/${recommendation.id}`,
          search: "",
        });
        vi.mocked(context.navigate).mockClear();
        if (!installed) {
          installed = true;
          harness.publishPlugins();
        }
      }
      expect(installs()).toHaveLength(1);
      expect(request.mock.calls.some(([method]) => method === "plugins.reload")).toBe(false);
    },
  );

  it("supersedes a finished install failure when authoritative catalog state recovers elsewhere", async () => {
    let installed = false;
    const failure = new Error("Connection lost before the installation receipt");
    const { card, context, client, harness } = mount(async (method) => {
      if (method === "plugins.install") {
        throw failure;
      }
      return detail(installed);
    });
    await waitForSolid(() => expect(part(card, "install")).not.toBeNull());
    const installations = pluginInstallOperations(context.gateway);
    await expect(
      installations.run(
        client,
        { source: "npm", spec: "calendar" },
        "install:" + recommendation.id,
      ),
    ).rejects.toBe(failure);
    await waitForSolid(() =>
      expect(part(card, "status")?.textContent).toBe("Installation status unknown"),
    );
    installed = true;
    harness.publishPlugins();
    await waitForSolid(() => expect(part(card, "status")?.textContent).toBe("Installed"));
    expect(part(card, "retry")).toBeNull();
    expect(part(card, "manage")?.textContent).toBe("Manage");
    expect(installations.progress.has("install:" + recommendation.id)).toBe(false);
  });

  it.each(["connection", "plugin generation"] as const)(
    "rejects old status responses after the %s changes",
    async (boundary) => {
      const old = deferred<ReturnType<typeof detail>>();
      let pending = true;
      const { card, harness, request, client } = mount(() =>
        pending ? old.promise : Promise.resolve(detail(false)),
      );
      await vi.waitFor(() => expect(request).toHaveBeenCalled());
      expect(card.querySelector(".skeleton")).not.toBeNull();
      expect(part(card, "status")?.textContent).toContain("Checking installation");
      expect(part(card, "status .btn__spinner")).not.toBeNull();
      if (boundary === "connection") {
        const next = createClient(async () => detail(false));
        harness.emit(next.client, true);
      } else {
        pending = false;
        harness.emit(client, true, {
          pluginCapabilities: createPluginCapabilities(1),
        });
      }
      await vi.waitFor(() => expect(part(card, "install")).not.toBeNull());
      old.resolve(detail(true));
      await old.promise;
      await Promise.resolve();
      expect(part(card, "installed")).toBeNull();
    },
  );

  it("retains detail-only decoded artwork through pending, failed, and retried status refreshes", async () => {
    vi.useFakeTimers();
    const refresh = deferred<ReturnType<typeof detail>>();
    const retry = deferred<ReturnType<typeof detail>>();
    const result = detail(true, { imageUrl: "https://example.com/detail.png" });
    iconFetch.catalog.mockResolvedValue("blob:detail-artwork");
    let response = Promise.resolve(result);
    const { card, harness, client } = mount(() => response, { ...recommendation, installed: true });
    await vi.advanceTimersByTimeAsync(0);
    const image = card.querySelector("img")!;
    image.dispatchEvent(new Event("load"));
    await vi.advanceTimersByTimeAsync(0);
    response = refresh.promise;
    harness.emit(client, true, {
      pluginCapabilities: createPluginCapabilities(1),
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(part(card, "status-skeleton")).not.toBeNull();
    expect(card.querySelector("img")?.getAttribute("src")).toBe("blob:detail-artwork");
    expect(card.querySelector("img")?.hidden).toBe(false);
    expect(part(card, "icon.skeleton")).toBeNull();

    refresh.reject(new Error("Catalog temporarily unavailable"));
    await vi.advanceTimersByTimeAsync(0);
    expect(card.textContent).toContain("Status unavailable");
    expect(card.querySelector("img")?.getAttribute("src")).toBe("blob:detail-artwork");
    expect(card.querySelector("img")?.hidden).toBe(false);
    expect(part(card, "installed")).toBeNull();
    expect(iconFetch.catalog).toHaveBeenCalledOnce();

    response = retry.promise;
    part(card, "retry")!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(part(card, "status-skeleton")).not.toBeNull();
    expect(part(card, "dismiss")).toBeNull();
    expect(part(card, "installed")).toBeNull();
    expect(part(card, "install")).toBeNull();
    expect(card.querySelector("img")).toBe(image);
    expect(image.hidden).toBe(false);
    expect(iconFetch.catalog).toHaveBeenCalledOnce();

    retry.resolve(detail(false, { imageUrl: "https://example.com/detail.png" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(part(card, "status-skeleton")).toBeNull();
    expect(part(card, "install")).not.toBeNull();
    expect(card.querySelector("img")).toBe(image);
    expect(image.hidden).toBe(false);
    expect(iconFetch.catalog).toHaveBeenCalledOnce();
    expect(part(card, "dismiss")).toBeNull();
  });

  it.each(["before", "after"] as const)(
    "recovers an early catalog miss returned %s URL admission",
    async (timing) => {
      vi.useFakeTimers();
      const status = deferred<ReturnType<typeof detail>>();
      const iconUrl = "https://example.com/readmitted.png";
      const early = deferred<string | null>();
      iconFetch.catalog.mockReturnValueOnce(early.promise).mockResolvedValueOnce("blob:readmitted");
      const { card } = mount(() => status.promise, { ...recommendation, iconUrl });
      await vi.advanceTimersByTimeAsync(0);
      expect(iconFetch.catalog).toHaveBeenCalledOnce();
      if (timing === "before") {
        early.resolve(null);
        await vi.advanceTimersByTimeAsync(0);
      }
      const result = detail(false, { imageUrl: iconUrl });
      status.resolve(result);
      await vi.advanceTimersByTimeAsync(0);
      if (timing === "after") {
        early.resolve(null);
        await vi.advanceTimersByTimeAsync(0);
      }

      expect(iconFetch.catalog).toHaveBeenCalledTimes(2);
      expect(card.querySelector("img")?.getAttribute("src")).toBe("blob:readmitted");
      card.querySelector("img")!.dispatchEvent(new Event("load"));
      await vi.advanceTimersByTimeAsync(0);
      expect(part(card, "icon.skeleton")).toBeNull();
    },
  );

  it.each(["recommendation", "gateway", "disconnect"] as const)(
    "aborts and releases stale artwork after %s replacement",
    async (boundary) => {
      vi.useFakeTimers();
      const NativeUrl = URL;
      const revokeObjectURL = vi.fn();
      vi.stubGlobal(
        "URL",
        class extends NativeUrl {
          static override revokeObjectURL = revokeObjectURL;
        },
      );
      const pending = deferred<string>();
      iconFetch.catalog.mockReturnValueOnce(pending.promise).mockResolvedValue(null);
      const oldResult = detail(false, { imageUrl: "https://example.com/old.png" });
      let current = oldResult;
      const { card, harness, unmount, setRecommendation } = mount(async () => current);
      await vi.advanceTimersByTimeAsync(0);
      const { signal } = iconFetch.catalog.mock.calls[0]![0] as { signal: AbortSignal };
      if (boundary === "recommendation") {
        current = detail(false);
        current.plugin.id = "ch_cmVwbGFjZW1lbnQ";
        current.plugin.catalog.name = "Replacement";
        setRecommendation({ ...recommendation, id: current.plugin.id, name: "Replacement" });
      } else if (boundary === "gateway") {
        const next = createClient(async () => detail(false));
        harness.emit(next.client, true);
      } else {
        unmount();
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(signal.aborted).toBe(true);
      pending.resolve("blob:stale-artwork");
      await vi.advanceTimersByTimeAsync(0);
      expect(revokeObjectURL).toHaveBeenCalledWith("blob:stale-artwork");
      expect(card.querySelector('img[src="blob:stale-artwork"]')).toBeNull();
    },
  );

  it.each([
    ["catalog", true],
    ["plugin", true],
    ["catalog", false],
    ["plugin", false],
  ] as const)(
    "decodes %s artwork independently of status (known=%s) and clears failed images",
    async (owner, known) => {
      const pending = deferred<string>();
      const status = deferred<ReturnType<typeof detail>>();
      const iconUrl = "https://example.com/icon.png";
      iconFetch[owner].mockReturnValue(pending.promise);
      const result = detail(
        owner === "plugin",
        owner === "catalog" ? { imageUrl: iconUrl } : {},
        owner === "plugin" ? { pluginId: "custom-channel" } : {},
      );
      const { card } = mount(() => status.promise, {
        ...recommendation,
        ...(known ? (owner === "catalog" ? { iconUrl } : { pluginId: "custom-channel" }) : {}),
      });
      if (!known) {
        status.resolve(result);
      }
      await vi.waitFor(() => {
        expect(iconFetch[owner]).toHaveBeenCalledOnce();
        expect(Boolean(part(card, "status-skeleton"))).toBe(known);
      });
      expect(part(card, "icon.skeleton")).not.toBeNull();
      pending.resolve("blob:whatsapp-icon");
      await vi.waitFor(() =>
        expect(card.querySelector("img")?.getAttribute("src")).toBe("blob:whatsapp-icon"),
      );
      expect(part(card, "icon.skeleton")).not.toBeNull();
      const image = card.querySelector("img")!;
      image.dispatchEvent(new Event("load"));
      await vi.waitFor(() => expect(part(card, "icon.skeleton")).toBeNull());
      expect(image.hidden).toBe(false);
      if (known) {
        expect(part(card, "status-skeleton")).not.toBeNull();
        expect(part(card, "install")).toBeNull();
        status.resolve(result);
      }
      await vi.waitFor(() =>
        expect(card.querySelector("[aria-busy]")?.getAttribute("aria-busy")).toBe("false"),
      );
      image.dispatchEvent(new Event("error"));
      await vi.waitFor(() => expect(card.querySelector("img")).toBeNull());
      expect(card.querySelector(".skeleton")).toBeNull();
      expect(part(card, "icon svg")).not.toBeNull();
    },
  );

  it.each(["stalled secondary", "failed primary"] as const)(
    "retains usable artwork with a %s image",
    async (failure) => {
      const catalog = deferred<string | null>();
      iconFetch.catalog.mockReturnValue(catalog.promise);
      iconFetch.plugin.mockResolvedValue("blob:package");
      const result = detail(
        true,
        {
          packageName: "@openclaw/whatsapp",
          imageUrl: "https://example.com/catalog.png",
        },
        { pluginId: "whatsapp" },
      );
      const { card } = mount(async () => result);
      await vi.waitFor(() =>
        expect(card.querySelector("img")?.getAttribute("src")).toBe("blob:package"),
      );
      if (failure === "stalled secondary") {
        card.querySelector("img")!.dispatchEvent(new Event("load"));
        await vi.waitFor(() => expect(card.querySelector(".skeleton")).toBeNull());
        expect(card.querySelector("img")!.hidden).toBe(false);
      } else {
        card.querySelector("img")!.dispatchEvent(new Event("error"));
        catalog.resolve("blob:catalog");
        await vi.waitFor(() =>
          expect(card.querySelector("img")?.getAttribute("src")).toBe("blob:catalog"),
        );
        card.querySelector("img")!.dispatchEvent(new Event("error"));
        await vi.waitFor(() => expect(part(card, "icon svg")).not.toBeNull());
        expect(card.querySelector(".skeleton")).toBeNull();
      }
      catalog.resolve(null);
    },
  );

  it("retains validated assistant cards and rejects cards pasted into a user message", () => {
    expect(normalizeMessage({ role: "assistant", content: [recommendation] }).content).toEqual([
      recommendation,
    ]);
    const community = { ...recommendation, official: false };
    expect(normalizeMessage({ role: "assistant", content: [community] }).content).toEqual([
      community,
    ]);
    expect(normalizeMessage({ role: "user", content: [recommendation] }).content).toEqual([]);
    expect(
      normalizeMessage({ role: "assistant", content: [{ ...recommendation, installed: "yes" }] })
        .content,
    ).toEqual([]);
  });

  it.each([
    ["https://other.example", "@openclaw/calendar"],
    ["https://clawhub.ai", "@other/calendar"],
    [undefined, undefined],
  ] as const)(
    "loads the saved skill without transferring its badge to %s %s",
    async (registry, installRef) => {
      const { card } = mount(
        async (method) =>
          method === "skills.detail"
            ? {
                registry,
                installRef,
                skill: { slug: "calendar", displayName: "Updated Calendar" },
                owner: { handle: "openclaw" },
              }
            : { skills: [] },
        skillRecommendation,
        "research",
      );
      await vi.waitFor(() => expect(part(card, "name")?.textContent).toContain("Updated Calendar"));
      expect(part(card, "install")).not.toBeNull();
      expect(card.querySelector(".plugin-official-badge")).toBeNull();
    },
  );

  it.each([
    ["https://clawhub.ai", undefined, true, true],
    ["https://other.example", undefined, false, true],
    ["https://clawhub.ai", "skills-sh:openclaw/skills/calendar", false, true],
    ["https://other.example", undefined, false, undefined],
    ["https://other.example", undefined, false, false],
  ] as const)(
    "matches native skill identity (%s, %s, installed %s, official %s) and keeps its agent in the detail link",
    async (registry, requestedReference, installed, isOfficial) => {
      const skill = skillRecommendation;
      const { card, context } = mount(
        async (method) =>
          method === "skills.detail"
            ? {
                registry: skill.registry,
                installRef: skill.skillRef,
                skill: { displayName: "Calendar", isOfficial },
                owner: { handle: "openclaw" },
              }
            : {
                skills: [
                  {
                    clawhub: {
                      status: "linked",
                      valid: true,
                      registry,
                      requestedReference,
                      ownerHandle: "openclaw",
                      slug: "calendar",
                    },
                  },
                ],
              },
        skill,
        "research",
      );
      await vi.waitFor(() =>
        expect(
          card.querySelector(
            installed ? ".chat-clawhub-card__installed" : ".chat-clawhub-card__install",
          ),
        ).not.toBeNull(),
      );
      expect(Boolean(part(card, "installed"))).toBe(installed);
      expect(Boolean(card.querySelector(".plugin-official-badge"))).toBe(
        isOfficial ?? skill.official,
      );
      expectPublisher(card, skill.name);
      part(card, "listing")!.click();
      expect(context.navigate).toHaveBeenCalledWith("skills", {
        pathname: "/skills/clawhub/@openclaw/calendar",
        search: "?agent=research",
      });
      if (!installed) {
        expect(part(card, "dismiss")).toBeNull();
        expect(part(card, "install")?.textContent?.trim()).toBe("Install");
        vi.mocked(context.navigate).mockClear();
        part(card, "install")!.click();
        expect(context.navigate).toHaveBeenCalledWith("skills", {
          pathname: "/skills/clawhub/@openclaw/calendar",
          search: "?agent=research",
        });
      }
    },
  );
});
