import { isApplePlatform } from "../../lib/keyboard-shortcut-contract.ts";
import { publishTranscriptScroll } from "./components/chat-transcript-scroll-events.ts";

const SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "]);

export function forwardChatWheelToTranscript(
  event: WheelEvent,
  transcript: HTMLElement | null,
): void {
  if (
    !transcript ||
    event.defaultPrevented ||
    event.ctrlKey ||
    event.metaKey ||
    event.altKey ||
    event.shiftKey ||
    !event.deltaY ||
    Math.abs(event.deltaX) > Math.abs(event.deltaY)
  ) {
    return;
  }
  const path = event.composedPath();
  if (path.includes(transcript)) {
    return;
  }
  for (const target of path) {
    if (target === event.currentTarget) {
      break;
    }
    if (!(target instanceof HTMLElement)) {
      continue;
    }
    const style = getComputedStyle(target);
    const contextCanScroll =
      event.deltaY < 0
        ? target.scrollTop > 0
        : target.scrollTop + target.clientHeight < target.scrollHeight - 1;
    if (
      /^(auto|scroll)$/.test(style.overflowY) &&
      ((target.scrollHeight > target.clientHeight &&
        (!target.closest(".chat-footer__context") || contextCanScroll)) ||
        style.overscrollBehaviorY === "contain" ||
        style.overscrollBehaviorY === "none")
    ) {
      return;
    }
  }

  // Deliver intent to the existing history and reader-takeover owners before
  // moving: setting scrollTop alone leaves queued follow/reveal work active.
  const forwarded = new WheelEvent("wheel", {
    deltaX: event.deltaX,
    deltaY: event.deltaY,
    deltaMode: event.deltaMode,
    cancelable: true,
  });
  if (!transcript.dispatchEvent(forwarded)) {
    return;
  }
  event.preventDefault();
  const style = getComputedStyle(transcript);
  const unit =
    event.deltaMode === WheelEvent.DOM_DELTA_PAGE
      ? transcript.clientHeight
      : event.deltaMode === WheelEvent.DOM_DELTA_LINE
        ? Number.parseFloat(style.lineHeight) || Number.parseFloat(style.fontSize) * 1.2
        : 1;
  publishTranscriptScroll(transcript, { type: "forwarded-wheel", delta: event.deltaY * unit });
}

export function isTranscriptScrollWheel(event: WheelEvent, transcript: HTMLElement): boolean {
  if (
    event.defaultPrevented ||
    event.ctrlKey ||
    event.metaKey ||
    event.altKey ||
    event.shiftKey ||
    !event.deltaY ||
    Math.abs(event.deltaX) > Math.abs(event.deltaY)
  ) {
    return false;
  }
  return scrollReachesTranscript(event, transcript, event.deltaY);
}

/** Native scroll intent belongs to the transcript only after nested scrollports yield. */
function scrollReachesTranscript(event: Event, transcript: HTMLElement, deltaY: number): boolean {
  for (const target of event.composedPath()) {
    if (target === transcript) {
      break;
    }
    if (!(target instanceof HTMLElement)) {
      continue;
    }
    const style = getComputedStyle(target);
    if (
      /^(auto|scroll)$/.test(style.overflowY) &&
      ((deltaY < 0
        ? target.scrollTop > 0
        : target.scrollTop < target.scrollHeight - target.clientHeight) ||
        style.overscrollBehaviorY === "contain" ||
        style.overscrollBehaviorY === "none")
    ) {
      return false;
    }
  }
  return true;
}

function isUpwardScrollKey(event: KeyboardEvent): boolean {
  return (
    event.key === "ArrowUp" ||
    event.key === "PageUp" ||
    event.key === "Home" ||
    (event.key === " " && event.shiftKey)
  );
}

