// Maintenance preserve providers protect runtime-owned sessions from pruning/capping.
import { iterateProjectedAgentRunSessionKeys } from "../../infra/agent-run-projection.js";
import { buildProjectedAgentRunIndex } from "../../infra/agent-run-registry.js";
import type { RetainedWorkerTransactionAdmission } from "../../infra/sqlite-worker-operation-settlement.js";
import {
  collectSessionControllerTargets,
  collectSessionMutationIdentities,
} from "../../sessions/session-controller.lifecycle.js";
import { prepareUnfinishedGitHubPublicationKeys } from "../../state/github-publication-session-lifecycles.js";
import { resolveExplicitIncognitoAgentSqliteTarget } from "../../state/openclaw-agent-db.paths.js";
import { preparePersonalSessionPins } from "../../state/user-preferences-session-pins.js";
import { SqliteSessionMutationConflictError } from "./session-mutation-conflict-error.js";
import {
  addSessionMaintenancePreserveKeys,
  collectSessionWorkAdmissionKeysFromSnapshot,
  resolveSessionMaintenancePreserveKeys,
} from "./store-maintenance-preserve-snapshot.js";
import type { SessionMaintenancePreservationSnapshot } from "./store-maintenance-preserve-snapshot.types.js";
import type { SessionEntry } from "./types.js";

type PreparedSessionMaintenancePreserveKeys = {
  capture(): Iterable<string> | undefined;
  /** True while the provider cannot yet name every key it protects. */
  isPending?(): boolean;
  refreshCandidates?(sessionKeys: readonly string[]): Iterable<string> | undefined;
  /** Release prepared source custody; this must not throw. */
  dispose(): void;
};

type PrepareSessionMaintenancePreserveKeys = (options: {
  native?: boolean;
  /** The maintained store's state environment; undefined is the process's own. */
  env?: NodeJS.ProcessEnv;
  /** The maintained store is an incognito memory store, which owns no durable state. */
  memory: boolean;
}) => Promise<PreparedSessionMaintenancePreserveKeys>;

export type PreparedSessionMaintenancePreservation = {
  capture(
    this: void,
    operation?: RetainedWorkerTransactionAdmission,
  ): SessionMaintenancePreservationSnapshot;
  refreshCandidates(
    this: void,
    sessionKeys: readonly string[],
  ): SessionMaintenancePreservationSnapshot;
  dispose(this: void): void;
};

const preserveKeysProviders = new Set<{ prepare: PrepareSessionMaintenancePreserveKeys }>();

/** Registers a provider for session maintenance preserve keys. */
export function registerSessionMaintenancePreserveKeysProvider(
  prepare: PrepareSessionMaintenancePreserveKeys,
): () => void {
  const registration = { prepare };
  preserveKeysProviders.add(registration);
  return () => {
    preserveKeysProviders.delete(registration);
  };
}

// Read durable receipts for both Gateway maintenance and offline sessions cleanup.
registerSessionMaintenancePreserveKeysProvider(async ({ env }) => {
  const publication = await prepareUnfinishedGitHubPublicationKeys(env);
  return {
    capture() {
      if (!publication.isCurrent()) {
        throw new SqliteSessionMutationConflictError("unfinished GitHub publications changed");
      }
      return publication.sessionKeys;
    },
    dispose() {},
  };
});

/** Resolves store keys owned by active work, including aliases sharing a backing session id. */
export function collectActiveSessionWorkAdmissionKeys(params: {
  storePath: string;
  store: Record<string, SessionEntry>;
}): Set<string> | undefined {
  const keys = collectSessionWorkAdmissionKeysFromSnapshot(params.store, [
    ...(collectSessionControllerTargets(undefined, params.storePath).get(params.storePath) ?? []),
  ]);
  return keys.size > 0 ? keys : undefined;
}

