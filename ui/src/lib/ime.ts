type CompositionEnd = { timeStamp: number; data: string };

const compositionEnds = new WeakMap<EventTarget, CompositionEnd>();
const HANGUL = /\p{Script=Hangul}/u;

export function recordCompositionEnd(event: CompositionEvent): void {
  if (event.target) {
    compositionEnds.set(event.target, {
      timeStamp: event.timeStamp,
      data: event.data ?? "",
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
  const end = recentCompositionEnd(event);
  if (event.key !== "Enter" || event.isComposing || !end) {
    return false;
  }
  if (end.data) {
    return HANGUL.test(end.data);
  }
  // Chromium with IBus ends the composition empty, then inserts the committed text before Enter.
  const target = event.target;
  return (
    target instanceof HTMLTextAreaElement &&
    HANGUL.test(target.value.slice(0, target.selectionStart).slice(-1))
  );
}

export function isComposingChatKeyboardEvent(event: KeyboardEvent): boolean {
  return isComposingKeyboardEvent(event) && !isHangulCommitEnter(event);
}