export function isTranscriptScrollKey(event: KeyboardEvent, transcript: HTMLElement): boolean {
  if (event.defaultPrevented || !SCROLL_KEYS.has(event.key)) {
    return false;
  }
  const editingKey = event.key === " " || event.key === "ArrowUp" || event.key === "ArrowDown";
  const pagingKey = !editingKey && !event.shiftKey && !event.altKey && !event.metaKey;
  const applePlatform = isApplePlatform();
  // macOS forwards plain paging to scrolling; native caret/selection bindings
  // must not interrupt restoration. Single-line PageUp/Down also bubble elsewhere.
  const nativePaging = pagingKey && !event.ctrlKey && applePlatform;
  const upward = isUpwardScrollKey(event);
  let editabilityResolved = false;
  // Inspect the composed path so native controls inside shadow roots keep
  // their navigation keys without cancelling transcript restoration or follow.
  for (const target of event.composedPath()) {
    // Solid's delegated handlers can leave currentTarget naming a nested node.
    // The transcript owner supplies the native scroll boundary explicitly.
    if (target === transcript) {
      break;
    }
    if (!(target instanceof HTMLElement)) {
      continue;
    }
    // Native media handles playback, volume, and seeking without preventDefault;
    // only PageUp/Down on the host yield to transcript scrolling.
    if (target instanceof HTMLMediaElement && target.controls && !event.key.startsWith("Page")) {
      return false;
    }
    if (target instanceof HTMLInputElement) {
      if (target.type === "range") {
        if (event.key !== " ") {
          return false;
        }
      } else if (
        ["button", "checkbox", "color", "file", "image", "reset", "submit"].includes(target.type)
      ) {
        if (event.key === " ") {
          return false;
        }
      } else if (!nativePaging && !(pagingKey && !event.ctrlKey && event.key.startsWith("Page"))) {
        return false;
      }
    }
    if (
      target instanceof HTMLSelectElement &&
      (target.multiple ||
        target.size > 1 ||
        (!nativePaging &&
          !(pagingKey && event.ctrlKey && !applePlatform && !event.key.startsWith("Page"))))
    ) {
      return false;
    }
    if (target instanceof HTMLTextAreaElement && !nativePaging) {
      return false;
    }
    if (!editabilityResolved && target.hasAttribute("contenteditable")) {
      editabilityResolved = true;
      if (!target.matches('[contenteditable="false" i]') && !nativePaging) {
        return false;
      }
    }
    if (event.key === " " && target.matches("button, summary")) {
      return false;
    }
    // Native paging chains at a nested edge only when overscroll permits it.
    // Contained keys must not cancel transcript restoration or following.
    const style = getComputedStyle(target);
    if (
      /^(auto|scroll)$/.test(style.overflowY) &&
      ((upward
        ? target.scrollTop > 0
        : target.scrollTop < target.scrollHeight - target.clientHeight) ||
        style.overscrollBehaviorY === "contain" ||
        style.overscrollBehaviorY === "none")
    ) {
      return false;
    }
  }
  return true;
}

const HISTORY_TOUCH_INTENT_PX = 8;

export class TranscriptHistoryInput {
  private touchOrigin: { x: number; y: number } | null = null;

  reset(): void {
    this.touchOrigin = null;
  }

  isUpward(event: Event, transcript: HTMLElement): boolean {
    let upward =
      (event instanceof WheelEvent &&
        event.deltaY < 0 &&
        isTranscriptScrollWheel(event, transcript)) ||
      (event instanceof KeyboardEvent &&
        isUpwardScrollKey(event) &&
        isTranscriptScrollKey(event, transcript));
    if (typeof TouchEvent !== "undefined" && event instanceof TouchEvent) {
      const touch = event.touches[0];
      if (event.type === "touchstart") {
        this.touchOrigin = touch ? { x: touch.clientX, y: touch.clientY } : null;
        return false;
      }
      if (event.type === "touchend" || event.type === "touchcancel") {
        this.reset();
        return false;
      }
      const origin = this.touchOrigin;
      if (touch && origin) {
        const dy = touch.clientY - origin.y;
        if (Math.abs(touch.clientX - origin.x) > Math.abs(dy)) {
          return false;
        }
        upward = dy >= HISTORY_TOUCH_INTENT_PX;
        if (upward || dy < 0) {
          origin.x = touch.clientX;
          origin.y = touch.clientY;
        }
        return upward && scrollReachesTranscript(event, transcript, -dy);
      }
    }
    return upward;
  }
}
