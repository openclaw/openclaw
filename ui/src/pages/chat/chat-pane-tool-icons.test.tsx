/* @vitest-environment jsdom */
/* @vitest-environment-options {"url":"http://chat-pane-tool-icons.test/"} */
import { expectDefined } from "@openclaw/normalization-core/expect";
import { flush } from "solid-js";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import type { GatewaySessionRow } from "../../api/types.ts";
import { BROWSER_PANEL_TOGGLE_EVENT } from "../../components/panel-toggle-contract.ts";
import { ApplicationProvider } from "../../lib/reactive/context.ts";
import { createApplicationContextProvider } from "../../test-helpers/application-context.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { mockDocumentVisibility } from "../../test-helpers/mock-cleanup.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import * as iconLoader from "../plugins/icon-loader.ts";
import { createMountedPanes } from "./chat-pane-mounted.test-support.ts";
import { ChatPaneView } from "./chat-pane.tsx";
import {
  installTranscriptDomMocks,
  resetTranscriptTestDom,
} from "./components/chat-transcript.test-support.ts";

afterEach(() => vi.restoreAllMocks());

const sessionKey = "agent:main:older-chat";

function mountHistory(messages: unknown[]) {
  const discovery = Promise.withResolvers<void>();
  installTranscriptDomMocks();
  onTestFinished(resetTranscriptTestDom);
  const sessionInfo: GatewaySessionRow = {
    key: sessionKey,
    kind: "direct",
    updatedAt: 1,
    agentId: "main",
    sessionId: "older-session",
  };
  const history = async () => ({
    sessionInfo,
    sessionId: sessionInfo.sessionId,
    messages,
  });
  const fixture = createMountedPanes([], "main", undefined, {
    "chat.history": history,
    "chat.startup": history,
  });
  const snapshot = fixture.context.gateway.snapshot;
  fixture.pane.applyGatewaySnapshot({
    ...snapshot,
    hello: gatewayHelloForMethods([
      ...(snapshot.hello?.features?.methods ?? []),
      "plugins.list",
      "tools.effective",
    ]),
  });
  const client = expectDefined(fixture.context.gateway.snapshot.client, "pane Gateway client");
  const originalRequest = client.request.bind(client);
  const request = vi.spyOn(client, "request").mockImplementation(async (method, ...args) => {
    if (method === "tools.effective") {
      return {
        agentId: "main",
        profile: "full",
        groups: [
          {
            id: "plugin",
            label: "Tools",
            source: "plugin",
            tools: [
              {
                id: "example_tool",
                label: "Example",
                description: "",
                rawDescription: "",
                pluginId: "example",
                source: "plugin",
              },
            ],
          },
        ],
      };
    }
    if (method === "plugins.list") {
      await discovery.promise;
      return {
        plugins: [
          {
            id: "example",
            name: "Example",
            installed: true,
            enabled: true,
            state: "enabled",
            hasIcon: true,
            hasActivityIcon: true,
          },
        ],
        diagnostics: [],
        mutationAllowed: false,
      };
    }
    return originalRequest(method, ...args);
  });
  const artworkRequested = Promise.withResolvers<void>();
  vi.spyOn(iconLoader, "fetchPluginActivityIconBlobUrl").mockImplementation(async () => {
    artworkRequested.resolve();
    return "blob:tool-icon";
  });
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
  const container = document.body.appendChild(createApplicationContextProvider(fixture.context));
  onTestFinished(() => container.remove());
  const view = mountSolid(
    () => (
      <ApplicationProvider value={fixture.context}>
        <ChatPaneView paneId="tool-icons" sessionKey={sessionKey} active />
      </ApplicationProvider>
    ),
    { container },
  );
  onTestFinished(view.unmount);
  return { view, request, artworkRequested, fixture, discovery };
}

function reconnect(fixture: ReturnType<typeof createMountedPanes>) {
  const snapshot = fixture.context.gateway.snapshot;
  fixture.pane.applyGatewaySnapshot({ ...snapshot, phase: "connecting", hello: null });
  flush();
  fixture.pane.applyGatewaySnapshot({ ...snapshot, hello: { ...snapshot.hello! } });
  flush();
}

function mountTool() {
  const history = mountHistory([
    {
      role: "assistant",
      timestamp: 1,
      content: [{ type: "toolCall", id: "example-call", name: "example_tool", arguments: {} }],
    },
  ]);
  const { view, request } = history;
  const calls = (rpc: string) => request.mock.calls.filter(([method]) => method === rpc);
  const checkReads = (count: number, images = count, plugins = count) => {
    expect(calls("tools.effective")).toHaveLength(count);
    expect(calls("plugins.list")).toHaveLength(plugins);
    expect(iconLoader.fetchPluginActivityIconBlobUrl).toHaveBeenCalledTimes(images);
  };
  const openRow = async (count = 0, images = count, plugins = count) => {
    const selector = "button.chat-tool-msg-summary[aria-expanded], .chat-activity-group__summary";
    const button = () => view.container.querySelector<HTMLButtonElement>(selector);
    await waitForSolid(() => expect(button()?.disabled).toBe(false));
    if (button()?.getAttribute("aria-expanded") === "true") {
      button()?.click();
      flush();
    }
    await vi.dynamicImportSettled();
    checkReads(count, images, plugins);
    button()!.click();
    flush();
  };
  return { ...history, openRow, checkReads };
}

const missingInventory = (result: string) =>
  result === "empty" ? Promise.resolve({ groups: [] }) : Promise.reject(new Error("Unavailable"));

