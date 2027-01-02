export type TranscriptViewportMeasurement = ReturnType<typeof readTranscriptViewport>;

export function readTranscriptViewport(element: HTMLElement) {
  return {
    scrollTop: element.scrollTop,
    clientHeight: element.clientHeight,
    scrollHeight: element.scrollHeight,
  };
}

export function transcriptEndDistance(viewport: TranscriptViewportMeasurement): number {
  return viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop;
}

export const CHAT_TRANSCRIPT_END_THRESHOLD_PX = 8;

export type ChatSessionScrollPosition = {
  scrollTop: number;
  anchorToEnd: boolean;
  rowKey?: string;
  rowTop?: number;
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

export type TranscriptScrollObservation =
  | { type: "navigate" }
  | { type: "resize"; viewport: TranscriptViewportMeasurement }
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

export const ownTranscriptScrolls = new WeakMap<EventTarget, () => boolean>();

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
