import type { ControlUiHost } from "openclaw/plugin-sdk/control-ui";
import { workboardReadAccess, type GatewayBrowserClient } from "../api/gateway.ts";
import {
  cardsWithPendingDrops,
  isActiveWorkboardCard,
  nextWorkboardCardPosition,
} from "../lib/workboard/card-state.ts";
import { loadWorkboard } from "../lib/workboard/loading.ts";
import { moveWorkboardCard } from "../lib/workboard/mutations.ts";
import {
  getWorkboardRuntime,
  getWorkboardState,
  hasCurrentWorkboardCards,
  invalidateWorkboardLoads,
  subscribeWorkboard,
  workboardHasActiveWrites,
} from "../lib/workboard/runtime.ts";
import {
  WORKBOARD_CHANGED_EVENT,
  type WorkboardCard,
  type WorkboardStatus,
} from "../lib/workboard/types.ts";

export type WorkboardWidgetRuntime = {
  owner: object;
  client: GatewayBrowserClient;
  connected: boolean;
  loading: boolean;
  listeners: Set<() => void>;
  refresh: () => Promise<void>;
  notify: () => void;
  dispose: () => void;
};

const runtimes = new WeakMap<ControlUiHost, WorkboardWidgetRuntime>();

export function acquireWidgetRuntime(host: ControlUiHost, listener: () => void) {
  let runtime = runtimes.get(host);
  if (!runtime) {
    let disposed = false;
    let pending: { error: string | null } | null = null;
    let load: Promise<void> | null = null;
    async function runPendingRefresh(): Promise<void> {
      if (!pending || disposed || !current.connected) {
        return;
      }
      if (load) {
        return load;
      }
      const owner = current.owner;
      const state = getWorkboardState(owner);
      const workboardRuntime = getWorkboardRuntime(owner);
      if (workboardHasActiveWrites(state)) {
        return;
      }
      const isCurrent = () => !disposed && current.owner === owner;
      const run = (async () => {
        while (pending && isCurrent() && current.connected && !workboardHasActiveWrites(state)) {
          const request = pending;
          pending = null;
          await loadWorkboard({
            host: owner,
            client: current.client,
            force: true,
            preserveError:
              state.error !== request.error && state.error !== workboardRuntime.loadError,
          });
        }
      })();
      load = run;
      try {
        await run;
      } finally {
        if (load === run) {
          load = null;
          // A write can settle after the loop defers but before this promise detaches.
          // Its notification still saw the old load; resume the retained request here too.
          if (pending) {
            void runPendingRefresh();
          }
        }
      }
    }
    let access = workboardReadAccess(host.connection);
    const current: WorkboardWidgetRuntime = {
      owner: {},
      client: host,
      connected: Boolean(access),
      get loading() {
        return getWorkboardState(current.owner).loading;
      },
      listeners: new Set(),
      notify() {
        for (const notify of current.listeners) {
          notify();
        }
        if (pending && !load) {
          void runPendingRefresh();
        }
      },
      async refresh() {
        if (disposed || !current.connected) {
          return;
        }
        pending = { error: getWorkboardState(current.owner).error };
        return runPendingRefresh();
      },
      dispose() {
        disposed = true;
        invalidateWorkboardLoads(current.owner);
        stopHost();
        stopEvents();
        stopState();
        current.listeners.clear();
      },
    };
    let stopState = subscribeWorkboard(current.owner, () => current.notify());
    let canWrite = host.connection.canWrite;
    let agentDefaultId = host.agents.defaultId;
    const stopHost = host.subscribe(() => {
      const connection = host.connection;
      const nextAccess = workboardReadAccess(connection);
      const connectedChanged = access !== nextAccess;
      access = nextAccess;
      const writeChanged = canWrite !== connection.canWrite;
      canWrite = connection.canWrite;
      const agentDefaultChanged = agentDefaultId !== host.agents.defaultId;
      agentDefaultId = host.agents.defaultId;
      if (connectedChanged) {
        current.connected = Boolean(access);
        load = null;
        pending = null;
        invalidateWorkboardLoads(current.owner);
        stopState();
        current.owner = {};
        stopState = subscribeWorkboard(current.owner, () => current.notify());
        if (current.connected) {
          void current.refresh();
        }
      }
      // Roster readiness or a new default changes card labels without reloading cards.
      // Other host updates do not change Workboard data; locale has its own binding.
      if (connectedChanged || writeChanged || agentDefaultChanged) {
        current.notify();
      }
    });
    const stopEvents = host.onEvent(WORKBOARD_CHANGED_EVENT, (payload) => {
      if (!hasCurrentWorkboardCards(current.owner, payload)) {
        void current.refresh();
      }
    });
    runtime = current;
    runtimes.set(host, runtime);
  }
  const entry = runtime;
  entry.listeners.add(listener);
  if (!getWorkboardState(entry.owner).loaded && !entry.loading) {
    void entry.refresh();
  }
  return {
    runtime: entry,
    release() {
      entry.listeners.delete(listener);
      if (entry.listeners.size === 0 && runtimes.get(host) === entry) {
        runtimes.delete(host);
        entry.dispose();
      }
    },
  };
}

