import { refreshControlUiServiceWorker } from "../../app/sw-refresh.ts";
import type { CatalogSessionKey } from "../../lib/sessions/catalog-key.ts";
import { resolveUiTimeoutMs } from "../../lib/ui-timeouts.ts";
import type { TerminalPanelToggleDetail } from "../panel-toggle-contract.ts";
import type { TerminalGatewayClient } from "./terminal-connection.ts";
import { disposeTerminalController } from "./terminal-controller-lifecycle.ts";
import type {
  TerminalPanelAction,
  TerminalPanelError,
  TerminalPanelSessionTab,
  TerminalPanelSessionState,
  TerminalStagedInput,
} from "./terminal-panel-session-types.ts";
import {
  loadPersistedTerminalActions,
  persistTerminalActions,
} from "./terminal-session-storage.ts";
import { CATALOG_TERMINAL_READY_TIMEOUT_MS } from "./terminal-tab-readiness.ts";
import type { TerminalTaskQueue } from "./terminal-task-queue.ts";

type TerminalHandoff = {
  kind: "handoff";
  tab: TerminalPanelSessionTab;
  client: TerminalGatewayClient | null;
  error: TerminalPanelError | null;
};
type QueuedTerminalAction = TerminalPanelAction | TerminalHandoff;

export type TerminalIntentHost = {
  bootQueue: Pick<TerminalTaskQueue, "enqueue">;
  currentGeneration: () => number;
  canRun: () => boolean;
  attach: (
    sessionId: string,
    agentOwned: boolean,
    cancelIntent: () => void,
    stagedInput?: TerminalStagedInput,
  ) => Promise<boolean>;
  client: () => TerminalGatewayClient | null;
  present: (tab: TerminalPanelSessionTab) => void;
  showError: (text: string) => void;
  open: (
    catalog: CatalogSessionKey | undefined,
    agentId: string | null,
    cancelIntent: () => void,
  ) => Promise<boolean>;
  reattach: (cancelIntent?: () => void) => Promise<boolean>;
  cancelledRestoreCompleted: () => void;
  ensureInitial: (agentId: string | null, cancelIntent: () => void) => Promise<boolean>;
  hasTabs: () => boolean;
  publish: () => void;
  setBooting: (booting: boolean) => void;
  showTimeout: () => void;
  clearTimeout: () => void;
};