/** Prepare storage-backed providers before workers acquire their transaction permit. */
export async function prepareSessionMaintenancePreservation(
  storePath: string,
  options: {
    native?: boolean;
    env?: NodeJS.ProcessEnv;
    /**
     * Refuse pins changed while providers prepare. Agent deletion retries once on that
     * refusal; automatic maintenance must not be refused, so it never sets this.
     */
    refusePinChangesDuringPreparation?: true;
  } = {},
  storePaths: Iterable<string> = [storePath],
): Promise<PreparedSessionMaintenancePreservation> {
  const target = resolveExplicitIncognitoAgentSqliteTarget(storePath, { env: options.env });
  // Pins and providers read the maintained store's state, never the process's ambient root.
  const store = {
    native: options.native,
    env: target?.env ?? options.env,
    memory: target !== undefined,
  };
  const pinsBeforeProviders = options.refusePinChangesDuringPreparation
    ? await preparePersonalSessionPins({ env: store.env })
    : undefined;
  const registrations = [...preserveKeysProviders];
  const prepared: PreparedSessionMaintenancePreserveKeys[] = [];
  let disposed = false;
  const dispose = () => {
    if (disposed) {
      return;
    }
    disposed = true;
    for (const facts of prepared.toReversed()) {
      facts.dispose();
    }
  };
  const assertProvidersCurrent = () => {
    if (disposed) {
      throw new Error("Session maintenance preparation was released");
    }
    if (
      preserveKeysProviders.size !== registrations.length ||
      registrations.some((registration) => !preserveKeysProviders.has(registration))
    ) {
      throw new SqliteSessionMutationConflictError("session maintenance");
    }
  };
  try {
    for (const registration of registrations) {
      prepared.push(await registration.prepare(store));
      assertProvidersCurrent();
    }
    if (pinsBeforeProviders && !pinsBeforeProviders.isCurrent()) {
      throw new SqliteSessionMutationConflictError("personal session pins changed");
    }
    // Providers may wait on storage; read pins last so that wait cannot outdate the snapshot.
    const personalPins = await preparePersonalSessionPins({ env: store.env });
    const capture = (
      sessionKeys?: readonly string[],
      operation?: RetainedWorkerTransactionAdmission,
    ): SessionMaintenancePreservationSnapshot => {
      assertProvidersCurrent();
      if (!personalPins.isCurrent()) {
        throw new SqliteSessionMutationConflictError("personal session pins changed");
      }
      if (operation) {
        personalPins.retainOperation(operation);
      }
      const keys = new Set<string>(personalPins.sessionKeys);
      let archivingDeferred = false;
      addSessionMaintenancePreserveKeys(
        keys,
        iterateProjectedAgentRunSessionKeys(buildProjectedAgentRunIndex()),
      );
      for (const facts of prepared) {
        archivingDeferred ||= facts.isPending?.() === true;
        const values =
          sessionKeys !== undefined && facts.refreshCandidates
            ? facts.refreshCandidates(sessionKeys)
            : facts.capture();
        addSessionMaintenancePreserveKeys(keys, values);
      }
      assertProvidersCurrent();
      const work = new Set<string>();
      const lifecycle = new Set<string>();
      for (const scope of storePaths) {
        for (const id of collectSessionControllerTargets(undefined, scope).get(scope) ?? []) {
          work.add(id);
        }
        for (const id of collectSessionMutationIdentities(scope)) {
          lifecycle.add(id);
        }
      }
      return {
        providerKeys: [...keys].toSorted(),
        workIdentities: [...work].toSorted(),
        lifecycleIdentities: [...lifecycle].toSorted(),
        ...(archivingDeferred ? { archivingDeferred: true as const } : {}),
      };
    };
    return {
      dispose,
      capture: (operation) => capture(undefined, operation),
      refreshCandidates: capture,
    };
  } catch (error) {
    dispose();
    throw error;
  }
}

/** Collects runtime, active-work, and lifecycle keys protected from automatic maintenance. */
export async function collectSessionMaintenancePreserveKeysForStore(params: {
  storePath: string;
  store: Record<string, SessionEntry>;
  baseKeys?: Iterable<string | undefined>;
}): Promise<{ keys: Set<string> | undefined; deferArchiving: boolean }> {
  const prepared = await prepareSessionMaintenancePreservation(params.storePath);
  try {
    const snapshot = prepared.capture();
    const keys = resolveSessionMaintenancePreserveKeys({ ...params, snapshot });
    return {
      keys: keys.size > 0 ? keys : undefined,
      deferArchiving: snapshot.archivingDeferred === true,
    };
  } finally {
    prepared.dispose();
  }
}
