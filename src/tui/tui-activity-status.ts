import type { Terminal } from "@earendil-works/pi-tui";

const TUI_BUSY_ACTIVITY_STATUSES = new Set([
  "sending",
  "waiting",
  "streaming",
  "running",
  "finishing context",
  "starting up",
]);

export function isTuiBusyActivityStatus(status: string): boolean {
  return TUI_BUSY_ACTIVITY_STATUSES.has(status);
}

export function formatTuiActivityStatusLabel(status: string): string {
  return status === "streaming" ? "working" : status;
}

export type TuiProgramState = "idle" | "working" | "done" | "error";
export type TuiRunOutcome = "completed" | "aborted";
export type TuiCompletionCue = "first-event-final" | "post-final";
export type SetTuiActivityStatus = (
  status: string,
  runOutcome?: TuiRunOutcome,
  cue?: TuiCompletionCue,
) => void;

const PROGRAM_STATUS_APP = "openclaw";

export function createTuiProgramStatusReporter(terminal: Pick<Terminal, "setProgramStatus">) {
  let current: TuiProgramState | null = null;
  return {
    update(params: { activityStatus: string; isConnected: boolean; runOutcome?: TuiRunOutcome }) {
      const { activityStatus, isConnected, runOutcome } = params;
      const previous = current;
      function resolveTuiProgramState(): TuiProgramState | null {
        if (runOutcome === "completed") {
          return "done";
        }
        if (runOutcome === "aborted") {
          return "idle";
        }
        if (activityStatus === "starting up") {
          return null;
        }
        if (isTuiBusyActivityStatus(activityStatus)) {
          return "working";
        }
        if (activityStatus === "error" || activityStatus === "abort failed") {
          return "error";
        }
        if (activityStatus === "aborted") {
          return "idle";
        }
        if (activityStatus === "idle") {
          return previous === "done" || previous === "error" ? null : "idle";
        }
        if (!isConnected && previous === "working") {
          return "idle";
        }
        return null;
      }
      const next = resolveTuiProgramState();
      if (!next || next === current) {
        return;
      }
      current = next;
      try {
        terminal.setProgramStatus({ state: next, app: PROGRAM_STATUS_APP });
      } catch {}
    },
  };
}
