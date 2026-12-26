/* @vitest-environment jsdom */

import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { SessionsPatchResult } from "../../api/types.ts";
import { loadSettings, patchSettings } from "../../app/settings.ts";
import { t } from "../../i18n/index.ts";
import { sessionsResult } from "../../lib/sessions/session-capability.test-support.ts";
import { showToast } from "../../lib/toast.ts";
import { gatewayRequestError } from "../../test-helpers/gateway-errors.test-support.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import { createChatPaneRails } from "./chat-pane-rails.ts";
import {
  createDashboardHarness,
  expectPresentation,
  key,
  select,
  session,
} from "./dashboard-presentation-defaults.test-support.ts";
import {
  closeSlot,
  ensureSidebarConversation,
  isSidebarSlotVisible,
  normalizeSidebarLayout,
  openDashboardPresentation,
  openSlot,
  promoteSidebarPanel,
  setSidebarDock,
  setSidebarExpanded,
  toggleSidebarPanelExpanded,
  sidebarMainPanel,
  sidebarActivePanel,
} from "./sidebar-layout.ts";

vi.mock("../../lib/toast.ts", () => ({ showToast: vi.fn() }));
// mock-isolation: Board widgets have their own tests; isolate their rendering from pane settings and menus.
vi.mock("../../components/board/board-view.tsx", () => {
  if (!customElements.get("openclaw-board-view")) {
    customElements.define("openclaw-board-view", class extends HTMLElement {});
  }
  return {};
});

const defaultAction = '[data-value="dashboard-default"]';
const defaultStatus = '[data-menu-status="dashboard-default"]';

function expandDashboard(
  h: ReturnType<typeof createDashboardHarness>,
  options: Parameters<typeof h.state.updateSidebarLayout>[1],
) {
  h.sync();
  h.state.updateSidebarLayout(
    openDashboardPresentation(h.state.sidebarLayout, "expanded"),
    options,
  );
}

function pendingSave(h: ReturnType<typeof createDashboardHarness>) {
  const reply = createDeferred<SessionsPatchResult>();
  onTestFinished(() => {
    reply.resolve({ ok: true, key, path: "(multiple)", entry: { sessionId: "dashboard-session" } });
  });
  h.setPatchReply(reply.promise);
  return reply;
}