export class WorkboardWidgetModel {
  constructor(
    readonly host: ControlUiHost,
    readonly runtime: WorkboardWidgetRuntime,
    public props: Readonly<Record<string, unknown>>,
    readonly isActive: () => boolean,
    private readonly mutationAllowed: () => boolean,
  ) {}
  get canMutate() {
    return this.isActive() && this.mutationAllowed();
  }
  get connected() {
    return this.runtime.connected;
  }
  get workboardStateHost() {
    return this.runtime.owner;
  }
  get workboardClient() {
    return this.canMutate && this.runtime.connected ? this.host : null;
  }
  get cards() {
    return getWorkboardState(this.runtime.owner).cards.filter(isActiveWorkboardCard);
  }
  get boardCards() {
    return cardsWithPendingDrops(getWorkboardState(this.runtime.owner)).filter(
      isActiveWorkboardCard,
    );
  }
  get boards() {
    return getWorkboardState(this.runtime.owner).boards;
  }
  get hasMore() {
    return Boolean(getWorkboardState(this.runtime.owner).nextCursor);
  }
  get loadedCardCount() {
    return getWorkboardState(this.runtime.owner).cards.length;
  }
  get loading() {
    return this.runtime.loading;
  }
  async loadMore(): Promise<boolean> {
    if (this.isActive() && this.connected) {
      return loadWorkboard({
        host: this.runtime.owner,
        client: this.host,
        more: true,
      });
    }
    return false;
  }
  get statuses() {
    return getWorkboardState(this.runtime.owner).statuses;
  }
  get loaded() {
    return getWorkboardState(this.runtime.owner).loaded;
  }
  get error() {
    return getWorkboardState(this.runtime.owner).error;
  }
  readStringProp(key: string) {
    const value = this.props[key];
    return typeof value === "string" && value.trim() ? value.trim() : undefined;
  }
  readPositiveIntegerProp(key: string, fallback: number) {
    const value = this.props[key];
    return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : fallback;
  }
  retryLoad() {
    if (this.isActive()) {
      void this.runtime.refresh();
    }
  }
  async moveCard(card: WorkboardCard, status: WorkboardStatus) {
    const client = this.workboardClient;
    if (!client || !isActiveWorkboardCard(card) || card.status === status) {
      return;
    }
    const owner = this.runtime.owner;
    await moveWorkboardCard({
      host: owner,
      client,
      cardId: card.id,
      status,
      position: nextWorkboardCardPosition(getWorkboardState(owner).cards, card, status),
    });
  }
  async handleStatusChange(event: Event) {
    const card = this.cards.find((candidate) => candidate.id === this.readStringProp("cardId"));
    // SAFETY: The card renderer attaches this handler directly to its native status select.
    const selected = (event.currentTarget as HTMLSelectElement).value;
    const status = this.statuses.find((candidate) => candidate === selected);
    if (card && status) {
      await this.moveCard(card, status);
    }
  }
}