export function createTerminalIntentQueue(persistent = true) {
  let ownedActions: QueuedTerminalAction[] = [];
  let ownedRefreshPending = false;
  let ownedRefreshTimedOut = false;
  let ownedRefreshTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  let ownedDrainScheduled = false;
  let ownedHosts: TerminalIntentHost[] = [];
  let ownedFenceHost: TerminalIntentHost | null = null;
  let ownedFenceGeneration = 0;
  let ownedTimeoutHost: TerminalIntentHost | null = null;
  function rehydrate(): void {
    if (!persistent || ownedActions.some((action) => action.kind === "handoff")) {
      return;
    }
    const persisted = loadPersistedTerminalActions();
    const admitted = persisted.some((action) => action.kind !== "restore")
      ? persisted.filter((action) => action.kind !== "restore")
      : persisted;
    ownedActions = admitted;
    if (admitted.length !== persisted.length) {
      persist();
    }
  }

  function persist(): void {
    if (persistent) {
      persistTerminalActions(
        ownedActions.flatMap((action): TerminalPanelAction[] => {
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

  function readHost(): TerminalIntentHost | null {
    return ownedHosts.at(-1) ?? null;
  }

  function publishHosts(): void {
    for (const host of ownedHosts) {
      host.publish();
    }
  }

  function retireAction(action: QueuedTerminalAction): void {
    const index = ownedActions.indexOf(action);
    if (index !== -1) {
      ownedActions.splice(index, 1);
      persist();
      if (ownedActions.length === 0) {
        publishHosts();
      }
    }
  }

  function discardRestoreActions(): boolean {
    const count = ownedActions.length;
    ownedActions = ownedActions.filter((action) => action.kind !== "restore");
    return count !== ownedActions.length;
  }

  function canRun(host: TerminalIntentHost): boolean {
    return !ownedRefreshPending && host.canRun();
  }

  async function execute(
    host: TerminalIntentHost,
    action: QueuedTerminalAction,
    cancelIntent: () => void,
  ): Promise<boolean | "cancelled-restore"> {
    if (action.kind === "handoff") {
      const { tab, client, error } = action;
      if (client !== host.client()) {
        if (tab.status === "exited") {
          disposeTerminalController(tab.controller, tab.host);
        }
        return true;
      }
      const generation = host.currentGeneration();
      if (tab.status === "exited") {
        retireAction(action);
        host.present(tab);
      } else if (
        !(await host.attach(
          tab.gatewaySessionId,
          tab.agentOwned ?? false,
          cancelIntent,
          tab.stagedInput,
        ))
      ) {
        return false;
      }
      if (error && canRun(host) && generation === host.currentGeneration()) {
        host.showError(error.text);
      }
      return true;
    }
    if (action.kind === "attach") {
      return host.attach(action.sessionId, action.agentOwned, cancelIntent);
    }
    if (action.kind === "open") {
      return host.open(undefined, action.agentId, cancelIntent);
    }
    const userClosedTab = await host.reattach(action.kind === "restore" ? cancelIntent : undefined);
    if (!canRun(host)) {
      return false;
    }
    return action.kind === "catalog"
      ? host.open(action.catalog, action.agentId, cancelIntent)
      : userClosedTab
        ? "cancelled-restore"
        : host.ensureInitial(action.agentId, cancelIntent);
  }

  function clearRefreshTimer(): void {
    if (ownedRefreshTimer !== null) {
      globalThis.clearTimeout(ownedRefreshTimer);
      ownedRefreshTimer = null;
    }
  }

  function clearRefreshFailure(): void {
    if (ownedRefreshTimedOut) {
      ownedTimeoutHost?.clearTimeout();
      ownedTimeoutHost = null;
      ownedRefreshTimedOut = false;
    }
  }

  function armRefreshTimer(): void {
    const fenceHost = ownedFenceHost;
    if (!ownedRefreshPending || !fenceHost || ownedRefreshTimer !== null) {
      return;
    }
    if (ownedActions.length === 0) {
      return;
    }
    const generation = ownedFenceGeneration;
    ownedRefreshTimer = globalThis.setTimeout(
      () => {
        ownedRefreshTimer = null;
        if (
          ownedFenceHost !== fenceHost ||
          generation !== fenceHost.currentGeneration() ||
          !ownedRefreshPending ||
          ownedActions.length === 0
        ) {
          return;
        }
        ownedRefreshTimedOut = true;
        ownedTimeoutHost = fenceHost;
        fenceHost.showTimeout();
        fenceHost.setBooting(false);
        publishHosts();
      },
      resolveUiTimeoutMs("ui.terminal.refresh-fence", CATALOG_TERMINAL_READY_TIMEOUT_MS),
    );
  }
  function releaseRefreshFence(host: TerminalIntentHost): void {
    if (ownedFenceHost !== host) {
      return;
    }
    api.resetLifecycle(host);
    void api.drain();
  }

  const api = {
    bindHost(host: TerminalIntentHost): void {
      if (ownedHosts.length === 0) {
        rehydrate();
      }
      ownedHosts = [...ownedHosts.filter((bound) => bound !== host), host];
      void api.drain();
    },
    releaseHost(host: TerminalIntentHost): void {
      ownedHosts = ownedHosts.filter((bound) => bound !== host);
      if (ownedFenceHost === host) {
        api.resetLifecycle(host);
      }
      if (ownedHosts.length === 0) {
        clearRefreshTimer();
        ownedRefreshTimedOut = false;
        ownedTimeoutHost = null;
        rehydrate();
      }
    },
    get hasActions(): boolean {
      return ownedActions.length > 0;
    },
    get fenced(): boolean {
      return ownedRefreshPending;
    },
    get waitingForRefresh(): boolean {
      return ownedRefreshPending && !ownedRefreshTimedOut && ownedActions.length > 0;
    },
    refreshBeforeReconnect(
      host: TerminalIntentHost,
      isConnected: () => boolean,
      restore?: () => void,
      resume?: () => Promise<void>,
    ): void {
      const generation = host.currentGeneration();
      api.beginRefreshFence(host, generation);
      restore?.();
      const release = async () => {
        if (generation !== host.currentGeneration() || !isConnected()) {
          return;
        }
        await resume?.();
        if (generation === host.currentGeneration() && isConnected()) {
          releaseRefreshFence(host);
        }
      };
      void refreshControlUiServiceWorker().then(
        (replacementActivated) => (replacementActivated ? undefined : release()),
        release,
      );
    },
    beginRefreshFence(host: TerminalIntentHost, generation: number): void {
      const changed = !ownedRefreshPending || ownedRefreshTimedOut;
      ownedRefreshPending = true;
      ownedFenceHost = host;
      ownedFenceGeneration = generation;
      clearRefreshFailure();
      clearRefreshTimer();
      armRefreshTimer();
      if (changed) {
        publishHosts();
      }
    },
    resetLifecycle(host: TerminalIntentHost): void {
      if (ownedFenceHost !== null && ownedFenceHost !== host) {
        return;
      }
      const changed = ownedRefreshPending || ownedRefreshTimedOut;
      clearRefreshTimer();
      ownedRefreshPending = false;
      ownedFenceHost = null;
      clearRefreshFailure();
      if (changed) {
        publishHosts();
      }
    },
    canHandoff(source: Pick<TerminalPanelSessionState, "booting" | "tabs">): boolean {
      return (
        !source.booting &&
        !api.fenced &&
        !api.hasActions &&
        !source.tabs.some((tab) => tab.status === "connecting")
      );
    },
    queueHandoff(
      source: Pick<TerminalPanelSessionState, "tabs" | "activeId" | "error">,
      client: TerminalGatewayClient | null,
    ): TerminalPanelSessionTab[] {
      const hadActions = ownedActions.length > 0;
      const tabs = source.tabs.toSorted(
        (a, b) => Number(a.id === source.activeId) - Number(b.id === source.activeId),
      );
      discardRestoreActions();
      ownedActions.push(
        ...tabs.map((tab, index): TerminalHandoff => ({
          kind: "handoff",
          tab,
          client,
          error: index === tabs.length - 1 ? source.error : null,
        })),
      );
      persist();
      if (hadActions !== ownedActions.length > 0) {
        publishHosts();
      }
      return source.tabs.filter((tab) => tab.status !== "exited");
    },
    async queue(
      action: TerminalPanelAction,
      options: { deferUntilHostChange?: boolean } = {},
    ): Promise<void> {
      const hadActions = ownedActions.length > 0;
      let changed = action.kind !== "restore" && discardRestoreActions();
      const explicitIntentPending = ownedActions.some((pending) => pending.kind !== "restore");
      const key = JSON.stringify(action);
      if (
        !(action.kind === "restore" && explicitIntentPending) &&
        !ownedActions.some(
          (pending) => pending.kind !== "handoff" && JSON.stringify(pending) === key,
        )
      ) {
        ownedActions.push(action);
        changed = true;
      }
      if (changed) {
        persist();
        if (hadActions !== ownedActions.length > 0) {
          publishHosts();
        }
      }
      if (options.deferUntilHostChange) {
        return;
      }
      armRefreshTimer();
      const host = readHost();
      if (!ownedRefreshPending && host && !host.hasTabs()) {
        host.setBooting(true);
      }
      await api.drain();
    },
    async drain(): Promise<void> {
      const host = readHost();
      if (ownedDrainScheduled || ownedActions.length === 0 || !host || !canRun(host)) {
        return;
      }
      ownedDrainScheduled = true;
      try {
        await host.bootQueue.enqueue(async (isCurrent) => {
          const action = ownedActions[0];
          if (!action || !isCurrent() || !canRun(host)) {
            return;
          }
          const completed = await execute(host, action, () => retireAction(action));
          if (!completed || !isCurrent()) {
            return;
          }
          retireAction(action);
          if (completed === "cancelled-restore" && readHost() === host) {
            host.cancelledRestoreCompleted();
          }
        });
      } finally {
        ownedDrainScheduled = false;
        const current = readHost();
        if (ownedActions.length > 0 && current && canRun(current)) {
          void api.drain();
        } else if (ownedActions.length === 0 && current && !current.hasTabs()) {
          current.setBooting(false);
        }
      }
    },
    cancel(host: TerminalIntentHost): void {
      if (readHost() !== host) {
        return;
      }
      const changed = ownedActions.length > 0 || ownedRefreshTimedOut;
      for (const action of ownedActions.splice(0)) {
        if (action.kind === "handoff" && action.tab.status === "exited") {
          disposeTerminalController(action.tab.controller, action.tab.host);
        }
      }
      persist();
      host.setBooting(false);
      clearRefreshFailure();
      if (changed) {
        publishHosts();
      }
    },
  };

  rehydrate();

  return api;
}

export const terminalIntentQueue = createTerminalIntentQueue();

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
