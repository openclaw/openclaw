import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { CHAT_PENDING_INPUT_MESSAGE_PREFIX } from "../../../../packages/gateway-protocol/src/schema/chat-history-constants.js";
import { gatewayPresentationScope } from "../../app/gateway-presentation-scope.ts";
import type { ApplicationGateway } from "../../app/gateway.ts";
import { parseCatalogSessionKey } from "../../lib/sessions/catalog-key.ts";
import { uiConversationMatches } from "../../lib/sessions/session-key.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import type { ChatMobileHost } from "./chat-mobile-host.ts";
import { sidebarPanelDefinitions } from "./chat-pane-embedded-panels.ts";
import type { ResolvedBoardView } from "./chat-pane-shared.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { resolveChatAgentId, selectedChatSessionRow } from "./chat-state-route.ts";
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

const DETAIL_FULL_MESSAGE_MAX_CHARS = 500_000;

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

type FullMessageCache = {
  key: string;
  load?: SidebarFullMessageLoader;
  messages: Map<string, Awaited<ReturnType<SidebarFullMessageLoader>>>;
};
const fullMessageCaches = new WeakMap<ChatPageHost, FullMessageCache>();

function currentFullMessageCache(
  state: ChatPageHost,
  gateway: ApplicationGateway,
): FullMessageCache {
  const auth = gateway.snapshot.hello?.auth;
  const session = selectedChatSessionRow(state);
  const key = JSON.stringify([
    gatewayPresentationScope(gateway).key,
    state.sessionKey,
    resolveChatAgentId(state),
    session?.sessionId,
    state.currentSessionId,
    session?.lifecycleRevision,
    state.mediaPolicyEpoch ?? 0,
    auth?.role,
    (auth?.scopes ?? []).toSorted(),
  ]);
  const cache = fullMessageCaches.get(state);
  if (cache?.key === key) {
    return cache;
  }
  const next: FullMessageCache = { key, messages: new Map() };
  fullMessageCaches.set(state, next);
  return next;
}

export function createSidebarFullMessageLoader(
  state: ChatPageHost,
  gateway: ApplicationGateway,
): SidebarFullMessageLoader | null {
  if (parseCatalogSessionKey(state.sessionKey) || !state.client || !state.connected) {
    return null;
  }
  const cache = currentFullMessageCache(state, gateway);
  cache.load ??= async (request) => {
    const client = state.client;
    if (!client || !state.connected) {
      return null;
    }
    const connected = captureChatConnectionOwner(state);
    const scope = currentFullMessageCache(state, gateway);
    const { messages } = scope;
    const session = selectedChatSessionRow(state);
    const displayedSessionId = state.currentSessionId ?? undefined;
    const maxChars = request.maxChars ?? DETAIL_FULL_MESSAGE_MAX_CHARS;
    const pendingInput = request.messageId.startsWith(CHAT_PENDING_INPUT_MESSAGE_PREFIX);
    const sameConversation = uiConversationMatches(
      state,
      state.sessionKey,
      request.sessionKey,
      request.agentId,
      resolveChatAgentId(state),
    );
    const sessionId =
      request.sessionId ??
      (sameConversation && !pendingInput && displayedSessionId !== session?.sessionId
        ? displayedSessionId
        : undefined);
    const cacheable =
      !pendingInput &&
      sameConversation &&
      session?.sessionId !== undefined &&
      session.sessionId === displayedSessionId &&
      (sessionId === undefined || sessionId === session.sessionId) &&
      session.lifecycleRevision !== undefined;
    const key = JSON.stringify([request.messageId, maxChars]);
    const cached = cacheable ? messages.get(key) : undefined;
    if (cached) {
      return cached;
    }
    const result = await client.request<Awaited<ReturnType<SidebarFullMessageLoader>>>(
      "chat.message.get",
      {
        sessionKey: request.sessionKey,
        ...(request.agentId ? { agentId: request.agentId } : {}),
        ...(sessionId ? { sessionId } : {}),
        messageId: request.messageId,
        maxChars,
      },
    );
    if (!connected() || currentFullMessageCache(state, gateway) !== scope) {
      return null;
    }
    const message = asOptionalRecord(result?.message);
    const metadata = asOptionalRecord(message?.["__openclaw"]);
    if (
      cacheable &&
      result?.ok &&
      message &&
      !metadata?.importedFrom &&
      !(message.role === "user" && metadata?.truncated === true) &&
      !(message.role === "assistant" && message.stopReason === "error")
    ) {
      if (messages.size >= 16) {
        messages.delete(messages.keys().next().value!);
      }
      messages.set(key, result);
    }
    return result;
  };
  return cache.load;
}
