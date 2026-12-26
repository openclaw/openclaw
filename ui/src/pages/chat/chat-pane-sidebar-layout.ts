import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  CHAT_MESSAGE_MAX_CHARS,
  CHAT_PENDING_INPUT_MESSAGE_PREFIX,
} from "../../../../packages/gateway-protocol/src/schema/chat-history-constants.js";
import { gatewayPresentationScope } from "../../app/gateway-presentation-scope.ts";
import type { ApplicationGateway } from "../../app/gateway.ts";
import { parseCatalogSessionKey } from "../../lib/sessions/catalog-key.ts";
import { uiConversationMatches } from "../../lib/sessions/session-key.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import { isOversizedHistoryRow } from "./chat-history-request.ts";
import { chatHistoryRequests } from "./chat-history-state.ts";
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

type FullMessageScope = ReturnType<typeof readSidebarFullMessageScope>;

function readSidebarFullMessageScope(state: ChatPageHost, gateway: ApplicationGateway) {
  const auth = gateway.snapshot.hello?.auth;
  const session = selectedChatSessionRow(state);
  return {
    owner: gatewayPresentationScope(gateway),
    sessionKey: state.sessionKey,
    agentId: resolveChatAgentId(state),
    sessionId: session?.sessionId,
    displayedSessionId: state.currentSessionId ?? undefined,
    lifecycleRevision: session?.lifecycleRevision,
    authorizationKey: JSON.stringify([
      state.mediaPolicyEpoch ?? 0,
      auth?.role,
      (auth?.scopes ?? []).toSorted(),
    ]),
  };
}

type FullMessageCache = FullMessageScope & {
  load?: SidebarFullMessageLoader;
  messages: Map<string, Awaited<ReturnType<SidebarFullMessageLoader>>>;
};
const fullMessageCaches = new WeakMap<object, FullMessageCache>();

function matchesFullMessageScope<Scope extends FullMessageScope>(cache: Scope, scope: Scope) {
  for (const field in scope) {
    if (cache[field] !== scope[field]) {
      return false;
    }
  }
  return true;
}

function currentFullMessageCache(
  state: ChatPageHost,
  gateway: ApplicationGateway,
): FullMessageCache {
  const scope = readSidebarFullMessageScope(state, gateway);
  const cache = fullMessageCaches.get(state);
  if (cache && matchesFullMessageScope(cache, scope)) {
    return cache;
  }
  const next: FullMessageCache = { ...scope, messages: new Map() };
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
  if (cache.load) {
    return cache.load;
  }
  const read = async (
    {
      sessionKey,
      agentId,
      messageId,
      sessionId: requestedSessionId,
      maxChars: requestedMaxChars,
    }: Parameters<SidebarFullMessageLoader>[0],
    assistantRecovery = false,
  ) => {
    const client = state.client;
    if (!client || !state.connected) {
      return null;
    }
    const scope = currentFullMessageCache(state, gateway);
    const maxChars = requestedMaxChars ?? DETAIL_FULL_MESSAGE_MAX_CHARS;
    const owned =
      !messageId.startsWith(CHAT_PENDING_INPUT_MESSAGE_PREFIX) &&
      uiConversationMatches(state, scope.sessionKey, sessionKey, agentId, scope.agentId);
    const sameTranscript = scope.sessionId === scope.displayedSessionId;
    const sessionId =
      requestedSessionId ?? (owned && !sameTranscript ? scope.displayedSessionId : undefined);
    const key =
      owned &&
      sameTranscript &&
      scope.sessionId !== undefined &&
      (sessionId === undefined || sessionId === scope.sessionId) &&
      scope.lifecycleRevision !== undefined
        ? JSON.stringify([messageId, maxChars])
        : null;
    const cached = key && scope.messages.get(key);
    if (cached) {
      return cached;
    }
    const ownsConnection = captureChatConnectionOwner(state);
    const current = () => ownsConnection() && currentFullMessageCache(state, gateway) === scope;
    const recovery =
      assistantRecovery &&
      owned &&
      requestedMaxChars === CHAT_MESSAGE_MAX_CHARS &&
      !requestedSessionId &&
      chatHistoryRequests(state).oversizedRows;
    if (recovery) {
      const rows = await recovery;
      if (!current()) {
        return null;
      }
      const pending = rows?.read(messageId);
      if (pending) {
        const message = await pending;
        if (!message || !current()) {
          return null;
        }
        if (!isOversizedHistoryRow(message)) {
          return { ok: true, message };
        }
      }
    }
    const result = await client.request<Awaited<ReturnType<SidebarFullMessageLoader>>>(
      "chat.message.get",
      {
        sessionKey,
        ...(agentId ? { agentId } : {}),
        ...(sessionId ? { sessionId } : {}),
        messageId,
        maxChars,
      },
    );
    if (!current()) {
      return null;
    }
    const message = asOptionalRecord(result?.message);
    if (
      key &&
      result?.ok &&
      message &&
      !asOptionalRecord(message["__openclaw"])?.importedFrom &&
      asOptionalRecord(message["__openclaw"])?.truncated !== true &&
      !(message.role === "assistant" && message.stopReason === "error")
    ) {
      if (scope.messages.size >= 16) {
        scope.messages.delete(scope.messages.keys().next().value!);
      }
      scope.messages.set(key, result);
    }
    return result;
  };
  return (cache.load = Object.assign(
    (request: Parameters<SidebarFullMessageLoader>[0]) => read(request),
    { forRecovery: (request: Parameters<SidebarFullMessageLoader>[0]) => read(request, true) },
  ));
}