beforeEach(() => {
  vi.stubGlobal("localStorage", createStorageMock());
  vi.stubGlobal("sessionStorage", createStorageMock());
  window.history.replaceState({}, "", "/");
});

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("dashboard default activation and personal layout persistence", () => {
  it.each(["split", "expanded-side"] as const)(
    "keeps a live %s dashboard when focus adopts its face after the shared default changes",
    (presentation) => {
      const split = openSlot(ensureSidebarConversation({ columns: [] }), "dashboard");
      const h = createDashboardHarness({
        savedLayout: {
          ...(presentation === "split" ? split : toggleSidebarPanelExpanded(split, "dashboard")),
          dashboardPresentationOverride: null,
        },
      });
      h.pane.routeFace = "chat";
      const layout = structuredClone(h.state.sidebarLayout);
      h.publishRow(session({ boardPresentation: presentation === "split" ? "expanded" : "split" }));

      h.pane.routeFace = h.pane.captureNavigationFace();
      h.sync();

      expect(h.pane.routeFace).toBe("dashboard");
      expect(h.state.sidebarLayout).toEqual(layout);
      expect(sidebarMainPanel(h.state.sidebarLayout)?.slot).toBe("conversation");
      expect(sidebarActivePanel(h.state.sidebarLayout)?.slot).toBe("dashboard");
    },
  );

  it("relocates a visible full-width singleton in split and fullscreen views when a task menu exists", async () => {
    await import("../../components/board/board-view.tsx");
    const { pane } = createDashboardHarness();
    const board = { ...pane.resolveBoardView(), activeTabId: "research" };
    const resolveBoard = vi.spyOn(pane, "resolveBoardView").mockReturnValue(board);
    const expanded = openDashboardPresentation({ columns: [] }, "expanded");
    expect(pane.pageBoardWidgetMenu(expanded)?.widget.name).toBe("source-map");
    expect(
      pane.pageBoardWidgetMenu(openDashboardPresentation(expanded, "split"))?.widget.name,
    ).toBe("source-map");
    const split = openDashboardPresentation(expanded, "split");
    const side = promoteSidebarPanel(ensureSidebarConversation(split), "conversation");
    expect(pane.pageBoardWidgetMenu(side)?.widget.name).toBe("source-map");
    expect(pane.pageBoardWidgetMenu(openSlot(side, "workspace"))).toBeUndefined();
    expect(pane.pageBoardWidgetMenu(closeSlot(side, "dashboard"))).toBeUndefined();
    resolveBoard.mockReturnValue({ ...board, activeTabId: "main" });
    expect(pane.pageBoardWidgetMenu(expanded)).toBeUndefined();
    const narrow = {
      ...board,
      snapshot: {
        ...board.snapshot,
        widgets: board.snapshot.widgets.map((widget) =>
          widget.name === "source-map" ? { ...widget, sizeW: 6 } : widget,
        ),
      },
    };
    resolveBoard.mockReturnValue(narrow);
    expect(pane.pageBoardWidgetMenu(expanded)).toBeUndefined();
    resolveBoard.mockReturnValue(board);
    pane.visuallyPresented = false;
    expect(pane.pageBoardWidgetMenu(expanded)).toBeUndefined();
    pane.visuallyPresented = true;
    pane.state.sessionsResult = null;
    expect(pane.pageBoardWidgetMenu(expanded)).toBeUndefined();
  });

  it("admits relocated widget actions only through the current mounted board", async () => {
    await import("../../components/board/board-view.tsx");
    const { pane, state } = createDashboardHarness();
    state.sidebarLayout = openDashboardPresentation({ columns: [] }, "expanded");
    const board = { ...pane.resolveBoardView(), activeTabId: "research" };
    const resolveBoard = vi.spyOn(pane, "resolveBoardView").mockReturnValue(board);
    const menu = expectDefined(pane.pageBoardWidgetMenu(state.sidebarLayout), "page menu");
    const selectItem = vi.fn();
    const view = Object.assign(document.createElement("openclaw-board-view"), {
      snapshot: board.snapshot,
      session: { sessionKey: key, agentId: "main" },
      selectPageWidgetMenuItem: selectItem,
    });
    Reflect.set(pane, "boardView", view);
    menu.onSelect("remove");
    expect(selectItem).not.toHaveBeenCalled();
    document.body.append(view);
    menu.onSelect("remove");
    expect(selectItem).toHaveBeenCalledExactlyOnceWith(
      menu.widget.name,
      menu.widget.revision,
      "remove",
    );
    resolveBoard.mockReturnValue({ ...board, provider: { ...board.provider } });
    menu.onSelect("remove");
    resolveBoard.mockReturnValue({
      ...board,
      snapshot: {
        ...board.snapshot,
        widgets: board.snapshot.widgets.map((widget) => ({ ...widget })),
      },
    });
    menu.onSelect("remove");
    resolveBoard.mockReturnValue(board);
    view.session = { ...view.session, sessionKey: "agent:main:replacement" };
    menu.onSelect("remove");
    expect(selectItem).toHaveBeenCalledTimes(1);
  });

  it("opens the personal expanded preference through the registered keyboard handler", () => {
    const h = createDashboardHarness({
      savedLayout: {
        ...openDashboardPresentation({ columns: [] }, "expanded"),
        dashboardPresentationOverride: "expanded",
      },
    });
    h.pane.routeFace = "chat";
    h.pane.active = true;
    h.state.updateSidebarLayout(closeSlot(h.state.sidebarLayout, "dashboard"));
    const event = new KeyboardEvent("keydown", {
      key: "G",
      code: "KeyG",
      metaKey: true,
      shiftKey: true,
      altKey: true,
      cancelable: true,
    });
    h.pane.handleDocumentKeydown(event);
    expect(event.defaultPrevented).toBe(true);
    expectPresentation(h.state.sidebarLayout, true);
    expect(h.saved()?.dashboardPresentationOverride).toBe("expanded");
  });

  it("does not overwrite a newer cross-tab choice when opening Files", () => {
    const h = createDashboardHarness({
      row: session({ boardPresentation: "expanded" }),
      savedLayout: {
        ...openDashboardPresentation({ columns: [] }, "expanded"),
        dashboardPresentationOverride: null,
      },
    });
    h.sync();
    const current = h.state.sidebarLayout;
    patchSettings({
      sidebarSessionLayouts: { [key]: { ...current, dashboardPresentationOverride: "split" } },
    });
    h.state.updateSidebarLayout(openSlot(current, "workspace"));
    expect(h.saved()?.dashboardPresentationOverride).toBe("split");
    expect(h.state.sidebarLayout.dashboardPresentationOverride).toBe("split");
    h.revisit();
    expect(sidebarMainPanel(h.state.sidebarLayout)?.slot).toBe("dashboard");
    expect(h.state.sidebarLayout.expanded).toBe(false);
    expect(isSidebarSlotVisible(h.state.sidebarLayout, "workspace")).toBe(true);
  });

  it.each([
    { initial: "expanded", next: null, shared: "split" },
    { initial: "expanded", next: "split", shared: "expanded" },
    { initial: "split", next: "expanded", shared: "split" },
    { initial: "split", next: undefined, shared: "expanded" },
  ] as const)(
    "opens Dashboard with override $next and shared default $shared",
    ({ initial, next, shared }) => {
      const initialLayout = openDashboardPresentation({ columns: [] }, initial);
      const savedLayout = {
        ...(next === undefined ? openSlot(initialLayout, "terminal") : initialLayout),
        ...(next === undefined ? {} : { dashboardPresentationOverride: initial }),
      };
      const h = createDashboardHarness({
        savedLayout,
        row: session({ boardPresentation: shared }),
      });
      h.sync();
      if (next !== undefined) {
        h.state.updateSidebarLayout(openSlot(h.state.sidebarLayout, "terminal"));
      }
      const rails = createChatPaneRails({
        state: h.state,
        sidebarLayout: h.state.sidebarLayout,
        presentationId: "cross-tab-dashboard",
        presented: true,
        gatewaySnapshot: h.pane.context.gateway.snapshot,
        updateSidebarLayout: h.state.updateSidebarLayout,
      });
      if (next !== undefined) {
        patchSettings({
          sidebarSessionLayouts: { [key]: { ...savedLayout, dashboardPresentationOverride: next } },
        });
      }
      rails.openPanelSlot("dashboard");
      expectPresentation(
        h.state.sidebarLayout,
        next !== undefined && (next ?? shared) === "expanded",
      );
      expect(h.saved()?.dashboardPresentationOverride).toBe(next);
      if (next === undefined) {
        h.revisit();
        expectPresentation(h.state.sidebarLayout, false);
      }
    },
  );

  it.each(["split", "expanded"] as const)(
    "keeps a transient %s request through Chat-to-Dashboard activation, but not a revisit",
    (requested) => {
      const shared = requested === "expanded" ? "split" : "expanded";
      const h = createDashboardHarness({ row: session({ boardPresentation: shared }) });
      h.pane.routeFace = "chat";
      h.sync();
      h.pane.handleBoardCommand({
        sessionKey: key,
        command: { kind: "set_chat_dock", dock: requested === "expanded" ? "hidden" : "right" },
      });
      expectPresentation(h.state.sidebarLayout, requested === "expanded");
      h.sync();
      h.pane.routeFace = "dashboard";
      h.sync();
      expectPresentation(h.state.sidebarLayout, requested === "expanded");
      expect(
        loadSettings().sidebarSessionLayouts?.[key]?.dashboardPresentationOverride,
      ).toBeUndefined();
      expect(h.saved()).toBeUndefined();
      h.resize();
      expect(h.saved()?.dashboardPresentationOverride).toBeNull();
      h.pane.routeFace = "chat";
      h.sync();
      h.pane.routeFace = "dashboard";
      h.sync();
      expectPresentation(h.state.sidebarLayout, shared === "expanded");
      h.revisit();
      expectPresentation(h.state.sidebarLayout, shared === "expanded");
    },
  );

  it("waits for the selected authoritative row, then inherits without creating an override", () => {
    const h = createDashboardHarness({ metadataPending: true });
    h.sync();
    expect(isSidebarSlotVisible(h.state.sidebarLayout, "dashboard")).toBe(false);
    expect(h.saved()).toBeUndefined();
    h.pane.routeFace = h.pane.captureNavigationFace();
    expect(h.pane.routeFace).toBe("dashboard");
    h.state.sessionsResult = sessionsResult([session({ key: "agent:main:other" })], 10);
    h.sync();
    expect(isSidebarSlotVisible(h.state.sidebarLayout, "dashboard")).toBe(false);

    h.publishRow(session({ boardPresentation: "expanded" }));
    h.sync();
    expectPresentation(h.state.sidebarLayout, true);
    expect(h.saved()).toBeUndefined();
    h.resize();
    expect(h.saved()?.dashboardPresentationOverride).toBeNull();
    expect(h.saved()?.columns[0]?.width).toBe(620);

    h.publishRow(session({ boardPresentation: "split", updatedAt: 20 }));
    h.sync();
    expectPresentation(h.state.sidebarLayout, true);
    h.revisit();
    expectPresentation(h.state.sidebarLayout, false);
    expect(h.state.sidebarLayout.columns[0]?.width).toBe(620);
  });

  it("updates the session cache without rearranging its active viewer", async () => {
    const h = createDashboardHarness();
    await h.sessions.refresh({ agentId: "main", force: true });
    onTestFinished(
      h.sessions.subscribe((next) => {
        h.state.sessionsResult = next.result;
      }),
    );
    h.sync();
    h.emitGatewayEvent("sessions.changed", {
      ...session({ boardPresentation: "expanded", updatedAt: 20 }),
      sessionKey: key,
      reason: "patch",
    });
    expect(h.state.sessionsResult?.sessions[0]?.boardPresentation).toBe("expanded");
    h.sync();
    expectPresentation(h.state.sidebarLayout, false);
    const menu = await h.header();
    await vi.dynamicImportSettled();
    await waitForSolid(() => expect(menu.querySelector(defaultAction)).not.toBeNull());
    h.revisit();
    expectPresentation(h.state.sidebarLayout, true);
    const revisitedMenu = await h.header();
    await waitForSolid(() => {
      expect(revisitedMenu.querySelector(defaultAction)).toBeNull();
      expect(revisitedMenu.querySelector(defaultStatus)?.textContent).toContain(
        t("chat.sidePanel.currentViewIsDefault"),
      );
    });
    expect(h.saved()).toBeUndefined();
  });

  it("preserves a personal split preference through a focused link and resize", async () => {
    const h = createDashboardHarness({ row: session({ boardPresentation: "expanded" }) });
    h.sync();
    const menu = await h.header();
    expect(menu.querySelector('[data-value="dashboard-expand"]')?.textContent).toContain(
      "Restore split",
    );
    await select(menu, "dashboard-expand");
    expectPresentation(h.state.sidebarLayout, false);
    expect(h.saved()?.dashboardPresentationOverride).toBe("split");

    h.pane.dashboardExpanded = true;
    h.revisit();
    expectPresentation(h.state.sidebarLayout, true);
    h.resize();
    expect(h.saved()?.dashboardPresentationOverride).toBe("split");
    h.pane.dashboardExpanded = false;
    h.revisit();
    expectPresentation(h.state.sidebarLayout, false);
  });

  it("records and clears a personal choice through the dashboard panel focus control", () => {
    const h = createDashboardHarness();
    h.sync();
    const focusPanel = () => {
      const dashboard = h.state.sidebarLayout.columns[0]?.panels.find(
        (panel) => panel.slot === "dashboard",
      );
      expect(dashboard).toBeDefined();
      const layout = expectDefined(h.pane.render().layout, "Dashboard pane layout");
      layout.region.callbacks.togglePanelExpanded(dashboard!.id);
    };
    focusPanel();
    expectPresentation(h.state.sidebarLayout, true);
    expect(h.saved()?.dashboardPresentationOverride).toBe("expanded");
    focusPanel();
    expectPresentation(h.state.sidebarLayout, false);
    expect(h.saved()?.dashboardPresentationOverride).toBeNull();
  });

  it.each([
    { name: "side tab with personal override", override: "split" as const, focused: false },
    { name: "focused Chat inheriting shared default", override: null, focused: true },
  ])("restores a $name across revisits and recreation", ({ override, focused }) => {
    const split = openDashboardPresentation({ columns: [] }, "split");
    const side = openSlot(ensureSidebarConversation(split), "companion");
    const savedLayout = normalizeSidebarLayout({
      ...(focused ? setSidebarExpanded(side, true) : setSidebarDock(side, "left")),
      dashboardPresentationOverride: override,
    });
    const row = session({ boardPresentation: override === null ? "split" : "expanded" });
    const h = createDashboardHarness({ savedLayout, row });
    h.sync();
    if (focused) {
      expect(h.state.sidebarLayout).toEqual(savedLayout);
    } else {
      expect(sidebarMainPanel(h.state.sidebarLayout)?.slot).toBe("conversation");
      expect(sidebarActivePanel(h.state.sidebarLayout)?.slot).toBe("companion");
    }
    h.revisit();
    expect(h.state.sidebarLayout).toEqual(savedLayout);
    expect(h.saved()).toEqual(savedLayout);
    const reopened = createDashboardHarness({ savedLayout: h.saved(), row });
    reopened.sync();
    expect(reopened.state.sidebarLayout).toEqual(savedLayout);
    expect(reopened.saved()).toEqual(savedLayout);
  });

  it.each(["shared default", "expanded link", "tool command"] as const)(
    "reveals Dashboard over an inactive retained tab for an explicit %s",
    (activation) => {
      const savedLayout = normalizeSidebarLayout({
        ...openSlot(openDashboardPresentation({ columns: [] }, "split"), "workspace"),
        dashboardPresentationOverride: null,
      });
      const h = createDashboardHarness({
        savedLayout,
        row: session({ boardPresentation: activation === "shared default" ? "expanded" : "split" }),
        expandedLink: activation === "expanded link",
      });
      h.sync();
      if (activation === "tool command") {
        h.pane.handleBoardCommand({
          sessionKey: key,
          command: { kind: "set_chat_dock", dock: "right" },
        });
      }
      expect(isSidebarSlotVisible(h.state.sidebarLayout, "dashboard")).toBe(true);
      expectPresentation(h.state.sidebarLayout, activation !== "tool command");
      expect(h.saved()).toEqual(savedLayout);
    },
  );

  it.each([null, "split", "expanded"] as const)(
    "resolves saved override %s while metadata loads",
    (override) => {
      const savedLayout = {
        ...openDashboardPresentation({ columns: [] }, "split"),
        dashboardPresentationOverride: override,
      };
      const h = createDashboardHarness({ savedLayout, metadataPending: true });
      h.sync();
      expectPresentation(h.state.sidebarLayout, override === "expanded");
      expect(h.saved()?.dashboardPresentationOverride).toBe(override);
      h.publishRow(session({ boardPresentation: "expanded" }));
      h.sync();
      expectPresentation(h.state.sidebarLayout, override !== "split");
      expect(h.saved()?.dashboardPresentationOverride).toBe(override);
    },
  );

  it.each([true, false])(
    "preserves an unmarked legacy layout verbatim, including open=%s, across revisits",
    (open) => {
      const savedLayout = normalizeSidebarLayout({
        ...setSidebarDock(
          promoteSidebarPanel(
            openSlot(openSlot({ columns: [] }, "dashboard"), "terminal"),
            "terminal",
          ),
          "left",
        ),
        open,
      });
      const h = createDashboardHarness({ savedLayout, metadataPending: true });
      h.sync();
      expect(h.state.sidebarLayout).toEqual(savedLayout);
      h.publishRow(session({ boardPresentation: "expanded" }));
      h.revisit();
      expect(h.state.sidebarLayout).toEqual(savedLayout);
      h.resize();
      expect(h.saved()).not.toHaveProperty("dashboardPresentationOverride");
      const resized = structuredClone(h.state.sidebarLayout);
      h.revisit();
      expect(h.state.sidebarLayout).toEqual(resized);
      expect(sidebarMainPanel(h.state.sidebarLayout)?.slot).toBe("terminal");
    },
  );
});

