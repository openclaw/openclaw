import { getRuntimeConfig } from "../config/config.js";
import { readPreparedSessionEntryChange } from "../config/sessions/session-accessor.sqlite-entry-cache-publication.js";
import { listSessionChildEntriesReadOnly } from "../config/sessions/session-entry-children-read.js";
import { SessionAncestryChangedError } from "../config/sessions/session-registry-maintenance.js";
import { resolveSqliteTargetFromSessionStorePath } from "../config/sessions/session-sqlite-target.js";
import { resolveAllAgentSessionStoreTargetsAsync } from "../config/sessions/targets-runtime.js";
import {
  resolveConfiguredAgentDatabaseTargets,
  type SessionStoreTarget,
} from "../config/sessions/targets.js";
import {
  sessionChanges,
  sessionChangeScopeAffectsStoredRows,
} from "../sessions/session-row-changes.js";
import {
  listAgentDatabaseAdmissionRefusals,
  readAgentDatabaseAdmissionRefusal,
} from "../state/agent-database-admission.js";
import { createRetainedAgentDatabaseMatcherFromSnapshot } from "../state/agent-deletion-discovery.js";
import { prepareAgentDatabaseDeletionSnapshotRead } from "../state/agent-deletion-journal.read.js";
import { OPENCLAW_AGENT_SCHEMA_VERSION } from "../state/openclaw-agent-db-contract.js";
import { listClosingAgentDatabaseTargets } from "../state/openclaw-agent-db-resources.js";

type Run = SessionStoreTarget & { sessionKey: string; sessionId: string; env: NodeJS.ProcessEnv };

async function mayHaveOpenChild({ agentId, storePath, sessionKey, env }: Run) {
  const cfg = getRuntimeConfig();
  return prepareAgentDatabaseDeletionSnapshotRead({ env }).withCurrentSnapshot(
    async (snapshot, assertCurrent) => {
      const closing = listClosingAgentDatabaseTargets();
      if (
        closing.hasGlobalFence ||
        closing.rootPaths.size ||
        closing.agentIds.size ||
        closing.paths.size ||
        listAgentDatabaseAdmissionRefusals({ env }).some((refusal) =>
          readAgentDatabaseAdmissionRefusal(refusal.agentId, { env }),
        )
      ) {
        return true;
      }
      const registeredDatabases =
        snapshot?.registeredAgentDatabases.filter(
          (row) => row.schemaVersion >= OPENCLAW_AGENT_SCHEMA_VERSION,
        ) ?? [];
      const deleted = new Set(snapshot?.deletedAgents.map((row) => row.agentId));
      if (deleted.has(agentId)) {
        return true;
      }
      const held = createRetainedAgentDatabaseMatcherFromSnapshot(
        env,
        () => resolveConfiguredAgentDatabaseTargets(cfg, { env, registeredDatabases }),
        snapshot,
      );
      const targets = await resolveAllAgentSessionStoreTargetsAsync(cfg, {
        env,
        registeredDatabases,
        excludeAgentIds: deleted,
        requireComplete: true,
        assertCurrent,
      });
      if (!targets.some((t) => t.agentId === agentId && t.storePath === storePath)) {
        targets.push({ agentId, storePath });
      }
      for (const target of targets) {
        const database = resolveSqliteTargetFromSessionStorePath(target.storePath, {
          agentId: target.agentId,
          env,
          registeredDatabases,
        });
        if (held(database.path, target.agentId)) {
          return true;
        }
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
