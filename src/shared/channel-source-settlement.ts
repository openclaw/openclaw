import { AsyncLocalStorage } from "node:async_hooks";
import { resolveGlobalSingleton } from "./global-singleton.js";

type ChannelSourceSettlementScope = {
  effectsCommitted: boolean;
  uncommittedReleases: Array<() => void>;
};

export type ChannelSourceSettlement = {
  readonly effectsCommitted: boolean;
  releaseUncommittedClaims: () => void;
};

const settlementScope = resolveGlobalSingleton(
  Symbol.for("openclaw.channelSourceSettlementScope"),
  () => new AsyncLocalStorage<ChannelSourceSettlementScope>(),
);

export function markChannelSourceEffectsCommitted(): void {
  const scope = settlementScope.getStore();
  if (!scope) {
    return;
  }
  scope.effectsCommitted = true;
  scope.uncommittedReleases.length = 0;
}

export function registerChannelSourceUncommittedClaimRelease(release: () => void): void {
  const scope = settlementScope.getStore();
  if (!scope || scope.effectsCommitted) {
    return;
  }
  scope.uncommittedReleases.push(release);
}

export function runWithChannelSourceSettlement<T>(
  run: (settlement: ChannelSourceSettlement) => T,
): T {
  const scope: ChannelSourceSettlementScope = {
    effectsCommitted: false,
    uncommittedReleases: [],
  };
  const settlement: ChannelSourceSettlement = {
    get effectsCommitted() {
      return scope.effectsCommitted;
    },
    releaseUncommittedClaims() {
      if (scope.effectsCommitted) {
        scope.uncommittedReleases.length = 0;
        return;
      }
      const releases = scope.uncommittedReleases.splice(0);
      for (const release of releases) {
        release();
      }
    },
  };
  return settlementScope.run(scope, () => run(settlement));
}
