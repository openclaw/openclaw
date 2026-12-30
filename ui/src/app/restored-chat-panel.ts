import { sessionRefFromPath } from "../app-session-route-paths.ts";
import type { ChatPanelReservation } from "../lib/right-dock-width.ts";
import { parseCatalogSessionKey } from "../lib/sessions/catalog-key.ts";
import { buildAgentMainSessionKey } from "../lib/sessions/session-key.ts";
import { sidebarConversationProjection } from "../pages/chat/sidebar-layout-geometry.ts";
import { loadSettings } from "./settings.ts";

/** The saved panel of a single chat pane, known before the chat route has mounted. */
export function restoredPanelReservation(basePath: string): ChatPanelReservation | null {
  const settings = loadSettings();
  const target = sessionRefFromPath(location.pathname, basePath);
  const sessionKey =
    target?.kind === "main"
      ? buildAgentMainSessionKey({ agentId: target.agentId })
      : target?.kind === "literal"
        ? target.sessionKey
        : settings.sessionKey;
  const layout = settings.sidebarSessionLayouts?.[sessionKey];
  if (!layout || settings.chatSplitLayout) {
    return null;
  }
  const conversationWidth = sidebarConversationProjection(
    layout,
    parseCatalogSessionKey(sessionKey) ? undefined : "desktop",
  );
  return conversationWidth
    ? { paneWidth: (width) => width, paneKey: "restored", conversationWidth, key: layout }
    : null;
}
