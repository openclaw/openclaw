import type { OpenClawConfig } from "../config/config.js";
import { withScreenReaderTheme } from "./theme/theme.js";
import { formatTuiActivityStatusLabel, isTuiBusyActivityStatus } from "./tui-activity-status.js";

export function formatElapsed(startMs: number) {
  const totalSeconds = Math.max(0, Math.floor((Date.now() - startMs) / 1000));
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  return `${Math.floor(totalSeconds / 60)}m ${totalSeconds % 60}s`;
}

export type TuiA11y = { screenReader: boolean };

export function resolveTuiA11y(params: { flag?: boolean; config?: OpenClawConfig }): TuiA11y {
  return { screenReader: params.flag === true || params.config?.ui?.tui?.screenReader === true };
}

export const TUI_BELL = "\x07";

function describeA11yStatusChange(params: {
  previous: string;
  next: string;
  wasBusy: boolean;
  isBusy: boolean;
  elapsed?: string;
}): { line: string; bell: boolean } | null {
  const { previous, next, wasBusy, isBusy, elapsed } = params;
  if (previous === next) {
    return null;
  }
  if (isBusy) {
    return {
      line: wasBusy ? `Status: ${formatTuiActivityStatusLabel(next)}` : "Working",
      bell: false,
    };
  }
  if (next === "idle") {
    return wasBusy ? { line: `Done${elapsed ? ` in ${elapsed}` : ""}`, bell: true } : null;
  }
  return { line: `Status: ${next}`, bell: next === "error" || next === "abort failed" };
}

const isRunStatus = (status: string) => status !== "starting up" && isTuiBusyActivityStatus(status);

export function createA11yStatusReporter(deps: {
  addLine: (text: string) => void;
  bell: () => void;
}) {
  let previous = "idle";
  let startedAt: number | null = null;
  return {
    update(next: string) {
      const wasBusy = isRunStatus(previous);
      const isBusy = isRunStatus(next);
      const change = describeA11yStatusChange({
        previous,
        next,
        wasBusy,
        isBusy,
        elapsed: startedAt ? formatElapsed(startedAt) : undefined,
      });
      if (isBusy && !wasBusy) {
        startedAt = Date.now();
      } else if (!isBusy) {
        startedAt = null;
      }
      previous = next;
      if (change && next !== "starting up") {
        deps.addLine(change.line);
        if (change.bell) {
          deps.bell();
        }
      }
    },
  };
}

export function withTuiA11y<T>(
  params: Parameters<typeof resolveTuiA11y>[0],
  run: (a11y: TuiA11y) => T,
): T {
  const a11y = resolveTuiA11y(params);
  if (!a11y.screenReader) {
    return run(a11y);
  }
  process.stdout.write("Screen reader mode on\n");
  return withScreenReaderTheme(() => run(a11y));
}

type RenderRequester = { requestRender: (force?: boolean) => void };

export function noForcedRender(tui: RenderRequester): RenderRequester {
  return { requestRender: () => tui.requestRender() };
}
