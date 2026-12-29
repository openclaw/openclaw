import type { TerminalPanelToggleDetail } from "../panel-toggle-contract.ts";
import type { TerminalGatewayClient } from "./terminal-connection.ts";
import type {
  TerminalPanelAction,
  TerminalPanelError,
  TerminalPanelSessionTab,
} from "./terminal-panel-session-types.ts";
import {
  loadPersistedTerminalActions,
  persistTerminalActions,
} from "./terminal-session-storage.ts";

export type TerminalHandoff = {
  kind: "handoff";
  tab: TerminalPanelSessionTab;
  client: TerminalGatewayClient | null;
  error: TerminalPanelError | null;
};
export type QueuedTerminalAction = TerminalPanelAction | TerminalHandoff;

export class TerminalPendingActions {
  actions: QueuedTerminalAction[] = [];
  onQueued?: (becameNonempty: boolean, defer: boolean) => Promise<void>;
  private hydrated = false;

  constructor(private readonly persistent: boolean) {}

  get hasActions(): boolean {
    if (!this.hydrated && this.persistent) {
      this.rehydrate();
    }
    return this.actions.length > 0;
  }

  rehydrate(): void {
    if (!this.persistent || this.actions.some((action) => action.kind === "handoff")) {
      return;
    }
    this.hydrated = true;
    const persisted = loadPersistedTerminalActions();
    const admitted = persisted.some((action) => action.kind !== "restore")
      ? persisted.filter((action) => action.kind !== "restore")
      : persisted;
    this.actions = admitted;
    if (admitted.length !== persisted.length) {
      this.persist();
    }
  }

  persist(): void {
    if (this.persistent) {
      persistTerminalActions(
        this.actions.flatMap((action): TerminalPanelAction[] => {
          if (action.kind !== "handoff") {
            return [action];
          }
          const tab = action.tab;
          return tab.status === "exited"
            ? []
            : [
                {
                  kind: "attach",
                  sessionId: tab.gatewaySessionId,
                  agentOwned: tab.agentOwned ?? false,
                },
              ];
        }),
      );
    }
  }

  discardRestoreActions(): boolean {
    const count = this.actions.length;
    this.actions = this.actions.filter((action) => action.kind !== "restore");
    return count !== this.actions.length;
  }

  async queue(
    action: TerminalPanelAction,
    options: { deferUntilHostChange?: boolean } = {},
  ): Promise<void> {
    const hadActions = this.hasActions;
    let changed = action.kind !== "restore" && this.discardRestoreActions();
    const explicitIntentPending = this.actions.some((pending) => pending.kind !== "restore");
    const key = JSON.stringify(action);
    if (
      !(action.kind === "restore" && explicitIntentPending) &&
      !this.actions.some((pending) => pending.kind !== "handoff" && JSON.stringify(pending) === key)
    ) {
      this.actions.push(action);
      changed = true;
    }
    if (changed) {
      this.persist();
    }
    await this.onQueued?.(
      !hadActions && this.actions.length > 0,
      options.deferUntilHostChange === true,
    );
  }
}

export const terminalIntentQueue = new TerminalPendingActions(true);

export function terminalToggleIntent(
  event: Event,
  fallbackAgentId: string | null,
): TerminalPanelAction | null {
  const detail =
    event instanceof CustomEvent && typeof event.detail === "object" && event.detail !== null
      ? (event.detail as TerminalPanelToggleDetail)
      : null;
  if (!detail || detail.open === false) {
    return null;
  }
  const agentId = detail.agentId?.trim() || fallbackAgentId;
  if (detail.newSession === true) {
    return { kind: "open", agentId };
  }
  if (detail.terminalSessionId) {
    return {
      kind: "attach",
      sessionId: detail.terminalSessionId,
      agentOwned: detail.agentOwned ?? true,
    };
  }
  return detail.open === true ? { kind: "restore", agentId } : null;
}
