import type { OpenClawConfig } from "../config/config.js";
import { withScreenReaderTheme } from "./theme/theme.js";
import {
  formatTuiActivityStatusLabel,
  isTuiBusyActivityStatus,
  type TuiCompletionCue,
  type TuiRunOutcome,
} from "./tui-activity-status.js";

export function formatElapsed(startMs: number) {
  const totalSeconds = Math.max(0, Math.floor((Date.now() - startMs) / 1000));
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  return `${Math.floor(totalSeconds / 60)}m ${totalSeconds % 60}s`;
}

export function createA11yStatusReporter(deps: {
  addLine: (text: string) => void;
  bell: () => void;
}) {
  let previous = "idle";
  let startedAt: number | undefined;
  return {
    update(next: string, runOutcome?: TuiRunOutcome, cue?: TuiCompletionCue) {
      if (cue === "post-final") {
        previous = next;
        return;
      }
      if (next === "idle") {
        previous = next;
        if (runOutcome === undefined) {
          return;
        }
        if (
          runOutcome === "completed" &&
          (startedAt !== undefined || cue === "first-event-final")
        ) {
          deps.addLine(startedAt === undefined ? "Done" : `Done in ${formatElapsed(startedAt)}`);
          deps.bell();
        }
        startedAt = undefined;
        return;
      }
      if (next === previous) {
        return;
      }
      if (previous === "idle") {
        startedAt = undefined;
      }
      previous = next;
      if (next === "starting up") {
        startedAt = undefined;
        return;
      }
      if (isTuiBusyActivityStatus(next)) {
        deps.addLine(
          startedAt === undefined ? "Working" : `Status: ${formatTuiActivityStatusLabel(next)}`,
        );
        startedAt ??= Date.now();
        return;
      }
      deps.addLine(`Status: ${next}`);
      if (next === "error" || next === "abort failed") {
        deps.bell();
      }
      startedAt = undefined;
    },
  };
}

export function withTuiA11y<T>(
  params: { flag?: boolean; config?: OpenClawConfig },
  run: (screenReader: boolean) => T,
): T {
  if (params.flag !== true && params.config?.ui?.tui?.screenReader !== true) {
    return run(false);
  }
  process.stdout.write("Screen reader mode on\n");
  return withScreenReaderTheme(() => run(true));
}
