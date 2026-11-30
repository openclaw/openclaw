import { pruneMapToMaxSize } from "../../../../src/infra/map-size.ts";
import { resolveScrollBehavior } from "../../lib/scroll-behavior.ts";
import { areUiSessionKeysEquivalent } from "../../lib/sessions/session-key.ts";
import type { RenderLifecycle } from "./render-lifecycle.ts";
import { getSessionCacheValue, setSessionCacheValue } from "./session-cache.ts";

const NEAR_BOTTOM_THRESHOLD = 450;
/** Shared semantic boundary for treating the transcript as settled at its end. */
export const CHAT_TRANSCRIPT_END_THRESHOLD_PX = 8;
// Route navigation may replace a pane element while retaining its logical id.
// Bound both dimensions so those short-lived owners cannot leak scroll state.
const MAX_CACHED_TRANSCRIPT_SCROLL_PANES = 8;
export type ChatSessionScrollPosition = {
  scrollTop: number;
  anchorToEnd: boolean;
};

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
  const scrollTops = getPaneScrollTops(paneId);
  const exact = getSessionCacheValue(scrollTops, sessionKey);
  if (exact !== undefined) {
    return exact;
  }
  for (const [cachedKey, position] of scrollTops) {
    if (!areUiSessionKeysEquivalent(cachedKey, sessionKey)) {
      continue;
    }
    scrollTops.delete(cachedKey);
    setSessionCacheValue(scrollTops, sessionKey, position);
    return position;
  }
  return undefined;
}

export function saveChatSessionScrollPosition(
  paneId: string,
  sessionKey: string,
  position: ChatSessionScrollPosition,
): void {
  const scrollTops = getPaneScrollTops(paneId);
  for (const cachedKey of scrollTops.keys()) {
    if (areUiSessionKeysEquivalent(cachedKey, sessionKey)) {
      scrollTops.delete(cachedKey);
    }
  }
  setSessionCacheValue(scrollTops, sessionKey, {
    scrollTop: Math.max(0, position.scrollTop),
    anchorToEnd: position.anchorToEnd,
  });
}

export function captureChatSessionScrollPosition(target: {
  scrollHeight: number;
  scrollTop: number;
  clientHeight: number;
}): ChatSessionScrollPosition {
  const maxScrollTop = Math.max(0, target.scrollHeight - target.clientHeight);
  const scrollTop = Math.min(Math.max(0, target.scrollTop), maxScrollTop);
  return {
    scrollTop,
    anchorToEnd: maxScrollTop - scrollTop <= CHAT_TRANSCRIPT_END_THRESHOLD_PX,
  };
}

