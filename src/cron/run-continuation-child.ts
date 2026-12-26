import { getRuntimeConfig } from "../config/config.js";
import { readPreparedSessionEntryChange } from "../config/sessions/session-accessor.sqlite-entry-cache-publication.js";
import { listSessionChildEntriesReadOnly } from "../config/sessions/session-entry-children-read.js";
import { SessionAncestryChangedError } from "../config/sessions/session-registry-maintenance.js";
import type { SessionStoreTarget } from "../config/sessions/targets.js";
import {
  sessionChanges,
  sessionChangeScopeAffectsStoredRows,
} from "../sessions/session-row-changes.js";
import { withCronStoreInventory } from "./session-registry-maintenance.js";

type Run = SessionStoreTarget & { sessionKey: string; sessionId: string; env: NodeJS.ProcessEnv };

async function mayHaveOpenChild({ agentId, storePath, sessionKey, env }: Run) {
  return withCronStoreInventory(
    { cfg: getRuntimeConfig(), env, requireComplete: true },
    async ({ eligibleTargets: targets, incompleteInventory, deletedAgents, assertCurrent }) => {
      if (incompleteInventory || deletedAgents.has(agentId)) {
        return true;
      }
      if (!targets.some((t) => t.agentId === agentId && t.storePath === storePath)) {
        targets.push({ agentId, storePath });
      }
      for (const target of targets) {
        const children = await listSessionChildEntriesReadOnly({
          ...target,
          env,
          sessionKey,
          projection: "list",
        });
        assertCurrent();
        if (
          children.some(
            ({ entry }) => entry.spawnedBy === sessionKey && entry.archivedAt === undefined,
          )
        ) {
          return true;
        }
      }
      return false;
    },
  );
}

export async function guardCronRunChild(run: Run, remove: (check: () => void) => Promise<void>) {
  let changed = false;
  const unsubscribe = sessionChanges.subscribeFacts((change) => {
    if (changed || !sessionChangeScopeAffectsStoredRows(change)) {
      return;
    }
    if ("all" in change || change.factsInvalidated === true) {
      changed = true;
      return;
    }
    const kind = change.facts?.kind;
    if (kind === "entry" || kind === "replacement") {
      const entry = readPreparedSessionEntryChange(change, change.sessionKey)?.entry;
      changed = !entry || entry.spawnedBy === run.sessionKey;
    }
  });
  try {
    const keep = await mayHaveOpenChild(run).catch(() => true);
    if (keep || changed) {
      // Retaining a worker-backed run would keep its machine allocated, so normal cleanup still applies.
      const { resolveSessionWorkerPlacementContext } =
        await import("../gateway/session-worker-placement-context.js");
      const store = resolveSessionWorkerPlacementContext().workerSessionPlacementService;
      const read = await store?.prepareSessionPlacement?.(run.sessionId);
      if (!read) {
        return;
      }
      try {
        await read.prepareRead();
        const hasWorker = () => {
          try {
            const placement = read.current();
            return placement && placement.state !== "local" && placement.state !== "reclaimed";
          } catch {
            return false;
          }
        };
        if (hasWorker()) {
          await remove(() => {
            if (!hasWorker()) {
              throw new SessionAncestryChangedError();
            }
          });
        }
      } finally {
        read.release();
      }
      return;
    }
    await remove(() => {
      if (changed) {
        throw new SessionAncestryChangedError();
      }
    });
  } finally {
    unsubscribe();
  }
}
