import { createDeferredCore } from "../shared/deferred.js";
import { announcePluginReplacementChange } from "./plugin-replacement-watchers.js";

export type PluginReplacementOutcome = Readonly<{
  kind: "applied" | "restored" | "unchanged" | "failed";
  committed: boolean;
  unavailablePluginIds: readonly string[];
}>;
export type PluginReplacementOperation = Readonly<{
  operationId: string;
  waitForUsedTurns?: boolean;
  settled: Promise<PluginReplacementOutcome>;
}>;
const replacementOperations = new WeakMap<object, PluginReplacementOperation>();

export function readPluginReplacementOperation(instance: object) {
  return replacementOperations.get(instance);
}

export function createPluginReplacementReservation(instance: {
  readonly pluginId: string;
  readonly hasActiveCall: boolean;
}) {
  let settlement: ReturnType<typeof createDeferredCore<void>> | undefined;
  return {
    get settled() {
      return settlement?.promise;
    },
    reserveReplacement(this: void, operation?: PluginReplacementOperation): () => void {
      if (instance.hasActiveCall) {
        throw new Error(
          "Plugin " +
            instance.pluginId +
            " cannot replace itself from its own active call; retry after the call finishes.",
        );
      }
      const alreadyPending = settlement !== undefined;
      const settled = (settlement ??= createDeferredCore());
      if (!alreadyPending && operation) {
        replacementOperations.set(instance, operation);
      }
      if (!alreadyPending) {
        announcePluginReplacementChange(instance);
      }
      return () => {
        if (settlement === settled) {
          settlement = undefined;
          replacementOperations.delete(instance);
          settled.resolve();
          announcePluginReplacementChange(instance);
        }
      };
    },
  };
}
