import type { OverlayHandle, TUI } from "@earendil-works/pi-tui";
import { BtwOverlay } from "./components/btw-overlay.js";
import { createTuiRunIdTracker } from "./tui-session-run-coordinator.js";

type BtwResult = { question: string; text: string; isError?: boolean; runId?: string };

const BTW_ANSWER_TIMEOUT_MS = 60_000;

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
  copy?: (text: string) => Promise<boolean>;
  timeoutMs?: number;
}) {
  const runIds = createTuiRunIdTracker();
  const tracking = { isRunId: runIds.has, clearRunIds: runIds.clear };
  if (!deps.screenReader) {
    return {
      showResult: (params: BtwResult) => void deps.chatLog.showBtw(params),
      clear: () => deps.chatLog.dismissBtw(),
      ...tracking,
      noteRunId: runIds.note,
      forgetRunId: runIds.forget,
    };
  }
  let handle: OverlayHandle | null = null;
  let waiting: ReturnType<typeof setTimeout> | null = null;
  const liveRunIds = new Set<string>();
  const stopWaiting = () => {
    clearTimeout(waiting ?? undefined);
    waiting = null;
  };
  const clear = () => {
    if (handle) {
      deps.closeOverlay(handle);
      handle = null;
      deps.tui.requestRender();
    }
  };
  const showResult = ({ runId, ...params }: BtwResult) => {
    stopWaiting();
    clear();
    if (runId) {
      liveRunIds.delete(runId);
    }
    const overlay = new BtwOverlay(params, {
      close: clear,
      copy:
        deps.copy ??
        (async (text) => (await import("../infra/clipboard.js")).copyToClipboard(text)),
      requestRender: () => deps.tui.requestRender(),
    });
    handle = deps.openOverlay(overlay, { width: "100%" });
  };
  const noteRunId = (runId: string) => {
    runIds.note(runId);
    liveRunIds.add(runId);
    if (waiting) {
      return;
    }
    deps.chatLog.addSystem("Asking side question");
    waiting = setTimeout(() => {
      waiting = null;
      deps.chatLog.addSystem("Still waiting for a side answer.");
      deps.tui.requestRender();
    }, deps.timeoutMs ?? BTW_ANSWER_TIMEOUT_MS);
    waiting.unref?.();
  };
  const forgetRunId = (runId: string, outcome?: "empty") => {
    runIds.forget(runId);
    if (liveRunIds.delete(runId) && outcome === "empty") {
      deps.chatLog.addSystem("btw ended without an answer.");
    }
    queueMicrotask(() => {
      if (liveRunIds.size === 0) {
        stopWaiting();
      }
    });
  };
  const clearRunIds = () => {
    runIds.clear();
    liveRunIds.clear();
    stopWaiting();
  };
  return { showResult, clear, noteRunId, forgetRunId, isRunId: runIds.has, clearRunIds };
}
