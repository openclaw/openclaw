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
}) {
  const runs = createTuiRunIdTracker<"waiting" | "answered">();
  let handle: OverlayHandle | undefined;
  let waiting: ReturnType<typeof setTimeout> | undefined;

  const stopWaiting = () => {
    clearTimeout(waiting);
    waiting = undefined;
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
    noteRunId(runId: string) {
      runs.note(runId, "waiting");
      if (deps.screenReader && !waiting) {
        deps.chatLog.addSystem("Asking side question");
        waiting = setTimeout(() => {
          waiting = undefined;
          deps.chatLog.addSystem("Still waiting for a side answer.");
          deps.tui.requestRender();
        }, BTW_ANSWER_TIMEOUT_MS);
        waiting.unref();
      }
    },
    forgetRunId(runId: string, outcome?: "empty") {
      if (deps.screenReader && outcome === "empty" && runs.get(runId) === "waiting") {
        deps.chatLog.addSystem("btw ended without an answer.");
      }
      runs.forget(runId);
      if (waiting) {
        // The sender may replace a provisional ID with its accepted ID in the same turn.
        queueMicrotask(() => {
          if (!runs.hasValue("waiting")) {
            stopWaiting();
          }
        });
      }
    },
    clearRunIds() {
      runs.clear();
      stopWaiting();
    },
    showResult({ runId, ...params }: BtwResult) {
      if (!deps.screenReader) {
        deps.chatLog.showBtw(params);
        return;
      }
      if (runId && runs.has(runId)) {
        runs.note(runId, "answered");
      }
      if (waiting && !runs.hasValue("waiting")) {
        stopWaiting();
      }
      clear();
      handle = deps.openOverlay(
        new BtwOverlay(params, {
          close: clear,
          copy: async (text) => (await import("../infra/clipboard.js")).copyToClipboard(text),
          requestRender: () => deps.tui.requestRender(),
        }),
      );
    },
  };
}
