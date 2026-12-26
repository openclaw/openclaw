import { pruneMapToMaxSize } from "../../../../src/infra/map-size.ts";
import { resolveScrollBehavior } from "../../lib/scroll-behavior.ts";
import { normalizeDefaultMainSessionAliasForUi } from "../../lib/sessions/session-key.ts";
import {
  CHAT_TRANSCRIPT_END_THRESHOLD_PX,
  type ChatSessionScrollPosition,
} from "./components/chat-transcript-scroll-events.ts";
import type { RenderLifecycle } from "./render-lifecycle.ts";
import { getSessionCacheValue, setSessionCacheValue } from "./session-cache.ts";

const MAX_CACHED_TRANSCRIPT_SCROLL_PANES = 8;

const transcriptScrollTopByPane = new Map<string, Map<string, ChatSessionScrollPosition>>();
const lastChatDistanceFromBottom = new WeakMap<ChatScrollHost, number>();

function getPaneScrollTops(paneId: string): Map<string, ChatSessionScrollPosition> {
  const existing = getSessionCacheValue(transcriptScrollTopByPane, paneId);
  if (existing) {
    return existing;
  }
  const created = new Map<string, ChatSessionScrollPosition>();
  transcriptScrollTopByPane.set(paneId, created);
  pruneMapToMaxSize(transcriptScrollTopByPane, MAX_CACHED_TRANSCRIPT_SCROLL_PANES);
  return created;
}

export function getChatSessionScrollPosition(
  paneId: string,
  sessionKey: string,
): ChatSessionScrollPosition | undefined {
  return getSessionCacheValue(
    getPaneScrollTops(paneId),
    normalizeDefaultMainSessionAliasForUi(sessionKey) || sessionKey,
  );
}

export function saveChatSessionScrollPosition(
  paneId: string,
  sessionKey: string,
  position: ChatSessionScrollPosition,
): void {
  setSessionCacheValue(
    getPaneScrollTops(paneId),
    normalizeDefaultMainSessionAliasForUi(sessionKey) || sessionKey,
    {
      scrollTop: Math.max(0, position.scrollTop),
      anchorToEnd: position.anchorToEnd,
    },
  );
}

export type ChatScrollHost = {
  renderLifecycle: Pick<RenderLifecycle, "afterCommit">;
  chatLastScrollTop: number;
  chatLastScrollHeight?: number;
  chatHasAutoScrolled: boolean;
  chatFollowLocked: boolean;
  chatReadingHistory: boolean;
  chatNewMessagesBelow: boolean;
  chatIsProgrammaticScroll?: () => boolean;
  chatIsMaintenanceScroll?: () => boolean;
  chatIsTranscriptFiltered?: () => boolean;
  chatScrollElement?: () => HTMLElement | null;
  chatScrollToEnd?: (options: ChatScrollToEndOptions) => boolean;
  chatCancelScroll?: () => void;
};

export type ChatScrollToEndOptions = {
  behavior?: ScrollBehavior;
  source?: "auto" | "manual";
};

type ChatScrollOptions = {
  contentChanged?: boolean;
  source?: "auto" | "manual" | "resize";
};

type PendingChatScroll = { manual: boolean; cancel: () => void };
const pendingChatScrolls = new WeakMap<ChatScrollHost, PendingChatScroll>();

export function canAutoFollowChat(host: ChatScrollHost): boolean {
  return !host.chatFollowLocked && !pendingChatScrolls.get(host)?.manual;
}

export function hasChatOverflowBelowViewport(host: ChatScrollHost): boolean {
  const distance = lastChatDistanceFromBottom.get(host);
  return distance !== undefined && distance > CHAT_TRANSCRIPT_END_THRESHOLD_PX;
}

export function cancelChatScroll(host: ChatScrollHost): void {
  pendingChatScrolls.get(host)?.cancel();
}

