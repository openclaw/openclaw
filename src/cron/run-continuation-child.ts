import { captureRuntimeConfigAsyncReader } from "../config/io.runtime.js";
import { getRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { readPreparedSessionEntryChange } from "../config/sessions/session-accessor.sqlite-entry-cache-publication.js";
import { listSessionChildEntriesReadOnly } from "../config/sessions/session-entry-children-read.js";
import { SessionAncestryChangedError } from "../config/sessions/session-registry-maintenance.js";
import type { SessionStoreTarget } from "../config/sessions/targets.js";
import {
  sessionChanges,
  sessionChangeScopeAffectsStoredRows,
} from "../sessions/session-row-changes.js";
import { withCronStoreInventory } from "./session-registry-maintenance.js";

type RunStore = SessionStoreTarget & { env: NodeJS.ProcessEnv };
type Run = { sessionKey: string; sessionId: string };

async function findOpenParents({ agentId, storePath, env }: RunStore, keys: readonly string[]) {
  const cfg = getRuntimeConfigSnapshot() ?? (await captureRuntimeConfigAsyncReader()());
  return withCronStoreInventory(
    { cfg, env, requireComplete: true },
    async ({ eligibleTargets: targets, incompleteInventory, deletedAgents, assertCurrent }) => {
      if (incompleteInventory || deletedAgents.has(agentId)) {
        return new Set(keys);
      }
      if (!targets.some((t) => t.agentId === agentId && t.storePath === storePath)) {
        targets.push({ agentId, storePath });
      }
      const parents = new Set<string>();
      for (const target of targets) {
        for (let offset = 0; offset < keys.length; offset += 32) {
          const batch = keys.slice(offset, offset + 32);
          const children = await listSessionChildEntriesReadOnly(
            { ...target, env, sessionKey: "", projection: "list" },
            batch,
          );
          assertCurrent();
          for (const { entry } of children) {
            if (
              entry.spawnedBy &&
              entry.archivedAt === undefined &&
              batch.includes(entry.spawnedBy)
            ) {
              parents.add(entry.spawnedBy);
            }
          }
        }
        if (parents.size === keys.length) {
          break;
        }
      }
      return parents;
    },
  );
}

async function prepareWorkerChecks(runs: Run[], resources: DisposableStack) {
  const checks = new Map<string, () => boolean>();
  if (!runs.length) {
    return checks;
  }
  // Retaining a worker-backed run would keep its machine allocated, so normal cleanup still applies.
  const { resolveSessionWorkerPlacementContext } =
    await import("../gateway/session-worker-placement-context.js");
  const store = resolveSessionWorkerPlacementContext().workerSessionPlacementService;
  const placements =
    runs.length > 1
      ? await store?.getManyAsync?.(runs.map((run) => run.sessionId)).catch(() => undefined)
      : undefined;
  for (const { sessionId, sessionKey } of runs) {
    if (placements && !placements.has(sessionId)) {
      continue;
    }
    const read = await store?.prepareSessionPlacement?.(sessionId).catch(() => undefined);
    if (!read) {
      continue;
    }
    resources.defer(() => read.release());
    try {
      await read.prepareRead();
    } catch {
      continue;
    }
    checks.set(sessionKey, () => {
      try {
        const placement = read.current();
        return Boolean(placement && placement.state !== "local" && placement.state !== "reclaimed");
      } catch {
        return false;
      }
    });
  }
  return checks;
}

export async function prepareCronRunChildGuard(store: RunStore, runs: Run[]) {
  using resources = new DisposableStack();
  const keys = runs.map((run) => run.sessionKey);
  const candidates = new Set(keys);
  const changed = new Set<string>();
  let invalidated = false;
  const unsubscribe = sessionChanges.subscribeFacts((change) => {
    if (invalidated || !sessionChangeScopeAffectsStoredRows(change)) {
      return;
    }
    if ("all" in change || change.factsInvalidated === true) {
      invalidated = true;
      return;
    }
    const kind = change.facts?.kind;
    if (kind === "entry" || kind === "replacement") {
      const entry = readPreparedSessionEntryChange(change, change.sessionKey)?.entry;
      if (!entry) {
        invalidated = true;
      } else if (entry.spawnedBy && candidates.has(entry.spawnedBy)) {
        changed.add(entry.spawnedBy);
      }
    }
  });
  resources.defer(unsubscribe);
  const parents = await findOpenParents(store, keys).catch(() => candidates);
  const hasChild = (key: string) => invalidated || changed.has(key) || parents.has(key);
  const workers = await prepareWorkerChecks(
    runs.filter((run) => hasChild(run.sessionKey)),
    resources,
  );
  const retained = resources.move();
  return {
    preserve: (key: string) => hasChild(key) && !workers.get(key)?.(),
    [Symbol.dispose]: () => retained.dispose(),
  };
}

export async function guardCronRunChild(
  run: RunStore & Run,
  remove: (check: () => void) => Promise<void>,
) {
  using guard = await prepareCronRunChildGuard(run, [run]);
  if (!guard.preserve(run.sessionKey)) {
    await remove(() => {
      if (guard.preserve(run.sessionKey)) {
        throw new SessionAncestryChangedError();
      }
    });
  }
}
