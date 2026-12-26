/* @vitest-environment jsdom */

import { expect, it, onTestFinished, vi } from "vitest";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import { sidebarPanelDefinitions } from "./chat-pane-embedded-panels.ts";
import {
  createPaneHeaderWorkspaceFixture,
  createTestChatPane,
  getPaneTestRuntime,
} from "./chat-pane.test-support.ts";
import { createSessionCapabilityFixture } from "./chat-session-capability.test-support.ts";
import {
  chatPaneHeaderSessionMenu,
  mountChatPaneHeader,
  selectNativeMenu,
  renderPaneHeaderInto,
} from "./components/chat-pane-header.test-support.ts";
import type { SidebarPanelDefinition } from "./components/chat-sidebar-region-types.ts";
import {
  openSlot,
  toggleSidebarPanelExpanded,
  setSidebarOpen,
  isSidebarSlotVisible,
} from "./sidebar-layout.ts";

function createToolbarPane() {
  return createTestChatPane({ sessions: createSessionCapabilityFixture() });
}

it("refreshes a plugin Layout-menu icon without changing its label or layout", () => {
  const { pane, state } = createToolbarPane();
  const definition: SidebarPanelDefinition = {
    slot: "plugin:fixture/activity",
    label: "Activity",
    icon: "activity",
    available: true,
    content: null,
    loading: { variant: "files", label: "Loading activity" },
    empty: { description: "No activity" },
  };
  const workspace = createPaneHeaderWorkspaceFixture(state);
  const row = { key: state.sessionKey, kind: "direct" as const, updatedAt: 0 };
  const controls = { openPanelSlot: vi.fn(), closePanelSlot: vi.fn() };
  const renderIcon = () =>
    pane
      .renderPaneHeader(
        workspace,
        row,
        false,
        undefined,
        false,
        null,
        state.sidebarLayout,
        [definition],
        undefined,
        undefined,
        controls,
      )
      .header.panelMenuActions?.find((action) => action.id === "panel-plugin:fixture/activity")
      ?.icon;
  expect(renderIcon()).toBe("activity");
  definition.icon = "terminal";
  expect(renderIcon()).toBe("terminal");
});

it("opens Discussion in the current presentation after a retained desktop header becomes mobile", async () => {
  const { pane, state } = createToolbarPane();
  const runtime = getPaneTestRuntime(pane);
  pane.context.gateway.snapshot.hello = gatewayHelloForMethods([
    "session.discussion.info",
    "session.discussion.open",
  ]);
  pane.sessionDiscussion.record(state.sessionKey, "available");
  state.sidebarLayout = { columns: [] };
  const workspace = createPaneHeaderWorkspaceFixture(state);
  const row = { key: state.sessionKey, kind: "direct" as const, updatedAt: 0 };
  const definitions = sidebarPanelDefinitions();
  const renderHeader = () =>
    pane.renderPaneHeader(workspace, row, false, undefined, false, null, undefined, definitions);
  const desktop = renderHeader();
  expect(
    desktop.header.panelMenuActions?.find((action) => action.id === "discussion"),
  ).toBeDefined();

  runtime.viewport = { mergedChrome: true };
  runtime.mobilePresentation.open = false;
  runtime.mobilePresentation.suspended = true;
  const mobile = renderHeader();
  const discussion = mobile.header.panelMenuActions?.find((action) => action.id === "discussion");
  if (!discussion || discussion.kind === "status") {
    throw new Error("expected the Discussion action");
  }
  await discussion.onActivate();

  expect(runtime.mobilePresentation.open).toBe(true);
  expect(runtime.mobilePresentation.suspended).toBe(false);
  expect(runtime.mobilePresentation.destination).toEqual({ area: "panels", slot: "discussion" });
  expect(isSidebarSlotVisible(state.sidebarLayout, "discussion")).toBe(true);
});

