import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { captureOpenClawStateDatabaseReadAdmission } from "../state/openclaw-state-db-cache.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { PluginStateOperationInvalidatedError } from "./plugin-state-operation-error.js";

type Namespace = { pluginId: string; namespace: string };
type Epoch = { revision: number; pending: Set<object>; settled?: Promise<void> };
const sources = resolveGlobalSingleton(
  Symbol.for("openclaw.pluginStateOperationEpochs"),
  () => new Map<string, Map<string, Epoch>>(),
);

function namespaceKey(scope: Namespace): string {
  return JSON.stringify([scope.pluginId, scope.namespace]);
}

function namespaceEpoch(coordinationKey: string, key: string): Epoch {
  let namespaces = sources.get(coordinationKey);
  if (!namespaces) {
    namespaces = new Map();
    sources.set(coordinationKey, namespaces);
  }
  let epoch = namespaces.get(key);
  if (!epoch) {
    epoch = { revision: 0, pending: new Set() };
    namespaces.set(key, epoch);
  }
  return epoch;
}

function forgetSettledNamespace(coordinationKey: string, key: string, epoch: Epoch): void {
  const namespaces = sources.get(coordinationKey);
  if (epoch.pending.size || namespaces?.get(key) !== epoch) {
    return;
  }
  namespaces.delete(key);
  if (!namespaces.size) {
    sources.delete(coordinationKey);
  }
}

function earlierMutations(epochs: Iterable<Epoch | undefined>) {
  let first: Promise<void> | undefined;
  let waits: Set<Promise<void>> | undefined;
  for (const epoch of epochs) {
    if (!epoch?.settled || first === epoch.settled) {
      continue;
    }
    if (!first) {
      first = epoch.settled;
    } else {
      waits ??= new Set([first]);
      waits.add(epoch.settled);
    }
  }
  return waits ? Promise.all(waits).then(() => {}) : first;
}

export function beginPluginStateMutation(
  coordinationKey: string,
  scopes: readonly Namespace[],
  mode: "receipt" | "command" = "receipt",
): { token: object; ready: Promise<void> | undefined; finish(): void } {
  const { promise: settled, resolve: finish } = Promise.withResolvers<void>();
  const token = {};
  const epochs = new Map(
    scopes.map((scope) => {
      const key = namespaceKey(scope);
      return [key, namespaceEpoch(coordinationKey, key)] as const;
    }),
  );
  const ready = earlierMutations(epochs.values());
  for (const epoch of epochs.values()) {
    epoch.revision += 1;
    epoch.pending.add(token);
    epoch.settled = epoch.settled ? epoch.settled.then(() => settled) : settled;
  }
  return {
    token,
    ready,
    finish() {
      for (const [key, epoch] of epochs) {
        if (epoch.pending.delete(token) && !epoch.pending.size) {
          epoch.settled = undefined;
          if (mode === "command") {
            forgetSettledNamespace(coordinationKey, key, epoch);
          }
        }
      }
      finish();
    },
  };
}

export function capturePluginStateMutationSettlement(
  coordinationKey: string,
  scopes: readonly Namespace[],
): Promise<void> | undefined {
  const namespaces = sources.get(coordinationKey);
  return namespaces && earlierMutations(scopes.map((scope) => namespaces.get(namespaceKey(scope))));
}

export function invalidatePluginStateMutation(
  scope: Namespace & { env?: NodeJS.ProcessEnv },
): void {
  const source = captureOpenClawStateDatabaseReadAdmission(
    resolveOpenClawStateSqlitePath(scope.env ?? process.env),
  );
  const key = namespaceKey(scope);
  const epoch = sources.get(source.coordinationKey)?.get(key);
  if (epoch) {
    epoch.revision += 1;
    forgetSettledNamespace(source.coordinationKey, key, epoch);
  }
}

export function capturePluginStateEpochs(
  coordinationKey: string,
  scopes: readonly Namespace[],
  ownMutation?: object,
): () => void {
  const hasOtherMutation = (epoch: Epoch) =>
    epoch.pending.size > (ownMutation && epoch.pending.has(ownMutation) ? 1 : 0);
  const observations = scopes.map((scope) => {
    const epoch = namespaceEpoch(coordinationKey, namespaceKey(scope));
    return {
      epoch,
      revision: epoch.revision,
      pending: hasOtherMutation(epoch),
    };
  });
  return () => {
    for (const { epoch, revision, pending } of observations) {
      if (epoch.revision !== revision || pending || hasOtherMutation(epoch)) {
        throw new PluginStateOperationInvalidatedError();
      }
    }
  };
}
