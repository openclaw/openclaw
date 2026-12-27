/* @vitest-environment jsdom */
/* @vitest-environment-options {"url":"http://chat-pane-side-panels.test/"} */

import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import type { GatewaySessionRow } from "../../api/types.ts";
import { sessionsResult } from "../../lib/sessions/session-capability.test-support.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import { createRefreshChatPane } from "./chat-pane-history.test-support.ts";
import {
  connectPaneTestView,
  createTestChatPane,
  getPaneTestRuntime,
} from "./chat-pane.test-support.ts";
import {
  installTranscriptDomMocks,
  resetTranscriptTestDom,
} from "./components/chat-transcript.test-support.ts";
import { createDashboardHarness } from "./dashboard-presentation-defaults.test-support.ts";
import {
  closeSlot,
  isSidebarSlotVisible,
  openSlot,
  promoteSidebarPanel,
  setSidebarExpanded,
} from "./sidebar-layout.ts";

afterEach(() => vi.unstubAllGlobals());

it("offers context details only to connections that can read the breakdown", () => {
  const initialStyle = document.documentElement.style.cssText;
  onTestFinished(() => {
    document.documentElement.style.cssText = initialStyle;
  });
  const { pane } = createTestChatPane();
  for (const [scope, allowed] of [
    ["operator.sessions.read", false],
    ["operator.read", true],
    ["operator.admin", true],
    ["operator.sessions.read", false],
    ["operator.read", true],
  ] as const) {
    pane.context.gateway.snapshot.hello = gatewayHelloForMethods([], [scope]);
    const props = expectDefined(pane.render().layout, "rendered chat pane").primary.chat;
    expect(Boolean(props.onOpenContext)).toBe(allowed);
  }
});

function createPane() {
  vi.stubGlobal("localStorage", createStorageMock());
  const fixture = createRefreshChatPane();
  const parent: GatewaySessionRow = { key: "agent:main:parent", sessionId: "p", kind: "direct" };
  const child: GatewaySessionRow = {
    ...parent,
    key: "agent:main:subagent:child",
    sessionId: "child-session",
    spawnedBy: parent.key,
  };
  const roster = { rows: [] as GatewaySessionRow[], hydrated: true, pendingChildRead: false };
  Reflect.set(fixture.pane.swarm, "hydrator", roster);
  fixture.state.sessionKey = parent.key;
  fixture.state.sessionsResult = sessionsResult([parent], 1);
  const run = (active: boolean) => {
    child.hasActiveRun = parent.hasActiveSubagentRun = active;
    child.status = active ? "running" : "done";
    fixture.pane.render();
  };
  return { ...fixture, parent, child, roster, run };
}

function dashboard(options: Parameters<typeof createDashboardHarness>[0]) {
  vi.stubGlobal("localStorage", createStorageMock());
  vi.stubGlobal("sessionStorage", createStorageMock());
  const h = createDashboardHarness(options);
  onTestFinished(() => h.mount.remove());
  return h;
}

it("presents the neighboring terminal instead of a saved legacy Side Chat tab", () => {
  const { pane, state } = createTestChatPane();
  state.chatModelCatalog = [{ id: "test-model", name: "Test model", provider: "example" }];
  state.updateSidebarLayout(openSlot(openSlot({ columns: [] }, "terminal"), "companion"));

  const layout = expectDefined(pane.render().layout, "Pane layout").region.layout;
  expect(layout.columns[0]?.panels.map((panel) => panel.slot)).toEqual(["terminal"]);
  expect(isSidebarSlotVisible(layout, "terminal")).toBe(true);
  expect(state.chatModelCatalog[0]?.id).toBe("test-model");
});