it.each([
  { slot: "plugin:fixture/notes", mode: "split" },
  { slot: "dashboard", mode: "split" },
  { slot: "dashboard", mode: "expanded" },
  { slot: "dashboard", mode: "closed" },
] as const)(
  "retains $slot when Panels toggles from $mode and reopens offline",
  ({ slot, mode }) => {
    const { pane, state } = createToolbarPane();
    const definitions: SidebarPanelDefinition[] = [
      ...sidebarPanelDefinitions(),
      {
        slot: "plugin:fixture/notes",
        label: "Fixture notes",
        icon: sidebarPanelDefinitions()[0]!.icon,
        available: true,
        content: "Notes",
        loading: { variant: "files", label: "Loading notes" },
        empty: { description: "No notes" },
      },
    ];
    state.sidebarLayout = openSlot({ columns: [] }, slot);
    if (mode === "expanded") {
      state.sidebarLayout = toggleSidebarPanelExpanded(state.sidebarLayout);
    } else if (mode === "closed") {
      state.sidebarLayout = setSidebarOpen(state.sidebarLayout, false);
    }
    const columns = structuredClone(state.sidebarLayout.columns);
    const container = document.body.appendChild(document.createElement("div"));
    onTestFinished(() => container.remove());
    const paint = () => {
      renderPaneHeaderInto(
        pane.renderPaneHeader(
          createPaneHeaderWorkspaceFixture(state),
          { key: state.sessionKey, kind: "direct", updatedAt: 0 },
          false,
          undefined,
          false,
          null,
          state.sidebarLayout,
          definitions,
          undefined,
          {
            presentation: true,
            mobile: false,
            setRef: () => {},
            conversationVisible: isSidebarSlotVisible(state.sidebarLayout, "conversation"),
          },
        ),
        container,
      );
      flush();
    };
    paint();
    const trigger = container.querySelector<HTMLButtonElement>(
      '.chat-pane__header button[aria-label="Panels"]',
    )!;
    expect(container.querySelectorAll(".chat-pane__header")).toHaveLength(1);
    expect(trigger).not.toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe(mode === "split" ? "true" : "false");
    if (mode !== "split") {
      trigger.click();
      paint();
      expect(isSidebarSlotVisible(state.sidebarLayout, "conversation")).toBe(true);
      expect(trigger.getAttribute("aria-expanded")).toBe("true");
    }
    trigger.click();
    flush();
    expect(state.sidebarLayout.open).toBe(false);
    state.connected = false;
    paint();
    expect(container.querySelector('.chat-pane__header button[aria-label="Panels"]')).toBe(trigger);
    expect(trigger.disabled).toBe(false);
    trigger.click();
    flush();
    expect(state.sidebarLayout.open).toBe(true);
    expect(isSidebarSlotVisible(state.sidebarLayout, slot)).toBe(true);
    expect(state.sidebarLayout.columns).toEqual(columns);
    expect(isSidebarSlotVisible(state.sidebarLayout, "conversation")).toBe(true);
  },
);

it("retains focused session menu controls through header refresh and restores focus before splitting", async () => {
  const focusAtSplit: (Element | null)[] = [];
  const onSplitRight = vi.fn<(paneId: string) => void>(() => {
    focusAtSplit.push(document.activeElement);
  });
  const sidebarLayout = () => openSlot({ columns: [] }, "workspace");
  const mounted = mountChatPaneHeader([], {
    onClosePane: vi.fn(),
    onSplitRight,
    sessionMenuAction: {
      ...chatPaneHeaderSessionMenu(),
      session: { ...chatPaneHeaderSessionMenu().session, target: { key: "agent:main:test" } },
      splitAllowed: true,
    },
    sidebarLayout: sidebarLayout(),
    panelDefinitions: sidebarPanelDefinitions(),
    onLayoutChange: vi.fn(),
  });
  onTestFinished(() => {
    mounted.unmount();
    mounted.container.remove();
  });
  const menu = mounted.container.querySelector("openclaw-chat-header-session-menu")!;
  await menu.updateComplete;
  const trigger = menu.querySelector<HTMLButtonElement>(".chat-header-session-menu__trigger")!;
  await selectNativeMenu(menu, "submenu:open-in");
  const openIn = menu.querySelector<HTMLButtonElement>('[data-value="submenu:open-in"]')!;
  await waitForSolid(() => expect(menu.querySelector('[data-value="split-right"]')).not.toBeNull());
  const split = menu.querySelector<HTMLButtonElement>('[data-value="split-right"]')!;
  split.focus();
  mounted.update({
    title: "Updated session title",
    sidebarLayout: sidebarLayout(),
    panelDefinitions: sidebarPanelDefinitions(),
  });
  await menu.updateComplete;
  expect(mounted.container.querySelector("openclaw-chat-header-session-menu")).toBe(menu);
  expect(menu.querySelector(".chat-header-session-menu__trigger")).toBe(trigger);
  expect(menu.querySelector('[data-value="submenu:open-in"]')).toBe(openIn);
  expect(menu.querySelector('[data-value="split-right"]')).toBe(split);
  expect(document.activeElement).toBe(split);
  expect(split.closest('[role="menu"]')?.matches(":popover-open")).toBe(true);
  split.click();
  await waitForSolid(() =>
    expect(menu.querySelector(".chat-header-session-menu__panel")?.matches(":popover-open")).toBe(
      false,
    ),
  );
  expect(document.activeElement).toBe(trigger);
  expect(focusAtSplit).toEqual([trigger]);
  expect(onSplitRight).toHaveBeenCalledExactlyOnceWith("pane-1");
});
