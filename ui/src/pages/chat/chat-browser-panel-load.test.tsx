/* @vitest-environment jsdom */

import { afterEach, expect, it, vi } from "vitest";
import { browserPanelSurfaceUnavailableReason } from "../../app/panel-availability.ts";
import { sidebarPanelFixtureParams } from "../../test-helpers/chat-pane-embedded-panels.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { cleanupSolid, mountSolid } from "../../test-helpers/mount-solid.ts";
import { preserveDocumentStyle } from "../../test-helpers/preserve-document-style.ts";
import { createGatewayBrowserClientFixture } from "./chat-application-context.test-support.ts";
import { sidebarPanelDefinitions } from "./chat-pane-embedded-panels.ts";
import { createTestChatPane } from "./chat-pane.test-support.ts";
import { SidebarPanelLauncher } from "./components/chat-sidebar-region-header.tsx";

afterEach(cleanupSolid);

it.each(["pointerenter", "focus"])(
  "keeps the Browser panel cold on %s before open",
  async (event) => {
    preserveDocumentStyle();
    const request = vi.fn(async () => ({ running: true, tabs: [] }));
    const { state } = createTestChatPane({
      client: createGatewayBrowserClientFixture({ request }),
    });
    state.browserPanelAvailable = true;
    state.hello = gatewayHelloForMethods(["browser.request"]);
    const definitions = sidebarPanelDefinitions(sidebarPanelFixtureParams(state));
    const open = vi.fn();
    const view = mountSolid(() => <SidebarPanelLauncher definitions={definitions} onOpen={open} />);
    const option = view.getByRole("button", { name: /Browser/ });
    request.mockClear();
    option.dispatchEvent(new Event(event, { bubbles: true }));
    await Promise.resolve();
    expect(request).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  },
);

it("starts the scoped tab read when Browser opens", async () => {
  preserveDocumentStyle();
  const request = vi.fn(async () => ({ running: true, tabs: [] }));
  const { state } = createTestChatPane({
    client: createGatewayBrowserClientFixture({ request }),
  });
  state.browserPanelAvailable = true;
  state.hello = gatewayHelloForMethods(["browser.request"]);
  const definitions = sidebarPanelDefinitions(sidebarPanelFixtureParams(state));
  const open = vi.fn();
  const view = mountSolid(() => <SidebarPanelLauncher definitions={definitions} onOpen={open} />);
  const option = view.getByRole("button", { name: /Browser/ });
  request.mockClear();
  option.click();
  await vi.waitFor(() => {
    expect(request).toHaveBeenCalledExactlyOnceWith("browser.request", {
      method: "GET",
      path: "/tabs",
      tabScope: { sessionKey: state.sessionKey, referencedTabs: [] },
    });
  });
  expect(open).toHaveBeenCalledExactlyOnceWith("browser");
});

it.each([
  ["reconnecting", "This Browser panel needs a Gateway connection to open."],
  ["connected", "Browser isn’t available on this Gateway."],
] as const)("explains Browser panel unavailability while %s", (phase, copy) => {
  preserveDocumentStyle();
  const { state } = createTestChatPane();
  state.connected = phase === "connected";
  state.hello = gatewayHelloForMethods(["chat.history"]);
  const reason = browserPanelSurfaceUnavailableReason({ phase, hello: state.hello });
  state.browserPanelAvailable = reason === null;
  state.browserPanelUnavailableReason = reason;
  const definitions = sidebarPanelDefinitions(sidebarPanelFixtureParams(state));
  const open = vi.fn();
  const view = mountSolid(() => <SidebarPanelLauncher definitions={definitions} onOpen={open} />);
  const option = view.getByRole("button", { name: /Browser/ });
  expect(option.getAttribute("aria-disabled")).toBe("true");
  expect(option.closest("openclaw-tooltip")?.content).toBe(copy);
  option.click();
  expect(open).not.toHaveBeenCalled();
});
