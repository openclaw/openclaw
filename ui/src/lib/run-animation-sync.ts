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

const onScreen = new Set<Element>();
let timer: ReturnType<typeof setTimeout> | undefined;

function beat(): void {
  clearTimeout(timer);
  const now = performance.now();
  const marks = [...onScreen].flatMap((element) => {
    const own = element
      .getAnimations({ subtree: true })
      .filter(
        (mark) =>
          mark instanceof CSSAnimation &&
          MARKS.has(mark.animationName) &&
          mark.effect?.getTiming().iterations === Infinity,
      );
    if (own.length === 0) {
      onScreen.delete(element);
    }
    return own;
  });
  const moving = marks.filter(({ playState }) => playState !== "paused");
  for (const mark of moving) {
    mark.playbackRate = 0;
    mark.currentTime = now - (now % BEAT_MS);
  }
  if (marks.length > 0 && !document.hidden) {
    timer = setTimeout(beat, BEAT_MS + 1 - (now % BEAT_MS));
  }
}

export function installRunAnimationSync(): void {
  const observer = new IntersectionObserver((entries) => {
    for (const { target } of entries) {
      onScreen.add(target);
    }
    beat();
    for (const { isIntersecting, target } of entries) {
      onScreen[isIntersecting ? "add" : "delete"](target);
    }
  });
  listen(document, "visibilitychange", beat);
  listen(document, "animationstart", ({ animationName, target }) => {
    if (MARKS.has(animationName) && target instanceof Element) {
      const mark = target.closest("svg") ?? target;
      observer.unobserve(mark);
      observer.observe(mark);
    }
  });
}
