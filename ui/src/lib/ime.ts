type CompositionEnd = { timeStamp: number; hangul: boolean };

const compositionEnds = new WeakMap<EventTarget, CompositionEnd>();
const HANGUL = /\p{Script=Hangul}/u;

export function recordCompositionEnd(event: CompositionEvent): void {
  if (event.target) {
    compositionEnds.set(event.target, {
      timeStamp: event.timeStamp,
      hangul: HANGUL.test(event.data ?? ""),
    });
  }
}

export function clearCompositionEnd(event: Event): void {
  if (event.target) {
    compositionEnds.delete(event.target);
  }
}

function recentCompositionEnd(event: KeyboardEvent): CompositionEnd | undefined {
  const end = event.target ? compositionEnds.get(event.target) : undefined;
  return end && Math.abs(event.timeStamp - end.timeStamp) < 100 ? end : undefined;
}

export function isComposingKeyboardEvent(event: KeyboardEvent): boolean {
  if (event.isComposing || event.keyCode === 229) {
    return true;
  }
  if (event.key !== "Enter") {
    clearCompositionEnd(event);
    return false;
  }
  return recentCompositionEnd(event) !== undefined;
}

function isHangulCommitEnter(event: KeyboardEvent): boolean {
  return (
    event.key === "Enter" && !event.isComposing && recentCompositionEnd(event)?.hangul === true
  );
}

export function isComposingChatKeyboardEvent(event: KeyboardEvent): boolean {
  return isComposingKeyboardEvent(event) && !isHangulCommitEnter(event);
}
