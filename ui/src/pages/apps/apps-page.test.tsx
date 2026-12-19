/* @vitest-environment jsdom */

import { getQueriesForElement } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { ApplicationContext } from "../../app/context-types.ts";
import { McpAppView } from "../../components/mcp-app-view-lazy.ts";
import { i18n } from "../../i18n/index.ts";
import { createApplicationGateway } from "../../test-helpers/application-context-fixtures.ts";
import {
  createGatewayRequestMock,
  createTestGatewayClient,
} from "../../test-helpers/gateway-client.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { cleanupSolid, mountSolid } from "../../test-helpers/mount-solid.ts";
import { createSolidApplicationContextProvider } from "../../test-helpers/solid-application-context.tsx";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import type { ChatPaneProps } from "../chat/chat-pane-inputs.ts";
import { AppsPage } from "./apps-page.tsx";

// mock-isolation: Keep the conversation boundary real without starting the chat runtime.
vi.mock("../chat/chat-pane.tsx", async () => {
  const { defineSolidBridge } = await import("../../lib/solid-bridge.ts");
  const { useApplication } = await import("../../lib/reactive/context.ts");
  const { chatPaneProperties } = await import("../chat/chat-pane-inputs.ts");
  return {
    ChatPaneView: defineSolidBridge<ChatPaneProps>(
      "openclaw-chat-pane",
      () => {
        useApplication();
        return null;
      },
      { properties: chatPaneProperties },
    ),
  };
});
// mock-isolation: The chat route's styles and page registration are covered by browser CI.
vi.mock("../chat/route-entry.ts", () => ({}));

beforeEach(async () => {
  await i18n.setLocale("en");
});

function mountApps(
  discovered: Promise<void>,
  options: { selectedId?: string; sessionKey?: string } = {},
) {
  const [search, setSearch] = createSignal("");
  const { gateway, publish } = createApplicationGateway();
  const request = createGatewayRequestMock(async () => {
    await discovered;
    return {
      servers: [
        {
          serverName: "parts",
          label: "Parts library",
          entrypoints: [
            {
              title: "Library",
              toolName: "library",
              resourceUri: "ui://parts/library",
              entrypoint: { type: "global" },
            },
          ],
        },
      ],
    };
  });
  publish({
    ...gateway.snapshot,
    client: createTestGatewayClient(request),
    phase: "connected",
    sessionKey: options.sessionKey ?? "agent:main:one",
    hello: gatewayHelloForMethods(["mcp.app.discover"]),
  });
  // The fixture supplies the discovery, navigation and selection capabilities used here.
  const context = {
    gateway,
    navigate: vi.fn(),
    agentSelection: {
      state: { selectedId: options.selectedId ?? "main" },
      subscribe: () => () => {},
    },
    sessions: { describe: async () => ({ session: { key: "agent:main:one" } }) },
  } as unknown as ApplicationContext;
  const mounted = mountSolid(() => <AppsPage appSearch={search()} />, {
    wrapper: createSolidApplicationContextProvider(context).wrapper,
  });
  return { ...mounted, setSearch, request };
}