it.each([true, false])(
  "mounts a hidden conversation on first reveal and retains its draft (pane presented: %s)",
  async (panePresented) => {
    installTranscriptDomMocks();
    onTestFinished(resetTranscriptTestDom);
    const { pane, state } = createTestChatPane();
    const hidden = setSidebarExpanded(
      promoteSidebarPanel(openSlot({ columns: [] }, "terminal"), "terminal"),
      true,
    );
    pane.presented = panePresented;
    state.updateSidebarLayout(panePresented ? hidden : setSidebarExpanded(hidden, false));
    connectPaneTestView(pane);
    document.body.append(pane.element);
    await pane.updateComplete;
    expect(pane.querySelector(".chat-pane-primary-column")).toBeNull();
    expect(pane.querySelector(".chat-thread")).toBeNull();
    expect(pane.querySelector("textarea")).toBeNull();

    pane.presented = true;
    state.updateSidebarLayout(setSidebarExpanded(hidden, false));
    await waitForSolid(() => expect(pane.querySelector("textarea")).not.toBeNull());
    const input = expectDefined(pane.querySelector("textarea"), "Revealed composer");
    state.handleChatDraftChange("Retained conversation draft");
    await waitForSolid(() => expect(input.value).toBe("Retained conversation draft"));

    state.updateSidebarLayout(hidden);
    await waitForSolid(() =>
      expect(pane.querySelector<HTMLElement>(".sidebar-region__primary")?.hidden).toBe(true),
    );
    expect(pane.querySelector("textarea")).toBe(input);
    state.updateSidebarLayout(setSidebarExpanded(hidden, false));
    await waitForSolid(() =>
      expect(pane.querySelector<HTMLElement>(".sidebar-region__primary")?.hidden).toBe(false),
    );
    expect(pane.querySelector("textarea")).toBe(input);
    expect(input.value).toBe("Retained conversation draft");
  },
);

it.each([undefined, "processes", "subagents"] as const)(
  "preserves the chosen panels across lifecycle changes with %s selected",
  (selected) => {
    const { pane, state, parent, child, roster, run } = createPane();
    if (selected) {
      state.updateSidebarLayout(openSlot(state.sidebarLayout, selected));
    }
    pane.render();
    const layout = state.sidebarLayout;
    roster.rows = [child];
    run(true);
    expect(state.sidebarLayout).toEqual(layout);
    expect(isSidebarSlotVisible(state.sidebarLayout, "processes")).toBe(selected === "processes");

    delete parent.sessionId;
    pane.render();
    parent.sessionId = "replacement-session";
    pane.render();
    expect(state.sidebarLayout).toEqual(layout);

    run(false);
    expect(state.sidebarLayout).toEqual(layout);
    run(true);
    expect(state.sidebarLayout).toEqual(layout);
    if (selected === "subagents") {
      state.updateSidebarLayout(closeSlot(state.sidebarLayout, "subagents"));
      pane.render();
      expect(isSidebarSlotVisible(state.sidebarLayout, "subagents")).toBe(false);
      run(false);
      run(true);
      expect(isSidebarSlotVisible(state.sidebarLayout, "subagents")).toBe(false);
    }
  },
);

it("persists tab selection without changing the chosen main content", () => {
  const stored = promoteSidebarPanel(
    openSlot(openSlot({ columns: [] }, "terminal"), "dashboard"),
    "dashboard",
  );
  const h = dashboard({ savedLayout: stored });
  h.sync();

  const layout = expectDefined(h.pane.render().layout, "Dashboard pane layout");
  layout.region.callbacks.activatePanel("terminal");

  expect(h.state.sidebarLayout.mainPanelId).toBe("dashboard");
  expect(h.state.sidebarLayout.columns[0]?.activePanelId).toBe("terminal");
  expect(h.saved()?.mainPanelId).toBe("dashboard");
  expect(h.saved()?.columns[0]?.activePanelId).toBe("terminal");
});

it("closes dashboard presentation through its owner without minimizing unrelated tabs", () => {
  const h = dashboard({
    savedLayout: openSlot(openSlot({ columns: [] }, "dashboard"), "terminal"),
  });
  h.sync();

  const layout = expectDefined(h.pane.render().layout, "Dashboard pane layout");
  layout.region.callbacks.closeSlot("dashboard");

  expect(h.state.sidebarLayout.columns[0]?.panels.map((panel) => panel.slot)).toEqual(["terminal"]);
  expect(isSidebarSlotVisible(h.state.sidebarLayout, "terminal")).toBe(true);
  expect(h.state.sidebarLayout.open).toBe(true);
});

it("discards a Details process request after switching agents on the same global key", () => {
  const { pane, state } = dashboard({
    row: { key: "global", agentId: "main", sessionId: "global-session", kind: "direct" },
  });
  pane.routeFace = "chat";
  const runtime = getPaneTestRuntime(pane);
  state.assistantAgentId = "main";
  const open = () => {
    const details = pane.render().layout?.header?.header.header.detailsControl?.chat;
    expectDefined(details?.onOpenProcesses, "Details process action")("process-main");
  };
  open();
  state.assistantAgentId = "research";
  expect(runtime.companionIntents.processesShowRequest?.()).toBeUndefined();

  state.currentSessionId = "research-global-session";
  open();
  expect(runtime.companionIntents.processesShowRequest?.()).toEqual({
    instanceId: "process-main",
    fromDetails: true,
  });
  expect(runtime.companionIntents.processesShowRequest).toBeUndefined();
});
