import { listen } from "../../../lib/reactive/listener.ts";
import { isTranscriptScrollKey, isTranscriptScrollWheel } from "../chat-scroll-input.ts";
import { publishTranscriptScroll } from "./chat-transcript-scroll-events.ts";

type TranscriptInputOwner = {
  touching: boolean;
  onInput(event: Event): void;
  onReaderScroll(towardEnd?: boolean): void;
  onRequestEnd?(): void;
  onRequestStart(): void;
  onTouchEnd(): void;
  onScroll(event: Event): void;
};

function plainKey(event: KeyboardEvent, key: string): boolean {
  return event.key === key && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey;
}

function directionOf(event: Event): boolean | undefined {
  if (event instanceof WheelEvent) {
    return event.deltaY > 0;
  }
  if (event instanceof KeyboardEvent) {
    return (
      ["ArrowDown", "PageDown", "End"].includes(event.key) || (event.key === " " && !event.shiftKey)
    );
  }
  return undefined;
}

export function observeTranscriptInput(
  element: HTMLElement,
  owner: TranscriptInputOwner,
): () => void {
  const lifetime = new AbortController();
  const contacts = new Map<number, AbortController>();
  let touchY: number | undefined;
  const localTouchY = (event: TouchEvent) =>
    Array.from(event.touches).find((touch) => contacts.has(touch.identifier))?.clientY;
  const publish = (event: Event) =>
    publishTranscriptScroll(element, { type: "input", event, touching: owner.touching });

  const finishTouch = (event: TouchEvent) => {
    for (const { identifier } of event.changedTouches) {
      contacts.get(identifier)?.abort();
      contacts.delete(identifier);
    }
    owner.touching = contacts.size > 0;
    touchY = localTouchY(event);
    publish(event);
    if (!owner.touching) {
      owner.onTouchEnd();
    }
  };
  const startTouch = (event: TouchEvent) => {
    for (const { identifier, target } of event.changedTouches) {
      if (!(target instanceof Node) || !element.contains(target)) {
        continue;
      }
      const contact = new AbortController();
      contacts.set(identifier, contact);
      const release = (ended: Event) => {
        if (
          ended instanceof TouchEvent &&
          Array.from(ended.changedTouches).some((touch) => touch.identifier === identifier)
        ) {
          finishTouch(ended);
        }
      };
      for (const type of ["touchend", "touchcancel"]) {
        listen(target, type, release, { passive: true, signal: contact.signal });
      }
    }
    owner.touching = contacts.size > 0;
    touchY = localTouchY(event);
  };
  const takeOver = (event: Event) => {
    if (
      event.defaultPrevented ||
      (event instanceof WheelEvent && !isTranscriptScrollWheel(event, element)) ||
      (event instanceof KeyboardEvent && !isTranscriptScrollKey(event, element)) ||
      (event instanceof PointerEvent && event.target !== element)
    ) {
      return;
    }
    if (typeof TouchEvent !== "undefined" && event instanceof TouchEvent) {
      startTouch(event);
    }
    owner.onInput(event);
    publish(event);
    if (event instanceof KeyboardEvent && event.target === element) {
      if (plainKey(event, "End") && owner.onRequestEnd) {
        event.preventDefault();
        owner.onRequestEnd();
        return;
      }
      if (plainKey(event, "Home")) {
        event.preventDefault();
        owner.onRequestStart();
        return;
      }
    }
    owner.onReaderScroll(directionOf(event));
  };
  const moveTouch = (event: TouchEvent) => {
    const nextY = localTouchY(event);
    if (touchY !== undefined && nextY !== undefined && nextY < touchY) {
      owner.onReaderScroll(true);
    }
    touchY = nextY;
    publish(event);
  };

  const passive = { passive: true, signal: lifetime.signal };
  for (const type of ["wheel", "touchstart", "pointerdown"]) {
    listen(element, type, takeOver, passive);
  }
  listen(element, "keydown", takeOver, { signal: lifetime.signal });
  listen(element, "touchmove", moveTouch, passive);
  listen(element, "scroll", (event: Event) => owner.onScroll(event), passive);
  return () => {
    lifetime.abort();
    for (const contact of contacts.values()) {
      contact.abort();
    }
    contacts.clear();
    owner.touching = false;
  };
}