export type ChatScrollHost = {
  renderLifecycle: Pick<RenderLifecycle, "afterCommit">;
  chatLastScrollTop: number;
  chatLastScrollHeight?: number;
  chatHasAutoScrolled: boolean;
  chatUserNearBottom: boolean;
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

export function hasPendingManualChatScroll(host: ChatScrollHost): boolean {
  return pendingChatScrolls.get(host)?.manual ?? false;
}

/** A queued reader command owns the next viewport movement, including geometric follow. */
export function canAutoFollowChat(host: ChatScrollHost): boolean {
  return !host.chatFollowLocked && !hasPendingManualChatScroll(host);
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
  // A send/latest command keeps its place through incidental render and resize
  // requests. Reader takeover and lifecycle cancellation retire the whole request.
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
      const contentGrew = scrollHeight > (host.chatLastScrollHeight ?? 0) + 1;
      host.chatLastScrollHeight = scrollHeight;
      const contentChanged = options.contentChanged ?? options.source !== "resize";
      const manualScroll = options.source === "manual";

      // force=true only overrides when we haven't auto-scrolled yet (initial load).
      // After initial load, respect the user's scroll position.
      const effectiveForce = force && !host.chatHasAutoScrolled;
      const shouldStick =
        manualScroll ||
        effectiveForce ||
        (!host.chatFollowLocked &&
          (options.source === "resize" ||
            host.chatUserNearBottom ||
            distanceFromBottom < NEAR_BOTTOM_THRESHOLD));

      if (!shouldStick) {
        if (contentChanged || (options.source === "resize" && contentGrew)) {
          host.chatNewMessagesBelow = true;
        }
        return;
      }
      const behavior = resolveScrollBehavior(smooth ? "smooth" : "auto");
      // Restoration owns the viewport until it settles or an explicit command
      // replaces it. Automatic follow must not change policy when it is declined.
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
      host.chatUserNearBottom = true;
      host.chatNewMessagesBelow = false;
      // A return issued at an already-clamped end produces no native scroll event.
      // Settle it here; an actual smooth journey waits for its final position event.
      if (manualScroll && distanceFromBottom <= CHAT_TRANSCRIPT_END_THRESHOLD_PX) {
        updateChatScrollPosition(host, target, true);
      }
    };
    frame = requestAnimationFrame(() => {
      // The composer viewport and appended rows commit their measured sizes in
      // ResizeObserver after rAF. Starting a smooth send against their estimates
      // makes the virtualizer snap to a revised target on its next frame.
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

/** Schedule layout work when the caller already runs after the DOM commit. */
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

export function handleChatScrollTakeover(host: ChatScrollHost, towardEnd?: boolean): void {
  cancelChatScroll(host);
  const container = host.chatScrollElement?.();
  if (container) {
    // Intent can stop a smooth scroll without moving a pixel. Retire queued
    // follow work and publish reader policy even without a native scroll event.
    updateChatScrollPosition(host, container, towardEnd ?? "reader");
  }
}

/** Reader-controlled UI can take over even when the transcript is at its end. */
export function lockChatScroll(host: ChatScrollHost): void {
  cancelChatScroll(host);
  host.chatHasAutoScrolled = true;
  host.chatFollowLocked = true;
  host.chatUserNearBottom = false;
  // Cancelling queued page work does not retire an already issued native target.
  host.chatCancelScroll?.();
}

function updateChatScrollPosition(
  host: ChatScrollHost,
  container: HTMLElement,
  takeover?: boolean | "reader",
): void {
  const scrollTop = Math.max(0, container.scrollTop);
  const delta = scrollTop - host.chatLastScrollTop;
  host.chatLastScrollTop = scrollTop;
  host.chatLastScrollHeight = container.scrollHeight;
  // Ignore downward scroll events that we triggered, including intermediate
  // smooth-scroll frames. A real user scroll-up must still pass through so
  // streaming stops pinning them back to the bottom.
  const isUserScrollUp = takeover !== undefined || (delta < 0 && !host.chatIsMaintenanceScroll?.());
  const distanceFromBottom = container.scrollHeight - container.scrollTop - container.clientHeight;
  if ((host.chatIsProgrammaticScroll?.() || host.chatIsMaintenanceScroll?.()) && !isUserScrollUp) {
    // A measured arrival clears the affordance even when maintenance must not
    // change the reader's follow policy.
    if (distanceFromBottom <= CHAT_TRANSCRIPT_END_THRESHOLD_PX) {
      host.chatNewMessagesBelow = false;
    }
    return;
  }
  if (
    (takeover === false && scrollTop > 0) ||
    (isUserScrollUp && distanceFromBottom > CHAT_TRANSCRIPT_END_THRESHOLD_PX)
  ) {
    // An upward key owns the viewport before its native movement. Otherwise
    // incoming content can restart following between keydown and that movement.
    // Taking control before initial history settles must retire its queued
    // force-scroll. Otherwise that delayed commit can overwrite the viewport.
    // The native wheel movement may arrive after adjacent composer input; its
    // resize correction must already see that the reader owns this viewport.
    host.chatHasAutoScrolled = true;
    host.chatFollowLocked = true;
    host.chatReadingHistory = true;
  } else if (
    distanceFromBottom <= CHAT_TRANSCRIPT_END_THRESHOLD_PX &&
    (delta > 0 || takeover === true) &&
    !host.chatIsTranscriptFiltered?.()
  ) {
    // The end of search results is not a return to the live transcript.
    // A shrinking dock can clamp scrollTop backwards to the new end. Only
    // reader movement toward the end or fresh input resumes following.
    host.chatFollowLocked = false;
    host.chatReadingHistory = false;
  }
  host.chatUserNearBottom = !host.chatFollowLocked && distanceFromBottom < NEAR_BOTTOM_THRESHOLD;

  host.chatNewMessagesBelow =
    container.scrollHeight - container.clientHeight > CHAT_TRANSCRIPT_END_THRESHOLD_PX &&
    distanceFromBottom > CHAT_TRANSCRIPT_END_THRESHOLD_PX;
}

export function resetChatScroll(host: ChatScrollHost): void {
  cancelChatScroll(host);
  host.chatHasAutoScrolled = false;
  host.chatUserNearBottom = true;
  host.chatFollowLocked = false;
  host.chatReadingHistory = false;
  host.chatLastScrollTop = 0;
  host.chatLastScrollHeight = 0;
  host.chatNewMessagesBelow = false;
}
