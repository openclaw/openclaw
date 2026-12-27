const compositionEndTimes = new WeakMap<EventTarget, number>();

export function recordCompositionEnd(event: CompositionEvent): void {
  if (event.target) {
    compositionEndTimes.set(event.target, event.timeStamp);
  }
}

export function clearCompositionEnd(event: Event): void {
  if (event.target) {
    compositionEndTimes.delete(event.target);
  }
}

export function isComposingKeyboardEvent(event: KeyboardEvent): boolean {
  if (event.isComposing || event.keyCode === 229) {
    return true;
  }
  if (event.key !== "Enter") {
    clearCompositionEnd(event);
    return false;
  }
  const endedAt = event.target ? compositionEndTimes.get(event.target) : undefined;
  return endedAt !== undefined && Math.abs(event.timeStamp - endedAt) < 100;
}
