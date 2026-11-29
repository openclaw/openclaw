import { resolveScrollBehavior } from "../../lib/scroll-behavior.ts";
import { APPEARANCE_SETTINGS_TARGET_IDS } from "./route-data.ts";

/** Section links show the heading; the progress action lands on its operable switch. */
export function revealConfigRouteTarget(target: HTMLElement) {
  const progressSwitch = target.id === APPEARANCE_SETTINGS_TARGET_IDS.taskProgress;
  if (progressSwitch) {
    target.focus({ preventScroll: true });
  }
  target.scrollIntoView?.({
    behavior: resolveScrollBehavior(),
    block: progressSwitch ? "center" : "start",
  });
}
