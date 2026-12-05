/* @vitest-environment jsdom */

import { afterEach, expect, it, vi } from "vitest";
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

it("explains why the Browser panel cannot open while disconnected", () => {
  preserveDocumentStyle();
  const { state } = createTestChatPane();
  state.connected = false;
  state.browserPanelAvailable = false;
  state.browserPanelUnavailableReason = "disconnected";
  const definitions = sidebarPanelDefinitions(sidebarPanelFixtureParams(state));
  const open = vi.fn();
  const view = mountSolid(() => <SidebarPanelLauncher definitions={definitions} onOpen={open} />);
  const option = view.getByRole("button", { name: /Browser/ });
  expect(option.getAttribute("aria-disabled")).toBe("true");
  expect(option.closest("openclaw-tooltip")?.content).toBe(
    "This Browser panel needs a Gateway connection to open.",
  );
  option.click();
  expect(open).not.toHaveBeenCalled();
});
