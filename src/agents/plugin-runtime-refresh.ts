import { pluginInvocationContext } from "../plugins/plugin-instance-scope.js";
import { AsyncContext } from "../shared/async-context.js";

export type PluginRuntimeRefreshSource = "tool" | "reload";

type Refresh = {
  active: boolean;
  holds: number;
  consumer?: () => boolean;
  requested: boolean;
  source?: PluginRuntimeRefreshSource;
  stillWanted?: () => boolean;
  stopped?: boolean;
  getSupersededRuntimeRetries?: () => number;
};

const refreshScope = new AsyncContext<Refresh>(Symbol.for("openclaw.agentPluginRuntimeRefresh"));

export function runOutsideAgentPluginRefresh<T>(run: () => T): T {
  return refreshScope.exit(run);
}

function canHandOver(owner: Refresh | undefined): boolean {
  return owner?.active === true && owner.holds === 0 && owner.consumer?.() === true;
}

function announceHandover(owner: Refresh): void {
  if (canHandOver(owner)) {
    pluginInvocationContext
      .getStore()
      ?.retainedInstances?.forEach((instance) => instance.wakeWaiters());
  }
}

export function captureAgentPluginRuntimeRefresh() {
  const owner = refreshScope.getStore();
  return {
    bindConsumer: (isCurrent: () => boolean) => {
      if (owner?.active) {
        owner.consumer = isCurrent;
        announceHandover(owner);
      }
    },
    request: (
      source: PluginRuntimeRefreshSource = "tool",
      stillWanted?: () => boolean,
    ): boolean => {
      if (!owner?.active || owner.consumer?.() !== true) {
        return false;
      }
      owner.requested = true;
      owner.source = owner.source === "tool" ? "tool" : source;
      owner.stillWanted = owner.source === "tool" ? undefined : stillWanted;
      return true;
    },
    stopAtStep: (): boolean => {
      if (!owner?.active || !owner.requested || owner.holds !== 0) {
        return false;
      }
      if (owner.stillWanted && !owner.stillWanted()) {
        owner.requested = false;
        owner.source = undefined;
        owner.stillWanted = undefined;
        return false;
      }
      owner.stopped = true;
      return true;
    },
    continuesAfterAttempt: (): boolean =>
      owner?.active === true &&
      owner.requested &&
      owner.holds === 0 &&
      (owner.source === "tool" || owner.stopped === true),
    requestSource: () => (owner?.active ? owner.source : undefined),
    isRequested: () => owner?.active === true && owner.requested,
    isOwned: () => owner?.active === true,
    canHandOver: () => canHandOver(owner),
    supersededRuntimeRetries: () =>
      owner?.active === true ? (owner.getSupersededRuntimeRetries?.() ?? 0) : undefined,
    isPending: () => owner?.active === true && owner.requested && owner.holds === 0,
    hold: () => {
      if (!owner?.active) {
        return () => {};
      }
      owner.holds += 1;
      let released = false;
      return () => {
        if (!released) {
          released = true;
          owner.holds -= 1;
          announceHandover(owner);
        }
      };
    },
    assertActive: () => {
      if (owner && !owner.active) {
        throw new Error("Plugin runtime changed. Continue with the refreshed tool catalog.");
      }
    },
    assertCurrent: () => {
      if (owner && (!owner.active || (owner.requested && owner.source === "tool"))) {
        throw new Error(
          "Plugin runtime changed. Continue with the refreshed tool catalog; do not repeat completed actions.",
        );
      }
    },
  };
}

export function createAgentPluginRuntimeRefresh(options?: {
  getSupersededRuntimeRetries?: () => number;
}) {
  let owner: Refresh | undefined;
  const turnCanHandOver = () => canHandOver(owner);
  const close = () => {
    if (owner) {
      owner.active = false;
      owner.consumer = undefined;
      owner.requested = false;
      owner.source = undefined;
      owner.stillWanted = undefined;
      owner.stopped = undefined;
      owner.getSupersededRuntimeRetries = undefined;
    }
  };
  return {
    run: <T>(run: () => T): T => {
      close();
      owner = {
        active: true,
        holds: 0,
        requested: false,
        getSupersededRuntimeRetries: options?.getSupersededRuntimeRetries,
      };
      pluginInvocationContext.getStore()?.admitTurn?.(turnCanHandOver);
      return refreshScope.run(owner, run);
    },
    close,
  };
}
