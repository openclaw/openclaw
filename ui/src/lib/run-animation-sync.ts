import { listen } from "./reactive/listener.ts";

const MARKS = new Set([
  "activity-pill-frames",
  "activity-pill-wave",
  "btn-spinner-spin",
  "chat-bubble-dot-pulse",
  "chat-details-flow",
  "chat-details-pulse",
  "chat-typing-pulse",
  "chatWorkingClawFlex",
  "chatWorkingClawSnip",
  "chatWorkingDotPulse",
  "custodian-thinking",
  "session-run-trace",
  "text-shimmer",
]);

const MOTION_GROUP = ".chat-reading-indicator, .session-glyph__trace, .shimmer-light";

function motionTarget(element: Element) {
  return element.closest(MOTION_GROUP) ?? element;
}

export function installRunAnimationSync(): () => void {
  const root = document.documentElement;
  const syncWindow = () => {
    root.toggleAttribute("data-window-blurred", !document.hasFocus());
    root.toggleAttribute("data-page-hidden", document.hidden);
  };
  const observer = new IntersectionObserver(
    (entries) => {
      for (const { target, intersectionRatio } of entries) {
        target.setAttribute("data-run-motion", intersectionRatio > 0 ? "visible" : "offscreen");
      }
    },
    { threshold: Number.EPSILON },
  );
  const stops = [
    listen(window, "focus", syncWindow),
    listen(window, "blur", syncWindow),
    listen(window, "pageshow", syncWindow),
    listen(document, "visibilitychange", syncWindow),
    listen(document, "animationstart", ({ animationName, target }) => {
      if (MARKS.has(animationName) && target instanceof Element) {
        observer.observe(motionTarget(target));
      }
    }),
    listen(document, "animationcancel", ({ animationName, target }) => {
      if (MARKS.has(animationName) && target instanceof Element) {
        const owner = motionTarget(target);
        const stillWorking = owner
          .getAnimations({ subtree: owner.matches(MOTION_GROUP) })
          .some((mark) => mark instanceof CSSAnimation && MARKS.has(mark.animationName));
        if (stillWorking) {
          return;
        }
        observer.unobserve(owner);
        owner.removeAttribute("data-run-motion");
      }
    }),
  ];
  syncWindow();
  return () => {
    for (const stop of stops) {
      stop();
    }
    observer.disconnect();
    root.removeAttribute("data-window-blurred");
    root.removeAttribute("data-page-hidden");
    for (const { effect } of document.getAnimations()) {
      if (effect instanceof KeyframeEffect && effect.target) {
        motionTarget(effect.target).removeAttribute("data-run-motion");
      }
    }
  };
}
