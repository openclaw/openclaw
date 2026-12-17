import { createComponent } from "solid-js";
import { expect, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import type { SessionWorkspaceGetResult, SessionWorkspaceListResult } from "../api/types.ts";
import type { ApplicationContext } from "../app/context.ts";
import { ApplicationProvider } from "../lib/reactive/context.ts";
import {
  createGatewayBrowserClientFixture,
  createInitializationContext,
} from "../pages/chat/chat-application-context.test-support.ts";
import { sidebarPanelDefinitions } from "../pages/chat/chat-pane-embedded-panels.ts";
import type { SidebarPanelDefinitionParams } from "../pages/chat/chat-pane-embedded-types.ts";
import { createChatPaneRails } from "../pages/chat/chat-pane-rails.ts";
import { renderSidebarRegion } from "../pages/chat/chat-pane-sidebar-layout.ts";
import { SidebarRegionView } from "../pages/chat/chat-pane-sidebar-view.tsx";
import { createSessionCapabilityFixture } from "../pages/chat/chat-session-capability.test-support.ts";
import type { ChatPageHost } from "../pages/chat/chat-state-host.ts";
import { createPageState } from "../pages/chat/chat-state-page.ts";
import { createChatProps } from "../pages/chat/chat-view.test-helpers.ts";
import "../pages/chat/components/chat-detail-panel.tsx";
import "../pages/chat/components/chat-files-panel.tsx";
import { createSessionWorkspaceProps } from "../pages/chat/components/chat-session-workspace-panel.ts";
import "../pages/chat/components/chat-sidebar-region.runtime.tsx";
import {
  isSidebarSlotVisible,
  type SidebarLayout,
  type SidebarSlotId,
} from "../pages/chat/sidebar-layout.ts";
import { installResizeObserverStub } from "./resize-observer.ts";
import { createSidebarRegionCallbackMocks } from "./sidebar-region-callbacks.ts";
import { mountSolid } from "./solid-render.tsx";
import { waitForSolid } from "./solid-settle.ts";

const panelViews = new WeakMap<
  HTMLElement,
  {
    primary: HTMLElement;
    update: (props: ReturnType<typeof renderSidebarRegion>) => void;
  }
>();

function ChatPanelPrimary() {
  const primary = document.createElement("main");
  primary.textContent = "Chat";
  return primary;
}

export async function renderPanelFixture(
  mount: HTMLElement,
  layout: SidebarLayout,
  definitions: ReturnType<typeof sidebarPanelDefinitions>,
  closePanelSlot: (slot: SidebarSlotId) => void = vi.fn(),
  context: ApplicationContext = createInitializationContext(),
) {
  installResizeObserverStub();
  const existing = panelViews.get(mount);
  const primary = existing?.primary ?? ChatPanelPrimary();
  const props = renderSidebarRegion({
    presentationId: "sidebar-layout-fixture",
    availableWidth: 1400,
    callbacks: createSidebarRegionCallbackMocks({ closeSlot: closePanelSlot }),
    layout,
    narrow: false,
    panelDefinitions: definitions,
    primary,
  });
  if (existing) {
    existing.update(props);
  } else {
    const view = mountSolid(
      (regionProps: ReturnType<typeof renderSidebarRegion>) =>
        createComponent(ApplicationProvider, {
          value: context,
          host: mount,
          get children() {
            return createComponent(SidebarRegionView, regionProps);
          },
        }),
      props,
      mount,
    );
    panelViews.set(mount, { primary, update: (next) => view.update(next) });
    onTestFinished(() => {
      panelViews.delete(mount);
    });
  }
  if (layout.columns.length) {
    await waitForSolid(() =>
      expect(mount.querySelector("openclaw-chat-sidebar-region")).not.toBeNull(),
    );
    await mount.querySelector("openclaw-chat-sidebar-region")!.updateComplete;
  }
  for (const [slot, tag] of [
    ["workspace", "openclaw-chat-files-panel"],
    ["detail", "openclaw-chat-detail-panel"],
  ] as const) {
    const view = definitions.find((entry) => entry.slot === slot)?.view;
    const kind = view?.detailContent?.kind;
    if (
      view &&
      isSidebarSlotVisible(layout, slot) &&
      (slot === "workspace" ||
        (kind && kind !== "tool-output" && kind !== "loading" && kind !== "unavailable"))
    ) {
      await waitForSolid(() => expect(mount.querySelector(tag)).not.toBeNull());
    }
  }
  await mount.querySelector("openclaw-chat-files-panel")?.updateComplete;
  await Promise.all(
    [...mount.querySelectorAll("openclaw-chat-detail-panel")].map((panel) => panel.updateComplete),
  );
}

export function sidebarPanelFixtureParams(
  state: ChatPageHost,
  overrides: Partial<SidebarPanelDefinitionParams> = {},
): SidebarPanelDefinitionParams {
  return {
    state,
    paneId: "review-intent",
    panePresentationId: "review-intent",
    subagentsInputRegion: "page",
    subagentsPresented: false,
    subagentsAvailable: false,
    onSubagentSessionSelect: vi.fn(),
    themeMode: "dark",
    agentId: "main",
    browserPresented: false,
    browserTabsInHeader: true,
    terminalTabsInHeader: true,
    browserRefreshOnPresentation: false,
    desktopPresented: false,
    desktopRefreshOnPresentation: false,
    desktopAvailable: false,
    desktopSource: null,
    desktopRuntimeConfig: null,
    desktopFocusHref: "",
    onDesktopFocusTargetChange: vi.fn(),
    dashboard: null,
    digest: null,
    activeRunId: null,
    pullRequests: [],
    companion: { turns: [], loading: false, draft: "" },
    companionPresented: false,
    companionFocusRequest: undefined,
    onCompanionSubmit: vi.fn(),
    onCompanionDraftChange: vi.fn(),
    connected: true,
    onClearCompanion: vi.fn(),
    discussion: null,
    discussionAvailable: false,
    discussionOpenUrl: null,
    discussionSourceGeneration: 0,
    pluginPanels: [],
    isPluginPanelPresented: () => false,
    detail: {
      chat: createChatProps({ sessionKey: state.sessionKey }),
      host: state,
    },
    workspace: createSessionWorkspaceProps(state),
    ...overrides,
  };
}

export function createReviewFixture() {
  const file = createDeferred<SessionWorkspaceGetResult | null>();
  const list = createDeferred<SessionWorkspaceListResult | null>();
  const sessions = createSessionCapabilityFixture({
    getFile: vi.fn(() => file.promise),
    listFiles: vi.fn(() => list.promise),
  });
  const mount = document.body.appendChild(document.createElement("div"));
  const context = { ...createInitializationContext(), sessions };
  const state = createPageState(context, { afterCommit: () => () => {} }, mount);
  state.client = createGatewayBrowserClientFixture();
  state.connected = true;
  state.connectionEpoch = 1;
  state.sessionKey = "agent:main:review-intent";
  state.sessionsResult = {
    ts: 1,
    path: "test",
    count: 1,
    defaults: { modelProvider: null, model: null, contextTokens: null },
    sessions: [{ key: state.sessionKey, kind: "direct", workspaceReadDisabledReason: null }],
  };
  state.sidebarLayout = { columns: [] };
  const preview = {
    sessionKey: state.sessionKey,
    root: "/synthetic/workspace",
    file: {
      kind: "read",
      path: "images/preview.png",
      name: "preview.png",
      missing: false,
      previewKind: "image",
      contentEncoding: "base64",
      mimeType: "image/png",
      content:
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aV9kAAAAASUVORK5CYII=",
    },
  } satisfies SessionWorkspaceGetResult;
  const rails = () =>
    createChatPaneRails({
      state,
      sidebarLayout: state.sidebarLayout,
      presentationId: "review-intent",
      presented: true,
      gatewaySnapshot: { ...context.gateway.snapshot, phase: "connected" },
      setObserverVisibility: vi.fn(),
      updateSidebarLayout: state.updateSidebarLayout,
    });
  onTestFinished(async () => {
    file.resolve(null);
    list.resolve(null);
    await Promise.allSettled([file.promise, list.promise]);
  });
  const renderPanels = async () => {
    const { closePanelSlot } = rails();
    const definitions = sidebarPanelDefinitions(sidebarPanelFixtureParams(state));
    await renderPanelFixture(mount, state.sidebarLayout, definitions, closePanelSlot, context);
  };
  return { context, file, list, mount, preview, rails, renderPanels, sessions, state };
}
