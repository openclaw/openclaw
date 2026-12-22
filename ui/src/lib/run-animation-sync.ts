import { listen } from "./reactive/listener.ts";

const RUN_ANIMATION = "run-breathe";

export function installRunAnimationSync(): void {
  listen(document, "animationstart", ({ animationName, target }) => {
    if (animationName !== RUN_ANIMATION || !(target instanceof Element)) {
      return;
    }
    for (const animation of target.getAnimations({ subtree: true })) {
      if (animation instanceof CSSAnimation && animation.animationName === RUN_ANIMATION) {
        animation.startTime = 0;
      }
    }
  });
}
