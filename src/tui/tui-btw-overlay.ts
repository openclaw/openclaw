import type { OverlayHandle, TUI } from "@earendil-works/pi-tui";
import { BtwOverlay } from "./components/btw-overlay.js";
import { createTuiRunIdTracker } from "./tui-session-run-coordinator.js";

type BtwResult = { question: string; text: string; isError?: boolean; runId?: string };

const BTW_ANSWER_TIMEOUT_MS = 60_000;

function needsTerminalSelection(env: NodeJS.ProcessEnv) {
  const term = env.TERM?.toLowerCase() ?? "";
  const program = env.TERM_PROGRAM?.toLowerCase();
  return (
    env.SSH_CONNECTION !== undefined ||
    env.SSH_CLIENT !== undefined ||
    env.SSH_TTY !== undefined ||
    env.TMUX !== undefined ||
    env.TMUX_PANE !== undefined ||
    env.STY !== undefined ||
    env.DVTM_WINDOW_ID !== undefined ||
    env.ZELLIJ !== undefined ||
    env.ZELLIJ_SESSION_NAME !== undefined ||
    term.startsWith("dvtm") ||
    term.startsWith("tmux") ||
    term.startsWith("screen") ||
    program === "tmux" ||
    program === "screen" ||
    program === "zellij"
  );
}

async function copyLocalAnswer(text: string) {
  return (await import("../infra/clipboard.js")).copyToClipboard(text);
}

export function createBtwPresenter(deps: {
  screenReader: boolean;
  chatLog: {
    showBtw: (params: BtwResult) => unknown;
    dismissBtw: () => void;
    addSystem: (text: string) => void;
  };
  tui: Pick<TUI, "requestRender">;
  openOverlay: TUI["showOverlay"];
  closeOverlay: (handle: OverlayHandle) => void;
}) {
  const runs = createTuiRunIdTracker<{ answered: boolean; remindAt?: number }>();
  let handle: OverlayHandle | undefined;
  let waiting: ReturnType<typeof setTimeout> | undefined;

  const stopWaiting = () => {
    clearTimeout(waiting);
    waiting = undefined;
  };
  const scheduleNotice = () => {
    stopWaiting();
    let next = Infinity;
    for (const run of runs.values()) {
      next = Math.min(next, run?.remindAt ?? Infinity);
    }
    if (!Number.isFinite(next)) {
      return;
    }
    waiting = setTimeout(
      () => {
        const now = Date.now();
        for (const run of runs.values()) {
          if (run?.remindAt !== undefined && run.remindAt <= now) {
            delete run.remindAt;
            deps.chatLog.addSystem("Still waiting for a side answer.");
          }
        }
        deps.tui.requestRender();
        scheduleNotice();
      },
      Math.max(0, next - Date.now()),
    );
    waiting.unref();
  };
  const clear = () => {
    if (!deps.screenReader) {
      deps.chatLog.dismissBtw();
    } else if (handle) {
      deps.closeOverlay(handle);
      handle = undefined;
      deps.tui.requestRender();
    }
  };
  return {
    clear,
    isRunId: runs.has,
    noteRunId: (runId: string, previousRunId?: string) => {
      if (previousRunId) {
        if (runs.has(previousRunId)) {
          const run = runs.get(previousRunId);
          runs.forget(previousRunId);
          runs.note(runId, run);
        }
        return;
      }
      if (runs.has(runId)) {
        return;
      }
      if (!deps.screenReader) {
        runs.note(runId);
        return;
      }
      runs.note(runId, { answered: false, remindAt: Date.now() + BTW_ANSWER_TIMEOUT_MS });
      deps.chatLog.addSystem("Asking side question");
      scheduleNotice();
    },
    forgetRunId: (runId: string, outcome?: "empty") => {
      const run = runs.get(runId);
      if (outcome === "empty" && run && !run.answered) {
        deps.chatLog.addSystem("btw ended without an answer.");
      }
      runs.forget(runId);
      if (run?.remindAt !== undefined) {
        scheduleNotice();
      }
    },
    clearRunIds: () => {
      runs.clear();
      stopWaiting();
    },
    showResult({ runId, ...params }: BtwResult) {
      if (!deps.screenReader) {
        deps.chatLog.showBtw(params);
        return;
      }
      const run = runId ? runs.get(runId) : undefined;
      if (run) {
        run.answered = true;
        delete run.remindAt;
        scheduleNotice();
      }
      clear();
      handle = deps.openOverlay(
        new BtwOverlay(params, {
          close: clear,
          copy: needsTerminalSelection(process.env) ? undefined : copyLocalAnswer,
          requestRender: () => deps.tui.requestRender(),
        }),
      );
    },
  };
}