function queueChatScroll(
  host: ChatScrollHost,
  force: boolean,
  smooth: boolean,
  options: ChatScrollOptions,
  committed: boolean,
): void {
  if (options.source !== "manual" && pendingChatScrolls.get(host)?.manual) {
    return;
  }
  cancelChatScroll(host);
  let frame: number | null = null;
  let cancelCommit: (() => void) | undefined;
  const request: PendingChatScroll = {
    manual: options.source === "manual",
    cancel: () => {
      if (pendingChatScrolls.get(host) !== request) {
        return;
      }
      pendingChatScrolls.delete(host);
      cancelCommit?.();
      if (frame !== null) {
        cancelAnimationFrame(frame);
      }
    },
  };
  pendingChatScrolls.set(host, request);
  const enqueue = (complete?: () => void) => {
    const apply = () => {
      if (pendingChatScrolls.get(host) !== request) {
        return;
      }
      pendingChatScrolls.delete(host);
      complete?.();
      const target = host.chatScrollElement?.();
      if (!target) {
        return;
      }
      const scrollHeight = target.scrollHeight;
      const distanceFromBottom = scrollHeight - target.scrollTop - target.clientHeight;
      const previousDistance = lastChatDistanceFromBottom.get(host);
      const overflowGrew =
        scrollHeight > (host.chatLastScrollHeight ?? 0) ||
        (previousDistance !== undefined && distanceFromBottom > previousDistance);
      host.chatLastScrollHeight = scrollHeight;
      lastChatDistanceFromBottom.set(host, distanceFromBottom);
      const contentChanged = options.contentChanged ?? options.source !== "resize";
      const manualScroll = options.source === "manual";

      const effectiveForce = force && !host.chatHasAutoScrolled;
      const shouldStick = manualScroll || effectiveForce || !host.chatFollowLocked;

      if (!shouldStick) {
        if (distanceFromBottom <= CHAT_TRANSCRIPT_END_THRESHOLD_PX) {
          host.chatNewMessagesBelow = false;
        } else if (contentChanged || (options.source === "resize" && overflowGrew)) {
          host.chatNewMessagesBelow = true;
        }
        return;
      }
      const behavior = resolveScrollBehavior(smooth ? "smooth" : "auto");
      if (
        !host.chatScrollToEnd?.({
          behavior,
          source: manualScroll ? "manual" : "auto",
        })
      ) {
        return;
      }
      if (effectiveForce) {
        host.chatHasAutoScrolled = true;
      }
      host.chatFollowLocked = false;
      host.chatNewMessagesBelow = false;
      if (manualScroll && distanceFromBottom <= CHAT_TRANSCRIPT_END_THRESHOLD_PX) {
        updateChatScrollPosition(host, target, true);
      }
    };
    frame = requestAnimationFrame(() => {
      if (request.manual && smooth && resolveScrollBehavior() === "smooth") {
        frame = requestAnimationFrame(apply);
      } else {
        apply();
      }
    });
    return request.cancel;
  };
  if (committed) {
    enqueue();
  } else {
    cancelCommit = host.renderLifecycle.afterCommit(enqueue, request.cancel);
  }
}

export function scheduleCommittedChatScroll(
  host: ChatScrollHost,
  force = false,
  smooth = false,
  options: ChatScrollOptions = {},
): void {
  queueChatScroll(host, force, smooth, options, true);
}

export function scheduleChatScroll(
  host: ChatScrollHost,
  force = false,
  smooth = false,
  options: ChatScrollOptions = {},
): void {
  queueChatScroll(host, force, smooth, options, false);
}

export function handleChatScroll(host: ChatScrollHost, event: Event): void {
  const container = event.currentTarget as HTMLElement | null;
  if (!container) {
    return;
  }
  updateChatScrollPosition(host, container);
}

export function handleChatScrollTakeover(host: ChatScrollHost, towardEnd?: boolean | "lock"): void {
  cancelChatScroll(host);
  const container = host.chatScrollElement?.();
  if (container) {
    updateChatScrollPosition(host, container, towardEnd ?? "reader");
  }
}

export function lockChatScroll(host: ChatScrollHost): void {
  cancelChatScroll(host);
  host.chatHasAutoScrolled = true;
  host.chatFollowLocked = true;
  host.chatCancelScroll?.();
}

function updateChatScrollPosition(
  host: ChatScrollHost,
  container: HTMLElement,
  takeover?: boolean | "reader" | "lock",
): void {
  const scrollTop = Math.max(0, container.scrollTop);
  const delta = scrollTop - host.chatLastScrollTop;
  host.chatLastScrollTop = scrollTop;
  host.chatLastScrollHeight = container.scrollHeight;
  const isUserScrollUp = takeover !== undefined || (delta < 0 && !host.chatIsMaintenanceScroll?.());
  const distanceFromBottom = container.scrollHeight - container.scrollTop - container.clientHeight;
  lastChatDistanceFromBottom.set(host, distanceFromBottom);
  if ((host.chatIsProgrammaticScroll?.() || host.chatIsMaintenanceScroll?.()) && !isUserScrollUp) {
    if (distanceFromBottom <= CHAT_TRANSCRIPT_END_THRESHOLD_PX) {
      host.chatNewMessagesBelow = false;
    }
    return;
  }
  if (
    takeover === "lock" ||
    (takeover === false && scrollTop > 0) ||
    (isUserScrollUp && distanceFromBottom > CHAT_TRANSCRIPT_END_THRESHOLD_PX)
  ) {
    host.chatHasAutoScrolled = true;
    host.chatFollowLocked = true;
    host.chatReadingHistory = true;
  } else if (
    distanceFromBottom <= CHAT_TRANSCRIPT_END_THRESHOLD_PX &&
    (delta > 0 || takeover === true) &&
    !host.chatIsTranscriptFiltered?.()
  ) {
    host.chatFollowLocked = false;
    host.chatReadingHistory = false;
  }
  host.chatNewMessagesBelow =
    container.scrollHeight - container.clientHeight > CHAT_TRANSCRIPT_END_THRESHOLD_PX &&
    distanceFromBottom > CHAT_TRANSCRIPT_END_THRESHOLD_PX;
}

export function resetChatScroll(host: ChatScrollHost): void {
  cancelChatScroll(host);
  lastChatDistanceFromBottom.delete(host);
  host.chatHasAutoScrolled = false;
  host.chatFollowLocked = false;
  host.chatReadingHistory = false;
  host.chatLastScrollTop = 0;
  host.chatLastScrollHeight = 0;
  host.chatNewMessagesBelow = false;
}
