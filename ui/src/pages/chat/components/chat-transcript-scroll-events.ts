import type { ChatReadingBookmark } from "../scroll.ts";

export type TranscriptViewportMeasurement = ReturnType<typeof readTranscriptViewport>;

export function readTranscriptViewport(element: HTMLElement) {
  return {
    scrollTop: element.scrollTop,
    clientHeight: element.clientHeight,
    scrollHeight: element.scrollHeight,
  };
}

export const CHAT_TRANSCRIPT_END_THRESHOLD_PX = 8;

export type ChatSessionScrollPosition = {
  scrollTop: number;
  anchorToEnd: boolean;
  bookmark?: ChatReadingBookmark;
};

export function captureChatSessionScrollPosition(
  target: TranscriptViewportMeasurement,
): ChatSessionScrollPosition {
  const maxScrollTop = Math.max(0, target.scrollHeight - target.clientHeight);
  const scrollTop = Math.min(Math.max(0, target.scrollTop), maxScrollTop);
  return {
    scrollTop,
    anchorToEnd: maxScrollTop - scrollTop <= CHAT_TRANSCRIPT_END_THRESHOLD_PX,
  };
}

/** Native event facts must survive callbacks that remap the resident coordinate range. */
export type TranscriptNativeScroll = Readonly<{
  viewport: Readonly<TranscriptViewportMeasurement>;
  delta: number;
  programmatic: boolean;
  maintenance: boolean;
}>;

export type TranscriptScrollObservation =
  | { type: "composer-input" }
  | { type: "composer-layout"; changed: boolean }
  | { type: "before-resize" }
  | {
      type: "resize";
      viewport: TranscriptViewportMeasurement;
      scrollCorrection?: { before: number; after: number };
      resumeFollow?: boolean;
    }
  | { type: "input"; event: Event; touching: boolean }
  | {
      type: "offset";
      delta: number;
      scrolling: boolean;
      touching: boolean;
      programmatic: boolean;
    };

const transcriptObservers = new WeakMap<
  HTMLElement,
  Set<(event: TranscriptScrollObservation) => void>
>();

export function subscribeTranscriptScroll(
  element: HTMLElement,
  callback: (event: TranscriptScrollObservation) => void,
): () => void {
  const observers = transcriptObservers.get(element) ?? new Set();
  observers.add(callback);
  transcriptObservers.set(element, observers);
  return () => {
    observers.delete(callback);
    if (observers.size === 0) {
      transcriptObservers.delete(element);
    }
  };
}

export function publishTranscriptScroll(
  element: HTMLElement,
  event: TranscriptScrollObservation,
): void {
  for (const observer of transcriptObservers.get(element) ?? []) {
    observer(event);
  }
}

export function writeTranscriptScroll(
  element: HTMLElement,
  top: number,
  behavior?: ScrollBehavior,
) {
  if (behavior) {
    element.scrollTo({ top, behavior });
  } else {
    element.scrollTop = top;
  }
}
