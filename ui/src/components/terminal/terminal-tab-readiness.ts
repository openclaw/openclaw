import { resolveUiTimeoutMs } from "../../lib/ui-timeouts.ts";
import type { TerminalPanelTab } from "./terminal-panel-tabs.tsx";

export const CATALOG_TERMINAL_READY_TIMEOUT_MS = 30_000;

export type TerminalTabReadinessState = {
  awaitFirstOutput: boolean;
  readyTimer: ReturnType<typeof setTimeout> | null;
};

type ReadyTab = TerminalPanelTab & TerminalTabReadinessState;

export function createTerminalTabReadiness<T extends ReadyTab>(options: {
  isCurrent: (tab: T) => boolean;
  onReady: (tab: T) => void;
  onTimeout: (tab: T) => void;
}) {
  function stop(tab: T): void {
    if (tab.readyTimer) {
      clearTimeout(tab.readyTimer);
      tab.readyTimer = null;
    }
    tab.awaitFirstOutput = false;
  }
  return {
    stop,
    markReady(tab: T): void {
      stop(tab);
      if (tab.status !== "connecting") {
        return;
      }
      tab.status = "live";
      options.onReady(tab);
    },
    arm(tab: T): void {
      if (tab.readyTimer || tab.status !== "connecting" || !tab.awaitFirstOutput) {
        return;
      }
      tab.readyTimer = setTimeout(
        () => {
          tab.readyTimer = null;
          if (!options.isCurrent(tab) || tab.status !== "connecting" || !tab.awaitFirstOutput) {
            return;
          }
          tab.awaitFirstOutput = false;
          options.onTimeout(tab);
        },
        resolveUiTimeoutMs("ui.terminal.first-output", CATALOG_TERMINAL_READY_TIMEOUT_MS),
      );
    },
  };
}
