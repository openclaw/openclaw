import { listen } from "./reactive/listener.ts";

const MARKS = new Set([
  "activity-pill-frames",
  "activity-pill-wave",
  "chat-bubble-dot-pulse",
  "chat-details-pulse",
  "chat-typing-pulse",
  "chatWorkingClawSnip",
  "chatWorkingDotPulse",
  "custodian-thinking",
  "run-breathe",
]);
const BEAT_MS = 400;

export function installRunAnimationSync(): () => void {
  const onScreen = new Set<Element>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const move = (elements: Iterable<Element>) => {
    const now = performance.now();
    const moving = [...elements].flatMap((element) => {
      const marks = element
        .getAnimations({ subtree: true })
        .filter(
          (mark) =>
            mark instanceof CSSAnimation &&
            MARKS.has(mark.animationName) &&
            mark.effect?.getTiming().iterations === Infinity,
        );
      if (marks.length === 0) {
        onScreen.delete(element);
        observer.unobserve(element);
      }
      return marks.filter(({ playState }) => playState !== "paused");
    });
    for (const mark of moving) {
      mark.playbackRate = 0;
      mark.currentTime = now - (now % BEAT_MS);
    }
    if (timer === undefined && onScreen.size > 0 && !document.hidden) {
      timer = setTimeout(
        () => {
          timer = undefined;
          move(onScreen);
        },
        BEAT_MS + 1 - (now % BEAT_MS),
      );
    }
  };

  const observer = new IntersectionObserver((entries) => {
    for (const { isIntersecting, target } of entries) {
      onScreen[isIntersecting ? "add" : "delete"](target);
    }
    move(entries.map(({ target }) => target));
  });
  const stopVisibility = listen(document, "visibilitychange", () => move(onScreen));
  const stopStarts = listen(document, "animationstart", ({ animationName, target }) => {
    if (MARKS.has(animationName) && target instanceof Element) {
      const mark = target.closest("svg") ?? target;
      observer.unobserve(mark);
      observer.observe(mark);
    }
  });
  return () => {
    stopVisibility();
    stopStarts();
    observer.disconnect();
    clearTimeout(timer);
  };
}