describe("dashboard shared default in the native Dashboard menu", () => {
  it("identifies the builtin split default without offering a write", async () => {
    const h = createDashboardHarness({
      row: session({
        boardPresentation: undefined,
      }),
    });
    h.sync();
    const menu = await h.header();
    const status = menu.querySelector(defaultStatus);
    expect(status?.getAttribute("role")).toBe("note");
    expect(status?.textContent).toContain(t("chat.sidePanel.currentViewIsDefault"));
    expect(status?.textContent).toContain(t("chat.sidePanel.defaultViewDescription"));
    expect(menu.querySelector(defaultAction)).toBeNull();
    await select(menu, "dashboard-default-status");
    expect(h.request.mock.calls.some(([method]) => method === "sessions.patch")).toBe(false);
    expectPresentation(h.state.sidebarLayout, false);
  });

  it.each([
    "read only",
    "restricted viewer",
    "chat already default",
    "disconnected",
    "missing session id",
  ] as const)("does not offer a shared default for %s", async (reason) => {
    const h = createDashboardHarness({
      scopes: reason === "read only" ? ["operator.read"] : undefined,
      row: session({
        boardPresentation: "split",
        boardFace: reason === "chat already default" ? "chat" : "dashboard",
        ...(reason === "restricted viewer"
          ? { visibility: "read-only", sharingRole: "viewer" }
          : {}),
        ...(reason === "missing session id" ? { sessionId: undefined } : {}),
      }),
    });
    h.state.sidebarLayout = openDashboardPresentation(h.state.sidebarLayout, "expanded");
    if (reason === "chat already default") {
      h.state.sidebarLayout = closeSlot(h.state.sidebarLayout, "dashboard");
      expect(h.layoutDefault()).toMatchObject({
        kind: "status",
        label: t("chat.sidePanel.chatIsDefault"),
      });
      expect(h.layoutDefault()).not.toHaveProperty("onActivate");
    }
    if (reason === "disconnected") {
      h.state.connected = false;
    }
    const menu = await h.header();
    expect(menu.querySelector(defaultAction)).toBeNull();
    expect(menu.querySelector(defaultStatus)).toBeNull();
  });

  it("can make Chat the default after closing Dashboard without changing its presentation", async () => {
    const h = createDashboardHarness({ row: session({ boardPresentation: "expanded" }) });
    h.sync();
    h.state.sidebarLayout = closeSlot(h.state.sidebarLayout, "dashboard");
    const layout = structuredClone(h.state.sidebarLayout);
    const action = h.layoutDefault();
    if (!action || action.kind === "status") {
      throw new Error("Expected the Layout menu to offer opening in Chat");
    }
    expect(action.label).toBe(t("chat.sidePanel.openInChatByDefault"));
    const patch = vi.spyOn(h.sessions, "patch");
    const save = vi.spyOn(h.pane, "saveDashboardDefault");
    const reply = pendingSave(h);
    void action.onActivate();
    expect(patch).toHaveBeenCalledExactlyOnceWith(
      key,
      { boardFace: "chat" },
      { agentId: "main", expectedSessionId: "dashboard-session" },
    );
    reply.resolve({
      ok: true,
      key,
      path: "(multiple)",
      entry: { sessionId: "dashboard-session", updatedAt: 20, boardFace: "chat" },
    });
    await save.mock.results[0]?.value;
    expect(h.state.sidebarLayout).toEqual(layout);
    expect(showToast).toHaveBeenCalledWith({
      severity: "success",
      message: t("chat.sidePanel.chatDefaultSaved"),
      anchor: h.pane.element,
    });
  });

  it("saves the opening face when presentation already matches, without rearranging or duplicate writes", async () => {
    const h = createDashboardHarness({
      row: session({ boardFace: undefined, boardPresentation: "expanded" }),
    });
    await h.sessions.refresh({ agentId: "main", force: true });
    const stop = h.sessions.subscribe((next) => {
      h.state.sessionsResult = next.result;
    });
    onTestFinished(stop);
    expandDashboard(h, { dashboardPresentation: "personal" });
    const layout = structuredClone(h.state.sidebarLayout);
    const persisted = structuredClone(h.saved());
    const reply = pendingSave(h);
    const save = vi.spyOn(h.pane, "saveDashboardDefault");
    const patch = vi.spyOn(h.sessions, "patch");
    let menu = await h.header();
    await select(menu, "dashboard-default");
    const operation = save.mock.results[0]?.value;
    expect(operation).toBeDefined();
    menu = await h.header();
    expect(menu.querySelector(defaultAction)?.getAttribute("aria-disabled")).toBe("true");
    expect(menu.querySelector(defaultAction)?.textContent).toContain(
      t("chat.sidePanel.savingDefault"),
    );
    await select(menu, "dashboard-default");
    expect(patch).toHaveBeenCalledExactlyOnceWith(
      key,
      { boardFace: "dashboard", boardPresentation: "expanded" },
      { agentId: "main", expectedSessionId: "dashboard-session" },
    );
    expect(h.sessions.state.result?.sessions[0]?.boardFace).toBeUndefined();
    reply.resolve({
      ok: true,
      key,
      path: "(multiple)",
      entry: {
        sessionId: "dashboard-session",
        updatedAt: 20,
        boardFace: "dashboard",
        boardPresentation: "expanded",
      },
    });
    await operation;
    expect(h.sessions.state.result?.sessions[0]).toMatchObject({
      boardFace: "dashboard",
      boardPresentation: "expanded",
    });
    expect(h.state.sidebarLayout).toEqual(layout);
    expect(h.saved()).toEqual(persisted);
    menu = await h.header();
    expect(menu.querySelector(defaultAction)).toBeNull();
    expect(menu.querySelector(defaultStatus)?.textContent).toContain(
      t("chat.sidePanel.currentViewIsDefault"),
    );
    await select(menu, "dashboard-default-status");
    expect(patch).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith({
      severity: "success",
      message: t("chat.sidePanel.defaultSaved"),
      anchor: h.pane.element,
    });
  });

  it.each([
    { revisited: false, unrelated: false },
    { revisited: false, unrelated: true },
    { revisited: true, unrelated: false },
    { revisited: true, unrelated: true },
  ])(
    "clears only the matching rejected save on successful retry (revisited=$revisited, unrelated=$unrelated)",
    async ({ revisited, unrelated }) => {
      const h = createDashboardHarness();
      expandDashboard(h, { dashboardPresentation: "personal" });
      const before = structuredClone(h.saved());
      const reply = pendingSave(h);
      const save = vi.spyOn(h.pane, "saveDashboardDefault");
      const patch = vi.spyOn(h.sessions, "patch");
      await select(await h.header(), "dashboard-default");
      const operation = save.mock.results[0]?.value;
      expect(operation).toBeDefined();
      expect((await h.header()).querySelector(defaultAction)?.getAttribute("aria-disabled")).toBe(
        "true",
      );
      const error = gatewayRequestError("UNAVAILABLE", "Dashboard default denied", {
        details: { reference: "synthetic-reference" },
      });
      reply.reject(error);
      await operation;
      expect(h.state.lastError).toBe(error.message);
      expect(h.state.lastErrorDetail).toBe(error);
      expect(h.state.pausedError).toBe(error.message);
      expect(h.state.chatError).toBe(error.message);
      expect(showToast).not.toHaveBeenCalled();
      expect(patch).toHaveBeenCalledTimes(1);
      expect(h.state.sessionsResult?.sessions[0]?.boardPresentation).toBe("split");

      if (revisited) {
        const previousOwner = h.pane.headerOutcomeOwner;
        h.revisit();
        expect(h.pane.headerOutcomeOwner).not.toBe(previousOwner);
        expect(h.state.lastErrorDetail).toBe(error);
      }
      const next = pendingSave(h);
      const retry = await h.header();
      expect(retry.querySelector(defaultAction)?.getAttribute("aria-disabled")).not.toBe("true");
      await select(retry, "dashboard-default");
      expect(h.state.lastErrorDetail).toBe(error);
      const other = new Error(error.message);
      if (unrelated) {
        h.state.setRecoverableChatError(other.message, other);
        expect(h.state.pausedError).toBeNull();
      }
      next.resolve({
        ok: true,
        key,
        path: "(multiple)",
        entry: { sessionId: "dashboard-session", updatedAt: 20, boardPresentation: "expanded" },
      });
      await save.mock.results[1]?.value;
      expect(h.state.lastError).toBe(unrelated ? other.message : null);
      expect(h.state.lastErrorDetail).toBe(unrelated ? other : undefined);
      expect(h.state.pausedError).toBeNull();
      expect(h.state.chatError).toBe(unrelated ? other.message : null);
      expect(patch.mock.calls).toEqual([
        [
          key,
          { boardFace: "dashboard", boardPresentation: "expanded" },
          { agentId: "main", expectedSessionId: "dashboard-session" },
        ],
        [
          key,
          { boardFace: "dashboard", boardPresentation: "expanded" },
          { agentId: "main", expectedSessionId: "dashboard-session" },
        ],
      ]);
      expect(h.saved()).toEqual(before);
      expect(showToast).toHaveBeenCalledExactlyOnceWith({
        severity: "success",
        message: t("chat.sidePanel.defaultSaved"),
        anchor: h.pane.element,
      });
    },
  );

  it("reports the defensive null result without inventing a cause", async () => {
    const h = createDashboardHarness();
    expandDashboard(h, { persist: false });
    vi.spyOn(h.sessions, "patch").mockResolvedValueOnce(null);
    await h.pane.saveDashboardDefault(session(), "main");
    expect(h.state.lastError).toBe(t("chat.sidePanel.defaultSaveError"));
    const retry = (await h.header()).querySelector<HTMLButtonElement>(defaultAction);
    expect(retry?.textContent).toContain(t("chat.sidePanel.useViewAsDefault"));
    expect(retry?.disabled).toBe(false);
    expect(showToast).not.toHaveBeenCalled();
  });

  it.each([
    { changed: "session incarnation", success: false },
    { changed: "session incarnation", success: true },
    { changed: "hidden pane", success: false },
    { changed: "hidden pane", success: true },
    { changed: "Gateway", success: false },
    { changed: "Gateway", success: true },
  ] as const)(
    "does not publish a late save outcome after $changed changes (success=$success)",
    async ({ changed, success }) => {
      const h = createDashboardHarness();
      expandDashboard(h, { persist: false });
      const reply = pendingSave(h);
      const operation = h.pane.saveDashboardDefault(session(), "main");
      expect(h.request.mock.calls.filter(([method]) => method === "sessions.patch")).toHaveLength(
        1,
      );
      if (changed === "session incarnation") {
        h.publishRow(session({ sessionId: "replacement-session", updatedAt: 30 }));
      } else if (changed === "hidden pane") {
        Object.defineProperty(h.pane, "isConnected", { configurable: true, value: false });
        h.pane.presented = false;
        Object.defineProperty(h.pane, "isConnected", { configurable: true, value: true });
      } else {
        h.pane.applyGatewaySnapshot({ ...h.pane.context.gateway.snapshot, phase: "reconnecting" });
      }
      if (success) {
        reply.resolve({
          ok: true,
          key,
          path: "(multiple)",
          entry: { sessionId: "dashboard-session", updatedAt: 20, boardPresentation: "expanded" },
        });
      } else {
        reply.reject(new Error("Late rejected save"));
      }
      await operation;
      expect(showToast).not.toHaveBeenCalled();
      expect(h.state.chatError).toBeNull();
      expect(h.state.lastError).not.toBe("Late rejected save");
      expect(h.saved()).toBeUndefined();
    },
  );

  it.each(["incarnation", "agent owner"] as const)(
    "rechecks the selected %s before a captured menu can save",
    async (changed) => {
      const original = session(changed === "agent owner" ? { key: "global" } : {});
      const h = createDashboardHarness({ row: original });
      expandDashboard(h, { persist: false });
      const menu = await h.header();
      if (changed === "agent owner") {
        h.state.assistantAgentId = "work";
        h.state.sessionsResultAgentId = "work";
        h.publishRow({ ...original, agentId: "work", updatedAt: 30 });
      } else {
        h.publishRow({ ...original, sessionId: "replacement-session", updatedAt: 30 });
      }
      await select(menu, "dashboard-default");
      expect(h.request.mock.calls.some(([method]) => method === "sessions.patch")).toBe(false);
    },
  );
});
