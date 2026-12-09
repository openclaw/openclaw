import type { SqliteWorkerCommand } from "../infra/sqlite-worker-contract.js";
import {
  beginPluginStateMutation,
  capturePluginStateMutationSettlement,
} from "./plugin-state-operation-epochs.js";
import type {
  PluginStatePublicationEffect,
  PluginStatePublicationScope,
} from "./plugin-state-publication.js";
import { isRetainedPluginStateNamespace } from "./plugin-state-store.kernel.js";
import type { PluginStateWorkerOperations } from "./plugin-state-worker-contract.js";

export type PluginStateCommandOrder = { ready: Promise<void> | undefined; finish?: () => void };
type PluginStateCommand = SqliteWorkerCommand<PluginStateWorkerOperations>;

export function publicationScope(
  command: PluginStateCommand,
): PluginStatePublicationScope | readonly PluginStatePublicationScope[] | undefined {
  switch (command.type) {
    case "pluginState.register":
    case "pluginState.registerIfAbsent":
    case "pluginState.replaceEntry":
    case "pluginState.compareUpdate":
      return registrationPublicationScope(command.input);
    case "pluginState.acceptServiceCall":
    case "pluginState.settleServiceCall": {
      // Successor admission can update its predecessor in this same namespace.
      const { pluginId, namespace } = command.input;
      return { pluginId, namespace };
    }
    case "pluginState.observe":
    case "pluginState.consume":
    case "pluginState.delete":
    case "pluginState.deleteIfEqual":
    case "pluginState.compareDelete": {
      const { pluginId, namespace, key } = command.input;
      return { pluginId, namespace, key };
    }
    case "pluginState.replace":
    case "pluginState.clear":
    case "pluginState.clearRuntimeHealth": {
      const { pluginId, namespace } = command.input;
      return { pluginId, namespace };
    }
    case "pluginState.executeOperation": {
      // The kernel refuses writes, including evictions, outside the declared write stores.
      const { stores, writeStores } = command.input;
      return writeStores.flatMap((index) => {
        const store = stores[index];
        return store ? [{ pluginId: store.pluginId, namespace: store.namespace }] : [];
      });
    }
    default:
      // Compound operations retain database-wide denial without an exact write scope.
      return undefined;
  }
}

/** Scope of a keyed registration, which may evict other keys only under an evicting policy. */
export function registrationPublicationScope(input: {
  pluginId: string;
  namespace: string;
  key: string;
  overflowPolicy?: string;
}): PluginStatePublicationScope {
  const { pluginId, namespace, key, overflowPolicy } = input;
  // These policies cannot evict another live key; readers already filter expiry.
  return {
    pluginId,
    namespace,
    ...(overflowPolicy === "reject-new" || isRetainedPluginStateNamespace(namespace)
      ? { key }
      : {}),
  };
}

export function prepareCommandOrder(
  coordinationKey: string,
  command: PluginStateCommand,
): PluginStateCommandOrder | undefined {
  switch (command.type) {
    case "pluginState.executeOperation":
      return undefined;
    case "pluginState.loadNamespace":
    case "pluginState.lookup":
    case "pluginState.lookupMany":
    case "pluginState.entries":
    case "pluginState.entriesInKeyRange":
    case "pluginState.count":
    case "pluginState.observe":
      return { ready: capturePluginStateMutationSettlement(coordinationKey, [command.input]) };
    case "pluginState.appendJournal":
      return beginPluginStateMutation(
        coordinationKey,
        [
          { pluginId: command.input.pluginId, namespace: command.input.cursorNamespace },
          { pluginId: command.input.pluginId, namespace: command.input.journalNamespace },
        ],
        "command",
      );
    case "pluginState.moveEntries":
      return beginPluginStateMutation(
        coordinationKey,
        [command.input, { ...command.input, namespace: command.input.sourceNamespace }],
        "command",
      );
    default:
      return beginPluginStateMutation(coordinationKey, [command.input], "command");
  }
}

export function publicationEffect(
  command: PluginStateCommand,
): PluginStatePublicationEffect | undefined {
  if (command.type === "pluginState.observe") {
    return Object.freeze({ kind: "unchanged" });
  }
  // Only exact-key CAS writes have a bounded set of possible values: the
  // committed row on conflict/rollback, or this immutable serialized postimage.
  if (
    command.type === "pluginState.compareUpdate" &&
    registrationPublicationScope(command.input).key !== undefined
  ) {
    if (command.input.action === "keep") {
      return Object.freeze({ kind: "unchanged" });
    }
    if (command.input.ttlMs === undefined) {
      return Object.freeze({ kind: "postimage", valueJson: command.input.valueJson });
    }
  }
  return undefined;
}
