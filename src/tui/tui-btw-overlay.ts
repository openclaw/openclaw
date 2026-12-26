import type { OverlayHandle, TUI } from "@earendil-works/pi-tui";
import { BtwOverlay } from "./components/btw-overlay.js";
import { createTuiRunIdTracker } from "./tui-session-run-coordinator.js";

type BtwResult = { question: string; text: string; isError?: boolean; runId?: string };

const MAX_UNREAD_ANSWERS = 200;
const OPEN_KEYS = "Ctrl+X then Ctrl+O";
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
  onUnreadHint?: (text: string) => void;
}) {
  const runs = createTuiRunIdTracker<{ remindAt?: number }>();
  const answered = createTuiRunIdTracker();
  const unread: BtwResult[] = [];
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
  const updateUnreadHint = () => {
    const count = unread.length;
    deps.onUnreadHint?.(
      count ? `${count} unread side ${count === 1 ? "answer" : "answers"} · ${OPEN_KEYS}` : "",
    );
  };
  const close = () => {
    if (handle) {
      deps.closeOverlay(handle);
      handle = undefined;
      deps.tui.requestRender();
    }
  };
  return {
    clear() {
      if (unread.length) {
        unread.length = 0;
        updateUnreadHint();
      }
      if (deps.screenReader) {
        close();
      } else {
        deps.chatLog.dismissBtw();
      }
    },
    openNext() {
      const result = handle ? undefined : unread.shift();
      if (!result) {
        return false;
      }
      handle = deps.openOverlay(
        new BtwOverlay(result, {
          close,
          copy: needsTerminalSelection(process.env) ? undefined : copyLocalAnswer,
          requestRender: () => deps.tui.requestRender(),
        }),
      );
      updateUnreadHint();
      return true;
    },
    isRunId: runs.has,
    noteRunId: (runId: string, previousRunId?: string) => {
      if (previousRunId) {
        if (answered.has(previousRunId)) {
          answered.note(runId);
        }
        if (runs.has(previousRunId)) {
          const run = runs.get(previousRunId);
          runs.forget(previousRunId);
          if (run && answered.has(runId)) {
            delete run.remindAt;
            scheduleNotice();
          }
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
      runs.note(runId, { remindAt: Date.now() + BTW_ANSWER_TIMEOUT_MS });
      deps.chatLog.addSystem("Asking side question");
      scheduleNotice();
    },
    forgetRunId: (runId: string, outcome?: "empty") => {
      const run = runs.get(runId);
      if (outcome === "empty" && run && !answered.has(runId)) {
        deps.chatLog.addSystem("btw ended without an answer.");
      }
      runs.forget(runId);
      if (run?.remindAt !== undefined) {
        scheduleNotice();
      }
    },
    clearRunIds: () => {
      runs.clear();
      answered.clear();
      stopWaiting();
    },
    showResult({ runId, ...params }: BtwResult) {
      if (!deps.screenReader) {
        deps.chatLog.showBtw({ ...params, text: params.text.trim() });
        return;
      }
      if (runId) {
        if (answered.has(runId)) {
          return;
        }
        answered.note(runId);
        const run = runs.get(runId);
        if (run) {
          delete run.remindAt;
          scheduleNotice();
        }
      }
      if (unread.length === MAX_UNREAD_ANSWERS) {
        unread.shift();
        deps.chatLog.addSystem(
          `The oldest unread side answer was discarded (limit: ${MAX_UNREAD_ANSWERS}).`,
        );
      }
      unread.push(params);
      updateUnreadHint();
      deps.chatLog.addSystem(`Side answer ready. From the editor, press ${OPEN_KEYS}.`);
    },
  };
}
