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
const measuredDistance = new WeakMap<ChatScrollHost, number>();

const transcriptScrollTopByPane = new Map<string, Map<string, ChatSessionScrollPosition>>();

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
    { ...position, scrollTop: Math.max(0, position.scrollTop) },
  );
}

export type ChatScrollHost = {
  renderLifecycle: Pick<RenderLifecycle, "afterCommit">;
  chatLastEndDistance: number;
  chatLastScrollHeight?: number;
  chatHasAutoScrolled: boolean;
  chatFollowLocked: boolean;
  chatReadingHistory: boolean;
  chatNewMessagesBelow: boolean;
  chatIsProgrammaticScroll?: () => boolean;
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

type PendingChatScroll = { manual: boolean; travels: boolean; cancel: () => void };
const pendingChatScrolls = new WeakMap<ChatScrollHost, PendingChatScroll>();

export function canAutoFollowChat(host: ChatScrollHost): boolean {
  return !host.chatFollowLocked && !pendingChatScrolls.get(host)?.travels;
}

function isAtEnd(host: ChatScrollHost): boolean {
  const target = host.chatScrollElement?.();
  return Boolean(target && target.scrollHeight - target.scrollTop - target.clientHeight <= 1);
}

export function hasChatOverflowBelowViewport(host: ChatScrollHost): boolean {
  return (measuredDistance.get(host) ?? 0) > CHAT_TRANSCRIPT_END_THRESHOLD_PX;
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
    travels: options.source === "manual" && !isAtEnd(host),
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
      const previousDistance = measuredDistance.get(host);
      const contentGrew =
        scrollHeight > (host.chatLastScrollHeight ?? 0) ||
        (previousDistance !== undefined && distanceFromBottom > previousDistance);
      measuredDistance.set(host, distanceFromBottom);
      host.chatLastScrollHeight = scrollHeight;
      const contentChanged = options.contentChanged ?? options.source !== "resize";
      const manualScroll = options.source === "manual";

      const effectiveForce = force && !host.chatHasAutoScrolled;
      const shouldStick = manualScroll || effectiveForce || !host.chatFollowLocked;

      if (!shouldStick) {
        if (distanceFromBottom <= CHAT_TRANSCRIPT_END_THRESHOLD_PX) {
          host.chatNewMessagesBelow = false;
        } else if (contentChanged || (options.source === "resize" && contentGrew)) {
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
  const distanceFromBottom = container.scrollHeight - container.scrollTop - container.clientHeight;
  const delta = host.chatLastEndDistance - distanceFromBottom;
  measuredDistance.set(host, distanceFromBottom);
  host.chatLastEndDistance = distanceFromBottom;
  host.chatLastScrollHeight = container.scrollHeight;
  if (host.chatIsProgrammaticScroll?.() && takeover === undefined) {
    if (distanceFromBottom <= CHAT_TRANSCRIPT_END_THRESHOLD_PX) {
      host.chatNewMessagesBelow = false;
    } else if (
      host.chatFollowLocked &&
      host.chatReadingHistory &&
      !host.chatIsTranscriptFiltered?.()
    ) {
      host.chatNewMessagesBelow = true;
    }
    return;
  }
  if (
    takeover === "lock" ||
    (takeover === false && scrollTop > 0) ||
    ((takeover !== undefined || delta < 0) && distanceFromBottom > CHAT_TRANSCRIPT_END_THRESHOLD_PX)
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
  host.chatHasAutoScrolled = false;
  host.chatFollowLocked = false;
  host.chatReadingHistory = false;
  measuredDistance.delete(host);
  host.chatLastEndDistance = 0;
  host.chatLastScrollHeight = 0;
  host.chatNewMessagesBelow = false;
}
