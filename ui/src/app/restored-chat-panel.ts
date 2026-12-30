import { sessionRefFromPath } from "../app-session-route-paths.ts";
import type { ChatPanelReservation } from "../lib/right-dock-width.ts";
import { parseCatalogSessionKey } from "../lib/sessions/catalog-key.ts";
import { buildAgentMainSessionKey } from "../lib/sessions/session-key.ts";
import { sidebarConversationProjection } from "../pages/chat/sidebar-layout-geometry.ts";
import { closeSlot } from "../pages/chat/sidebar-layout.ts";
import { loadSettings, type UiSettings } from "./settings.ts";

function linkedSessionKey(basePath: string, settings: UiSettings): string | undefined {
  const target = sessionRefFromPath(location.pathname, basePath);
  if (!target) {
    return settings.sessionKey;
  }
  if (target.kind === "main") {
    return buildAgentMainSessionKey({ agentId: target.agentId });
  }
  if (target.kind === "short") {
    return undefined;
  }
  return !target.slugCandidate || settings.sidebarSessionLayouts?.[target.sessionKey]
    ? target.sessionKey
    : undefined;
}

export function restoredPanelReservation(
  basePath: string,
  routedSessionKey?: string | null,
): (ChatPanelReservation & { readonly sessionKey: string }) | null | undefined {
  const settings = loadSettings();
  const sessionKey = routedSessionKey || linkedSessionKey(basePath, settings);
  if (!sessionKey) {
    return undefined;
  }
  const saved = settings.sidebarSessionLayouts?.[sessionKey];
  if (!saved || settings.chatSplitLayout) {
    return null;
  }
  const presented = closeSlot(saved, "companion");
  const layout = settings.dashboardPanelUnavailable ? closeSlot(presented, "dashboard") : presented;
  const conversationWidth = sidebarConversationProjection(
    layout,
    parseCatalogSessionKey(sessionKey) ? undefined : "desktop",
  );
  return conversationWidth
    ? {
        paneWidth: (width) => width,
        paneKey: "restored",
        conversationWidth,
        key: saved,
        sessionKey,
      }
    : null;
}
