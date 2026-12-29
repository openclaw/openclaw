import { refreshControlUiServiceWorker } from "../../app/sw-refresh.ts";
import type { CatalogSessionKey } from "../../lib/sessions/catalog-key.ts";
import { resolveUiTimeoutMs } from "../../lib/ui-timeouts.ts";
import type { TerminalGatewayClient } from "./terminal-connection.ts";
import { disposeTerminalController } from "./terminal-controller-lifecycle.ts";
import type {
  TerminalPanelAction,
  TerminalPanelSessionState,
  TerminalPanelSessionTab,
  TerminalStagedInput,
} from "./terminal-panel-session-types.ts";
import {
  type QueuedTerminalAction,
  type TerminalHandoff,
  TerminalPendingActions,
  terminalIntentQueue,
} from "./terminal-pending-actions.ts";
import { CATALOG_TERMINAL_READY_TIMEOUT_MS } from "./terminal-tab-readiness.ts";

export class TerminalTaskQueue {
  private tail: Promise<void> = Promise.resolve();
  private generation = 0;

  enqueue(task: (isCurrent: () => boolean) => Promise<void>): Promise<void> {
    const generation = this.generation;
    const isCurrent = () => generation === this.generation;
    const run = () => (isCurrent() ? task(isCurrent) : Promise.resolve());
    const next = this.tail.then(run, run);
    this.tail = next.catch(() => {});
    return next;
  }

  reset(): void {
    this.generation += 1;
  }
}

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

export function createTerminalIntentQueue(pending = new TerminalPendingActions(false)) {
  let ownedRefreshPending = false;
  let ownedRefreshTimedOut = false;
  let ownedRefreshTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  let ownedDrainScheduled = false;
  let ownedHosts: TerminalIntentHost[] = [];
  let ownedFenceHost: TerminalIntentHost | null = null;
  let ownedFenceGeneration = 0;
  let ownedTimeoutHost: TerminalIntentHost | null = null;
  function readHost(): TerminalIntentHost | null {
    return ownedHosts.at(-1) ?? null;
  }

  function publishHosts(): void {
    for (const host of ownedHosts) {
      host.publish();
    }
  }

  function retireAction(action: QueuedTerminalAction): void {
    const index = pending.actions.indexOf(action);
    if (index !== -1) {
      pending.actions.splice(index, 1);
      pending.persist();
      if (pending.actions.length === 0) {
        publishHosts();
      }
    }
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
    if (pending.actions.length === 0) {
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
          pending.actions.length === 0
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
        pending.rehydrate();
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
        pending.rehydrate();
      }
    },
    get hasActions(): boolean {
      return pending.hasActions;
    },
    get fenced(): boolean {
      return ownedRefreshPending;
    },
    get waitingForRefresh(): boolean {
      return ownedRefreshPending && !ownedRefreshTimedOut && pending.actions.length > 0;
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
      const hadActions = pending.actions.length > 0;
      const tabs = source.tabs.toSorted(
        (a, b) => Number(a.id === source.activeId) - Number(b.id === source.activeId),
      );
      pending.discardRestoreActions();
      pending.actions.push(
        ...tabs.map((tab, index): TerminalHandoff => ({
          kind: "handoff",
          tab,
          client,
          error: index === tabs.length - 1 ? source.error : null,
        })),
      );
      pending.persist();
      if (hadActions !== pending.actions.length > 0) {
        publishHosts();
      }
      return source.tabs.filter((tab) => tab.status !== "exited");
    },
    queue: (action: TerminalPanelAction) => pending.queue(action),
    async drain(): Promise<void> {
      const host = readHost();
      if (ownedDrainScheduled || pending.actions.length === 0 || !host || !canRun(host)) {
        return;
      }
      ownedDrainScheduled = true;
      try {
        await host.bootQueue.enqueue(async (isCurrent) => {
          const action = pending.actions[0];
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
        if (pending.actions.length > 0 && current && canRun(current)) {
          void api.drain();
        } else if (pending.actions.length === 0 && current && !current.hasTabs()) {
          current.setBooting(false);
        }
      }
    },
    cancel(host: TerminalIntentHost): void {
      if (readHost() !== host) {
        return;
      }
      const changed = pending.actions.length > 0 || ownedRefreshTimedOut;
      for (const action of pending.actions.splice(0)) {
        if (action.kind === "handoff" && action.tab.status === "exited") {
          disposeTerminalController(action.tab.controller, action.tab.host);
        }
      }
      pending.persist();
      host.setBooting(false);
      clearRefreshFailure();
      if (changed) {
        publishHosts();
      }
    },
  };

  pending.onQueued = async (becameNonempty, defer) => {
    if (becameNonempty) {
      publishHosts();
    }
    if (defer) {
      return;
    }
    armRefreshTimer();
    const host = readHost();
    if (!ownedRefreshPending && host && !host.hasTabs()) {
      host.setBooting(true);
    }
    await api.drain();
  };
  return api;
}

export const sharedTerminalIntentQueue = createTerminalIntentQueue(terminalIntentQueue);
