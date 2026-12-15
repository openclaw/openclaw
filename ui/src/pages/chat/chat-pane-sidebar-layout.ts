import type { ApplicationGateway } from "../../app/gateway.ts";
import { parseCatalogSessionKey } from "../../lib/sessions/catalog-key.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import type { ChatMobileHost } from "./chat-mobile-host.ts";
import { sidebarPanelDefinitions } from "./chat-pane-embedded-panels.ts";
import type { ResolvedBoardView } from "./chat-pane-shared.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import type { SidebarFullMessageLoader } from "./components/chat-sidebar-content-types.ts";
import type { SidebarRegionParams } from "./components/chat-sidebar-region-types.ts";
import {
  closeSlot,
  fitSidebarLayout,
  openSlot,
  ensureSidebarConversation,
  promoteSidebarPanel,
  isSidebarNewTabActive,
  type SidebarLayout,
} from "./sidebar-layout.ts";

export function renderSidebarRegion(params: SidebarRegionParams) {
  const panelIdPrefix = `chat-panel-${encodeURIComponent(params.presentationId)}`;
  return Object.assign(params, {
    panelIdPrefix,
    panelDefinitions: params.panelDefinitions ?? sidebarPanelDefinitions(),
  });
}

export function resolveSidebarLayoutForBoard(params: {
  board: ResolvedBoardView;
  layout: SidebarLayout;
  paneWidth: () => number;
}): SidebarLayout {
  let layout = params.layout;
  if (!params.board.available) {
    layout = closeSlot(layout, "dashboard");
  } else if (params.board.face === "dashboard" && layout.columns.length === 0) {
    layout = openSlot(layout, "dashboard");
  }
  return layout.columns.length ? (fitSidebarLayout(layout, params.paneWidth()) ?? layout) : layout;
}

export function presentMobileSidebarLayout(
  layout: SidebarLayout,
  mobile: ChatMobileHost,
): SidebarLayout {
  const next = ensureSidebarConversation(layout);
  const conversation = next.columns[0]!.panels.find((panel) => panel.slot === "conversation")!;
  const shown =
    next.mainPanelId === conversation.id ? next : promoteSidebarPanel(next, conversation.id);
  const panels = layout.columns[0]?.panels;
  const selected =
    panels?.find(
      (panel) => panel.slot === mobile.destination.slot && panel.slot !== "conversation",
    ) ??
    panels?.find(
      (panel) => panel.id === layout.columns[0]?.activePanelId && panel.slot !== "conversation",
    );
  if (!mobile.destination.slot && isSidebarNewTabActive(layout)) {
    shown.columns[0]!.activePanelId = layout.newTab!.id;
  } else if (selected) {
    shown.columns[0]!.activePanelId = selected.id;
  }
  return {
    ...shown,
    open:
      (mobile.open || mobile.exiting) && !mobile.suspended && mobile.destination.area === "panels",
    expanded: false,
    expandedSide: false,
  };
}

const fullMessageLoaders = new WeakMap<ChatPageHost, SidebarFullMessageLoader>();

export function createSidebarFullMessageLoader(
  state: ChatPageHost,
  gateway: ApplicationGateway,
): SidebarFullMessageLoader | null {
  if (parseCatalogSessionKey(state.sessionKey) || !state.client || !state.connected) {
    return null;
  }
  let load = fullMessageLoaders.get(state);
  if (!load) {
    load = async (request) => {
      const current = captureChatConnectionOwner(state);
      const { sessionKey, currentSessionId, mediaPolicyEpoch } = state;
      const { loadFullMessage } = await import("./chat-full-message.runtime.ts");
      return current() &&
        state.sessionKey === sessionKey &&
        state.currentSessionId === currentSessionId &&
        state.mediaPolicyEpoch === mediaPolicyEpoch
        ? loadFullMessage(state, gateway, request)
        : null;
    };
    fullMessageLoaders.set(state, load);
  }
  return load;
}
