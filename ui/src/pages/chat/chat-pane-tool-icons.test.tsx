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

const namedTool = {
  role: "assistant",
  timestamp: 1,
  content: [{ type: "toolCall", id: "example-call", name: "example_tool", arguments: {} }],
};

function mountHistory(messages: unknown[], pluginsReady?: Promise<void>) {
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
      await pluginsReady;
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
  const reads = (rpc: string) => request.mock.calls.filter(([method]) => method === rpc);
  const expectReads = (count: number, images = count) => {
    expect(reads("tools.effective")).toHaveLength(count);
    expect(reads("plugins.list")).toHaveLength(count);
    expect(iconLoader.fetchPluginActivityIconBlobUrl).toHaveBeenCalledTimes(images);
  };
  const openTool = async (count = 0, images = count) => {
    const button = () =>
      view.container.querySelector<HTMLButtonElement>(
        "button.chat-tool-msg-summary[aria-expanded], button.chat-activity-group__summary",
      );
    await vi.dynamicImportSettled();
    await waitForSolid(() => expect(button()?.disabled).toBe(false));
    if (button()?.getAttribute("aria-expanded") === "true") {
      button()?.click();
      flush();
    }
    await vi.dynamicImportSettled();
    expectReads(count, images);
    button()!.click();
    flush();
  };
  return { view, request, artworkRequested, fixture, openTool, reads, expectReads };
}

function reconnect(fixture: ReturnType<typeof createMountedPanes>) {
  const snapshot = fixture.context.gateway.snapshot;
  fixture.pane.applyGatewaySnapshot({ ...snapshot, phase: "connecting", hello: null });
  flush();
  fixture.pane.applyGatewaySnapshot({ ...snapshot, hello: { ...snapshot.hello! } });
  flush();
}

function missingInventory(result: string) {
  return result === "empty"
    ? Promise.resolve({ groups: [] })
    : Promise.reject(new Error("Unavailable"));
}

it.each(["empty", "rejected"])("rechecks artwork outside the roster: %s", async (result) => {
  const history = mountHistory([namedTool]);
  const { view, request, artworkRequested, fixture, openTool } = history;
  await openTool();
  await artworkRequested.promise;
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
  await openTool(1);
  await waitForSolid(() =>
    expect(iconLoader.fetchPluginActivityIconBlobUrl).toHaveBeenCalledTimes(2),
  );
  expect(view.container.querySelector('img[src="blob:tool-icon"]')).not.toBeNull();
  request.mockImplementationOnce(() => missingInventory(result));
  await openTool(2);
  await waitForSolid(() => {
    history.expectReads(3, 2);
    expect(view.container.querySelector('img[src="blob:tool-icon"]')).toBeNull();
  });
});

it.each(["rejected", "empty"])(
  "retries %s discovery only when the tool is reopened",
  async (result) => {
    const { request, openTool, reads, artworkRequested } = mountHistory([namedTool]);
    await waitForSolid(() => expect(document.querySelector(".chat-tool-msg-summary")).toBeTruthy());
    request.mockImplementationOnce(() => missingInventory(result));
    await openTool();
    await waitForSolid(() => expect(reads("tools.effective")).toHaveLength(1));
    await openTool(1, 0);
    await artworkRequested.promise;
    expect(iconLoader.fetchPluginActivityIconBlobUrl).toHaveBeenCalledOnce();
    expect(reads("tools.effective")).toHaveLength(2);
    expect(reads("plugins.list")).toHaveLength(result === "empty" ? 2 : 1);
  },
);

it.each(["retained pane", "hidden document", "covered conversation"])(
  "retires settled artwork on reconnect and waits for demand after a %s",
  async (scenario) => {
    const setVisibility = mockDocumentVisibility();
    const discovery = Promise.withResolvers<void>();
    const { view, fixture, openTool, expectReads } = mountHistory([namedTool], discovery.promise);
    await openTool();
    const expectArtwork = () =>
      expect(view.container.querySelector('img[src="blob:tool-icon"]')).not.toBeNull();
    const pane = expectDefined(view.container.querySelector("openclaw-chat-pane"), "mounted pane");
    const present = async (visible: boolean) => {
      if (scenario === "retained pane") {
        pane.active = visible;
        pane.presented = visible;
      } else if (scenario === "covered conversation") {
        const detail = { sessionKey, open: !visible, expanded: !visible };
        window.dispatchEvent(new CustomEvent(BROWSER_PANEL_TOGGLE_EVENT, { detail }));
        await waitForSolid(() => expect(pane.conversationHidden).toBe(!visible));
      } else {
        setVisibility(visible ? "visible" : "hidden");
      }
      flush();
      await vi.dynamicImportSettled();
    };
    await waitForSolid(() => expectReads(1, 0));
    await present(false);
    discovery.resolve();
    await vi.dynamicImportSettled();
    expect(iconLoader.fetchPluginActivityIconBlobUrl).not.toHaveBeenCalled();
    await present(true);
    await waitForSolid(expectArtwork);
    expectReads(1);
    await present(false);
    await present(true);
    expectArtwork();
    expectReads(1);
    const snapshot = fixture.context.gateway.snapshot;
    for (const visible of [true, false]) {
      await present(visible);
      fixture.pane.applyGatewaySnapshot({ ...snapshot, phase: "reconnecting", accessLost: false });
      flush();
      fixture.pane.applyGatewaySnapshot({ ...snapshot, hello: { ...snapshot.hello! } });
      flush();
      await vi.dynamicImportSettled();
      expectReads(1);
      await present(true);
      expect(view.container.querySelector('img[src="blob:tool-icon"]')).toBeNull();
      expectReads(1);
    }
    await present(false);
    for (const visibility of ["hidden", "visible"] as const) {
      reconnect(fixture);
      await vi.dynamicImportSettled();
      expectReads(1);
      if (scenario === "retained pane") {
        setVisibility(visibility);
        flush();
      }
    }
    await present(true);
    await openTool(1);
    await waitForSolid(expectArtwork);
    expectReads(2);
  },
);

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
