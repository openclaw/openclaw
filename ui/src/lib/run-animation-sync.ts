import { listen } from "./reactive/listener.ts";

const HIDDEN_RECHECK_MS = 500;
const PAST_CHANGE_MS = 1;

type SteppedLoop = {
  effect: KeyframeEffect;
  target: Element;
  duration: number;
  changes: number[];
};

const loops = new Map<CSSAnimation, SteppedLoop>();
let timer: ReturnType<typeof setTimeout> | undefined;

const look = (frame: ComputedKeyframe) =>
  JSON.stringify({ ...frame, offset: 0, computedOffset: 0, easing: "", composite: "" });

function changeTimes(effect: KeyframeEffect, duration: number): number[] {
  const frames = effect.getKeyframes();
  const changes = new Set<number>([0]);
  for (const [index, frame] of frames.slice(0, -1).entries()) {
    const next = frames[index + 1]!;
    if (look(frame) === look(next)) {
      continue;
    }
    const steps = Number(/^steps\((\d+)(?:, end)?\)$/.exec(frame.easing)?.[1]);
    if (!steps) {
      return [];
    }
    const length = next.computedOffset - frame.computedOffset;
    for (let step = 1; step <= steps; step += 1) {
      changes.add((frame.computedOffset + (length * step) / steps) * duration);
    }
  }
  return [...changes].toSorted((a, b) => a - b).filter((change) => change < duration);
}

function advance(): void {
  const now = performance.now();
  const visible: [CSSAnimation, SteppedLoop, number][] = [];
  for (const [animation, loop] of loops) {
    if (animation.playState === "idle" || !loop.target.isConnected) {
      loops.delete(animation);
    } else if (animation.playState === "running" && loop.target.checkVisibility()) {
      visible.push([animation, loop, loop.effect.getTiming().delay ?? 0]);
    }
  }
  let wait = visible.length < loops.size ? HIDDEN_RECHECK_MS : Infinity;
  for (const [animation, { duration, changes }, delay] of visible) {
    animation.currentTime = now;
    const elapsed = (((now - delay) % duration) + duration) % duration;
    wait = Math.min(wait, (changes.find((change) => change > elapsed) ?? duration) - elapsed);
  }
  clearTimeout(timer);
  const due = loops.size > 0 && !document.hidden;
  timer = due ? setTimeout(advance, Math.ceil(wait) + PAST_CHANGE_MS) : undefined;
}

export function installRunAnimationSync(): void {
  listen(document, "visibilitychange", advance);
  listen(document, "animationstart", ({ target }) => {
    if (!(target instanceof Element)) {
      return;
    }
    const known = loops.size;
    for (const animation of target.getAnimations({ subtree: true })) {
      if (
        !(animation instanceof CSSAnimation) ||
        !(animation.effect instanceof KeyframeEffect) ||
        !animation.effect.target ||
        loops.has(animation)
      ) {
        continue;
      }
      const { iterations, direction, duration } = animation.effect.getTiming();
      if (iterations !== Infinity || typeof duration !== "number") {
        continue;
      }
      const changes = changeTimes(animation.effect, duration);
      if (changes.length === 0) {
        continue;
      }
      const there = direction === "alternate" ? 2 * duration : duration;
      const back = changes.map((change) => there - change).toReversed();
      animation.playbackRate = 0;
      loops.set(animation, {
        effect: animation.effect,
        target: animation.effect.target,
        duration: there,
        changes: direction === "alternate" ? [...changes, ...back] : changes,
      });
    }
    if (loops.size > known) {
      advance();
    }
  });
}
