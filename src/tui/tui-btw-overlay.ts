import type { OverlayHandle, TUI } from "@earendil-works/pi-tui";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { pruneMapToMaxSize } from "../infra/map-size.js";
import { BtwOverlay } from "./components/btw-overlay.js";
import { createTuiRunIdTracker, MAX_TRACKED_RUNS } from "./tui-session-run-coordinator.js";

type BtwResult = { question: string; text: string; isError?: boolean; runId?: string };

const MAX_UNREAD_ANSWERS = 200;
const OPEN_KEYS = "Ctrl+X then Ctrl+O";
const BTW_ANSWER_TIMEOUT_MS = 60_000;
const NO_REMINDER = Infinity;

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
  const remindAtByRun = new Map<string, number>();
  const answered = createTuiRunIdTracker();
  const unread: BtwResult[] = [];
  let handle: OverlayHandle | undefined;
  let waiting: ReturnType<typeof setTimeout> | undefined;

  const track = (runId: string, remindAt: number) => {
    if (runId) {
      remindAtByRun.set(runId, remindAt);
      pruneMapToMaxSize(remindAtByRun, MAX_TRACKED_RUNS);
    }
  };
  const scheduleNotice = () => {
    clearTimeout(waiting);
    const next = Math.min(...remindAtByRun.values());
    if (next === NO_REMINDER) {
      return;
    }
    waiting = setTimeout(
      () => {
        const now = Date.now();
        for (const [runId, remindAt] of remindAtByRun) {
          if (remindAt <= now) {
            remindAtByRun.set(runId, NO_REMINDER);
            deps.chatLog.addSystem("Still waiting for a side answer.");
          }
        }
        deps.tui.requestRender();
        scheduleNotice();
      },
      Math.max(0, next - Date.now()),
    ).unref();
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
    isRunId: (runId: string) => remindAtByRun.has(runId),
    noteRunId: (runId: string, previousRunId?: string) => {
      if (previousRunId) {
        if (answered.has(previousRunId)) {
          answered.note(runId);
        }
        const deadline = remindAtByRun.get(previousRunId);
        if (deadline !== undefined) {
          remindAtByRun.delete(previousRunId);
          track(runId, answered.has(runId) ? NO_REMINDER : deadline);
          if (deadline !== NO_REMINDER && answered.has(runId)) {
            scheduleNotice();
          }
        }
      } else if (!remindAtByRun.has(runId)) {
        track(
          runId,
          deps.screenReader
            ? Date.now() + resolveTimeoutMs("tui.btw-answer", BTW_ANSWER_TIMEOUT_MS)
            : NO_REMINDER,
        );
        if (deps.screenReader) {
          deps.chatLog.addSystem("Asking side question");
          scheduleNotice();
        }
      }
    },
    forgetRunId: (runId: string, outcome?: "empty") => {
      const deadline = remindAtByRun.get(runId);
      if (!remindAtByRun.delete(runId)) {
        return;
      }
      if (deps.screenReader && outcome === "empty" && !answered.has(runId)) {
        deps.chatLog.addSystem("btw ended without an answer.");
      }
      if (deadline !== NO_REMINDER) {
        scheduleNotice();
      }
    },
    clearRunIds: () => {
      remindAtByRun.clear();
      answered.clear();
      clearTimeout(waiting);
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
        if (remindAtByRun.has(runId)) {
          remindAtByRun.set(runId, NO_REMINDER);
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