it.each(["empty", "rejected"])("rechecks %s artwork outside the roster", async (result) => {
  const { view, request, artworkRequested, fixture, openRow, discovery, checkReads } = mountTool();
  discovery.resolve();
  const fail = () => request.mockImplementationOnce(() => missingInventory(result));
  await waitForSolid(() => expect(document.querySelector(".chat-tool-msg-summary")).toBeTruthy());
  fail();
  await openRow();
  await waitForSolid(() => checkReads(1, 0));
  await openRow(1, 0);
  await artworkRequested.promise;
  const plugins = result === "empty" ? 2 : 1;
  checkReads(2, 1, plugins);
  expect(request).toHaveBeenCalledWith(
    "tools.effective",
    { sessionKey, agentId: "main" },
    expect.anything(),
  );
  await waitForSolid(() =>
    expect(view.container.querySelector('img[src="blob:tool-icon"]')).not.toBeNull(),
  );
  reconnect(fixture);
  await vi.dynamicImportSettled();
  expect(view.container.querySelector('img[src="blob:tool-icon"]')).toBeNull();
  await openRow(2, 1, plugins);
  await waitForSolid(() =>
    expect(iconLoader.fetchPluginActivityIconBlobUrl).toHaveBeenCalledTimes(2),
  );
  expect(view.container.querySelector('img[src="blob:tool-icon"]')).not.toBeNull();
  fail();
  await openRow(3, 2, plugins + 1);
  await waitForSolid(() => {
    checkReads(4, 2, plugins + 2);
    expect(view.container.querySelector('img[src="blob:tool-icon"]')).toBeNull();
  });
});

it.each(["pane", "document", "panel"])("retires artwork on reconnect: %s", async (scenario) => {
  const setVisibility = mockDocumentVisibility();
  const { view, fixture, openRow, checkReads, discovery } = mountTool();
  await openRow();
  const artwork = () => view.container.querySelector('img[src="blob:tool-icon"]');
  const pane = expectDefined(view.container.querySelector("openclaw-chat-pane"), "mounted pane");
  const present = async (visible: boolean) => {
    if (scenario === "pane") {
      Object.assign(pane, { active: visible, presented: visible });
    } else if (scenario === "panel") {
      const detail = { sessionKey, open: !visible, expanded: !visible };
      window.dispatchEvent(new CustomEvent(BROWSER_PANEL_TOGGLE_EVENT, { detail }));
      await waitForSolid(() => expect(pane.conversationHidden).toBe(!visible));
    } else {
      setVisibility(visible ? "visible" : "hidden");
    }
    flush();
    await vi.dynamicImportSettled();
  };
  await waitForSolid(() => checkReads(1, 0));
  await present(false);
  discovery.resolve();
  await vi.dynamicImportSettled();
  expect(iconLoader.fetchPluginActivityIconBlobUrl).not.toHaveBeenCalled();
  await present(true);
  await waitForSolid(() => expect(artwork()).not.toBeNull());
  checkReads(1);
  await present(false);
  await present(true);
  expect(artwork()).not.toBeNull();
  checkReads(1);
  const snapshot = fixture.context.gateway.snapshot;
  for (const visible of [true, false]) {
    await present(visible);
    fixture.pane.applyGatewaySnapshot({ ...snapshot, phase: "reconnecting", accessLost: false });
    flush();
    fixture.pane.applyGatewaySnapshot({ ...snapshot, hello: { ...snapshot.hello! } });
    flush();
    await vi.dynamicImportSettled();
    checkReads(1);
    await present(true);
    expect(artwork()).toBeNull();
    checkReads(1);
  }
  await present(false);
  for (const visibility of ["hidden", "visible"] as const) {
    if (scenario === "pane") {
      setVisibility(visibility);
    }
    reconnect(fixture);
    await vi.dynamicImportSettled();
    checkReads(1);
  }
  await present(true);
  await openRow(1);
  await waitForSolid(() => expect(artwork()).not.toBeNull());
  checkReads(2);
});

it.each([
  {
    label: "helper progress",
    message: {
      role: "user",
      timestamp: 1,
      content: "codex: The test run completed.",
      provenance: { kind: "internal_system", sourceTool: "task" },
    },
    detail: "The test run completed.",
  },
  {
    label: "subagent delivery failure",
    message: {
      role: "custom",
      customType: "subagent-delivery-failed",
      timestamp: 1,
      content: "The result could not be delivered.",
    },
    detail: "The result could not be delivered.",
  },
])("keeps $label inventory-free across reconnect and foreground", async ({ message, detail }) => {
  const setVisibility = mockDocumentVisibility();
  const { view, request, fixture } = mountHistory([message]);
  await waitForSolid(() =>
    expect(view.container.querySelector(".chat-activity-group__summary")).not.toBeNull(),
  );
  await vi.dynamicImportSettled();
  expect(
    request.mock.calls.filter(([method]) => ["plugins.list", "tools.effective"].includes(method)),
  ).toEqual([]);
  view.container.querySelector<HTMLButtonElement>(".chat-activity-group__summary")!.click();
  await waitForSolid(() => expect(view.container.textContent).toContain(detail));
  const assertNoInventories = async () => {
    await vi.dynamicImportSettled();
    expect(view.container.querySelector(".chat-tool-row")).not.toBeNull();
    expect(
      request.mock.calls.filter(([method]) => ["plugins.list", "tools.effective"].includes(method)),
    ).toEqual([]);
  };
  await assertNoInventories();
  reconnect(fixture);
  await waitForSolid(() => expect(view.container.textContent).toContain(detail));
  await assertNoInventories();
  setVisibility("hidden");
  flush();
  setVisibility("visible");
  flush();
  await waitForSolid(() => expect(view.container.textContent).toContain(detail));
  await assertNoInventories();
});