it("loads app view and conversation alongside discovery, retries errors, and retires a closed route", async () => {
  const first = createDeferred();
  const retry = createDeferred();
  const discovered = createDeferred();
  const appView = createDeferred<typeof import("../../components/mcp-app-view.tsx")>();
  const preload = vi.spyOn(McpAppView, "preload").mockReturnValue(appView.promise);
  const started = vi.fn();
  function mockLoad(pending: Promise<void>) {
    // mock-isolation: Hold or reject the actual lazy region import at its external boundary.
    vi.doMock("./apps-conversation.tsx", async (importOriginal) => {
      started();
      await pending;
      return importOriginal<typeof import("./apps-conversation.tsx")>();
    });
  }
  mockLoad(first.promise);
  const mounted = mountApps(discovered.promise);
  const { container, setSearch } = mounted;
  await waitForSolid(() => expect(container.querySelector(".apps-page")).not.toBeNull());
  expect(started).not.toHaveBeenCalled();
  expect(preload).not.toHaveBeenCalled();

  setSearch("?server=parts&tool=library");
  await waitForSolid(() => expect(started).toHaveBeenCalledOnce());
  expect(preload).toHaveBeenCalledOnce();
  expect(container.querySelector('[role="status"]')?.textContent).toContain("Loading");
  expect(container.querySelector("openclaw-chat-pane")).toBeNull();
  appView.reject(new Error("App view preload failed"));
  await expect(appView.promise).rejects.toThrow("App view preload failed");
  await waitForSolid(() => {
    expect(container.querySelector('[role="status"]')?.textContent).toContain("Loading");
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });
  first.reject(new Error("Conversation download failed"));
  await waitForSolid(() =>
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Conversation download failed",
    ),
  );

  mockLoad(retry.promise);
  mounted.getByRole("button", { name: "Try again" }).click();
  await waitForSolid(() => expect(started).toHaveBeenCalledTimes(2));
  expect(container.querySelector("openclaw-chat-pane")).toBeNull();
  setSearch("");
  await waitForSolid(() => expect(container.querySelector(".apps-page")).not.toBeNull());
  retry.reject(new Error("Retired conversation download"));
  await expect(import("./apps-conversation.tsx")).rejects.toThrow();
  await waitForSolid(() => expect(container.querySelector('[role="alert"]')).toBeNull());

  mockLoad(Promise.resolve());
  setSearch("?server=parts&tool=library");
  await waitForSolid(() => expect(started).toHaveBeenCalledTimes(3));
  expect(container.querySelector("openclaw-chat-pane")).toBeNull();
  discovered.resolve();
  await waitForSolid(() =>
    expect(container.querySelector("openclaw-chat-pane")?.mcpAppLaunch).toMatchObject({
      sessionKey: "agent:main:one",
      serverName: "parts",
    }),
  );
  const pane = container.querySelector("openclaw-chat-pane")!;
  expect(pane.className).toBe("mcp-app-conversation");
  expect(container.querySelector(".hub-page-header")).toBeNull();
  expect(mounted.queryByRole("button", { name: "Close app" })).toBeNull();
  expect(pane.paneId).toBe("plugin-app");
  expect(pane.active).toBe(true);
  expect(pane.presentationId).toBe("plugin-app:agent:main:one");
  setSearch("?server=parts&tool=library&path=/updated");
  await waitForSolid(() => expect(pane.mcpAppLaunch?.deepLink).toBe("/updated"));
  expect(container.querySelector("openclaw-chat-pane")).toBe(pane);
  expect(container.querySelector('[role="alert"]')).toBeNull();
});

it("does not suggest sign-in when no session was available for discovery", async () => {
  const mounted = mountApps(Promise.resolve(), { sessionKey: "" });
  mounted.setSearch("?plugin=issues&tool=show");
  await waitForSolid(() => expect(mounted.getByRole("alert").textContent).not.toContain("sign in"));
  expect(mounted.request).not.toHaveBeenCalled();
});

it("offers sign-in recovery for a missing app but not for a bad link to an available app", async () => {
  const mounted = mountApps(Promise.resolve());
  mounted.setSearch("?plugin=issues&tool=show");
  await waitForSolid(() => expect(mounted.getByRole("alert").textContent).toContain("new chat"));
  expect(mounted.container.querySelector("openclaw-chat-pane")).toBeNull();
  mounted.setSearch("?server=parts&tool=unknown");
  await waitForSolid(() =>
    expect(mounted.getByRole("alert").textContent).toBe(
      "OpenClaw couldn’t open an app from this link.",
    ),
  );
});

it("discovers the session's agent while selection is switching", async () => {
  const discovered = createDeferred();
  const mounted = mountApps(discovered.promise, {
    selectedId: "claude",
    sessionKey: "agent:main:main",
  });
  mounted.setSearch("?server=parts&tool=library");

  await waitForSolid(() => expect(mounted.request).toHaveBeenCalledOnce());
  expect(mounted.request).toHaveBeenCalledWith("mcp.app.discover", {
    sessionKey: "agent:main:main",
    agentId: "main",
  });
  discovered.resolve();
  await waitForSolid(() =>
    expect(mounted.container.querySelector("openclaw-chat-pane")?.mcpAppLaunch).toMatchObject({
      sessionKey: "agent:main:main",
      agentId: "main",
      serverName: "parts",
    }),
  );
});

afterEach(() => {
  cleanupSolid();
  vi.restoreAllMocks();
  vi.doUnmock("./apps-conversation.tsx");
});

describe("AppsPage", () => {
  it("names the page with one level-one heading", () => {
    const provider = createSolidApplicationContextProvider({
      gateway: createApplicationGateway().gateway,
      agentSelection: {
        state: { selectedId: null },
        intentRevision: 0,
        subscribe: () => () => undefined,
      },
      navigate: () => undefined,
    } as unknown as ApplicationContext);
    const { container } = mountSolid(() => <AppsPage />, { wrapper: provider.wrapper });
    flush();

    const page = getQueriesForElement(container);
    expect(page.getByRole("heading", { level: 1, name: "Apps" })).toBeTruthy();
    expect(container.querySelectorAll("h1")).toHaveLength(1);
    expect(page.getByRole("heading", { name: "Plugins and ClawHub" })).toBeTruthy();
    expect(page.getByText("Chrome extension")).toBeTruthy();
  });
});
