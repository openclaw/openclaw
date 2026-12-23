import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { listAgentIds } from "../agents/agent-scope-config.js";
import { reserveRecoveryKeys } from "../config/sessions/legacy-main-session-key-scan.js";
import { resolveAgentMainSessionKey } from "../config/sessions/main-session.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import {
  listCanonicalSessionRepairFacts,
  loadCanonicalSessionRepairEntries,
  type CanonicalSessionRepairFact,
} from "../config/sessions/session-accessor.js";
import { collectSessionStateIdsForEntry } from "../config/sessions/session-accessor.sqlite-references.js";
import { getSessionKysely } from "../config/sessions/session-accessor.sqlite-scope.js";
import { resolveDeliveryProvenCanonicalSessionKey } from "../config/sessions/store-entry.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  resolveSessionStoreAgentId,
  resolveStoredSessionKeyForAgentStore,
} from "../gateway/session-store-key.js";
import { executeSqliteQuerySync } from "../infra/kysely-sync.js";
import {
  resolveTargetSqlitePath,
  type ExistingAgentDatabaseTarget,
} from "../infra/session-sqlite-migration-readers.js";
import { groupPluginRecords as groupRecords } from "../plugins/record-groups.js";
import {
  DEFAULT_AGENT_ID,
  normalizeAgentId,
  normalizeMainKey,
  parseAgentSessionKey,
} from "../routing/session-key.js";
import { matrixDmThreadEventId } from "../sessions/session-key-utils.js";
import { withOpenClawAgentDatabaseReadOnly } from "../state/openclaw-agent-db-readonly.js";
import { createOpenClawAgentDatabasePathMatcher } from "../state/openclaw-agent-db.paths.js";

export type CanonicalSessionCandidate = {
  agentId: string;
  canonicalKey: string;
  entry: SessionEntry;
  expectedEntry: SessionEntry;
  ownerEvidenceOnly: boolean;
  sessionKey: string;
  sqlitePath: string;
  storePath: string;
} & (
  | { rawEntryJson: string; rawSnapshotRevision: number }
  | { rawEntryJson?: never; rawSnapshotRevision?: never }
);

export type CanonicalSessionCandidateFact = Omit<
  CanonicalSessionCandidate,
  "entry" | "expectedEntry" | "rawEntryJson" | "rawSnapshotRevision"
> & {
  inventoryFact: CanonicalSessionRepairFact;
  lineageRepairRequired: boolean;
  recoveryMove?: boolean;
  normalizedForkSourceSessionKey?: string;
  normalizedParentSessionKey?: string;
  normalizedSpawnedBy?: string;
};

type CanonicalSessionRepairGroup = {
  groupKey: string;
  candidates: CanonicalSessionCandidateFact[];
  removedRows: number;
};

type RepairContext = {
  cfg: OpenClawConfig;
  env: NodeJS.ProcessEnv;
};

const recoveryKeyPattern = /^agent:([^:]+):legacy-main-conflict-[0-9]+$/u;

function separateRecoverySessions(
  params: RepairContext,
  stores: readonly ExistingAgentDatabaseTarget[],
  inventory: {
    canonicalKey: string;
    sessionKey: string;
    inventoryFact: CanonicalSessionRepairFact;
    target: ExistingAgentDatabaseTarget;
  }[],
) {
  const recovery = inventory.filter(({ canonicalKey }) => recoveryKeyPattern.test(canonicalKey));
  let reserved: Set<string> | undefined;
  const sameFile = createOpenClawAgentDatabasePathMatcher();
  const moved = new Set<CanonicalSessionRepairFact>();
  const claims = groupRecords(recovery, (item) => item.canonicalKey);
  for (const [key, items] of claims) {
    const identities = groupRecords(items, (item) => item.inventoryFact.currentSessionId);
    if (identities.size < 2) {
      continue;
    }
    if (!reserved) {
      reserved = new Set(inventory.map((item) => item.canonicalKey));
      for (const store of stores) {
        const keys = reserved;
        withOpenClawAgentDatabaseReadOnly(
          (db) => reserveRecoveryKeys(db, store.agentId, keys, true),
          { agentId: store.agentId, env: params.env, path: store.sqlitePath },
        );
      }
    }
    // Keep the destination's identity on the original key, even if a newer
    // historical copy sorts first. Copies of the same session stay together.
    const destination = resolveCanonicalSessionDestination({ ...params, canonicalKey: key });
    const local = items.filter((item) => sameFile(item.target.sqlitePath, destination.sqlitePath));
    const primary = local.find((item) => item.sessionKey === key) ?? local[0] ?? items[0]!;
    // A previous generation can be referenced by two current entries. Never
    // rehome its transcript window to a different owner during a split.
    const generations = new Map<string, string>();
    for (const item of items) {
      const { agentId, storePath, sqlitePath } = item.target;
      const [row] = loadCanonicalSessionRepairEntries({ agentId, storePath, env: params.env }, [
        item.inventoryFact,
      ]);
      const ids = new Set(collectSessionStateIdsForEntry(row!.entry));
      withOpenClawAgentDatabaseReadOnly(
        (db) => {
          const windows = executeSqliteQuerySync(
            db.db,
            getSessionKysely(db.db)
              .selectFrom("session_windows")
              .select("session_id")
              .where("session_key", "=", item.sessionKey),
          ).rows;
          for (const window of windows) {
            ids.add(window.session_id);
          }
        },
        { agentId, path: sqlitePath, env: params.env },
      );
      for (const id of ids) {
        const existing = generations.get(id);
        if (existing && existing !== row!.entry.sessionId) {
          throw new Error(
            "Recovery sessions share transcript generations. Keep both database copies and resolve the shared history before retrying Doctor.",
          );
        }
        generations.set(id, row!.entry.sessionId);
      }
    }
    let index = 1;
    for (const group of identities.values()) {
      if (group.includes(primary)) {
        continue;
      }
      const id = group[0]!.inventoryFact.currentSessionId;
      // Another source may have committed the rename before a restart.
      // Only reuse an allocation if it cannot participate in a rename chain.
      const previous = recovery.filter(
        (item) =>
          item.inventoryFact.currentSessionId === id &&
          item.canonicalKey !== key &&
          item.canonicalKey.startsWith(`agent:${destination.agentId}:`),
      );
      let replacement =
        previous.find((item) => sameFile(item.target.sqlitePath, destination.sqlitePath))
          ?.canonicalKey ?? previous[0]?.canonicalKey;
      if (
        replacement &&
        claims.get(replacement)?.some((item) => item.inventoryFact.currentSessionId !== id)
      ) {
        throw new Error(
          "Cannot safely rename overlapping recovery keys. Keep both database copies and resolve the conflicting histories before retrying Doctor.",
        );
      }
      if (!replacement) {
        do {
          replacement = `agent:${destination.agentId}:legacy-main-conflict-${index++}`;
        } while (reserved.has(replacement));
      }
      reserved.add(replacement);
      for (const item of group) {
        item.canonicalKey = replacement;
        moved.add(item.inventoryFact);
      }
    }
  }
  return moved;
}

function collectCanonicalSessionCandidateFacts(
  params: RepairContext,
  stores: readonly ExistingAgentDatabaseTarget[],
): CanonicalSessionCandidateFact[] {
  const defaultAgentRemoved = !listAgentIds(params.cfg).includes(DEFAULT_AGENT_ID);
  const mainKey = normalizeMainKey(params.cfg.session?.mainKey);
  const resolveStoredKey = (agentId: string, sessionKey: string) => {
    const parsed = parseAgentSessionKey(sessionKey);
    const rest = normalizeLowercaseStringOrEmpty(parsed?.rest);
    const repairLegacyMainHead =
      defaultAgentRemoved &&
      parsed?.agentId === DEFAULT_AGENT_ID &&
      normalizeAgentId(agentId) !== DEFAULT_AGENT_ID &&
      (rest === "main" || rest === mainKey);
    return resolveStoredSessionKeyForAgentStore({
      cfg: params.cfg,
      agentId,
      sessionKey,
      preserveQualifiedAddress: !repairLegacyMainHead,
    });
  };
  const inventory = stores.flatMap((target) =>
    listCanonicalSessionRepairFacts({
      agentId: target.agentId,
      env: params.env,
      storePath: target.storePath,
    }).map((inventoryFact) => {
      const { canonicalOwnerSessionKey, sessionKey } = inventoryFact;
      const storedKey = resolveStoredKey(target.agentId, sessionKey);
      return {
        canonicalKey: storedKey
          ? resolveDeliveryProvenCanonicalSessionKey(storedKey, inventoryFact)
          : resolveAgentMainSessionKey({ cfg: params.cfg, agentId: target.agentId }),
        canonicalOwnerSessionKey,
        inventoryFact,
        sessionKey,
        storedKey,
        target,
      };
    }),
  );
  type CanonicalOwnerEvidenceItem = (typeof inventory)[number];
  const bySessionKey = new Map(
    inventory.map((item) => [`${item.target.sqlitePath}\0${item.sessionKey}`, item] as const),
  );
  const resolved = new Map<CanonicalOwnerEvidenceItem, string>();
  const resolveCanonicalKey = (item: CanonicalOwnerEvidenceItem): string => {
    const seen = new Set<CanonicalOwnerEvidenceItem>();
    let current = item;
    let canonicalKey: string;
    for (;;) {
      const cached = resolved.get(current);
      if (cached !== undefined) {
        canonicalKey = cached;
        break;
      }
      if (seen.has(current)) {
        return current.canonicalKey;
      }
      seen.add(current);
      const owner = current.canonicalOwnerSessionKey
        ? bySessionKey.get(`${current.target.sqlitePath}\0${current.canonicalOwnerSessionKey}`)
        : undefined;
      if (!owner) {
        canonicalKey = current.canonicalKey;
        break;
      }
      current = owner;
    }
    for (const visited of seen) {
      resolved.set(visited, canonicalKey);
    }
    return canonicalKey;
  };
  const canonicalKeysByStoredKey = new Map<string, Set<string>>();
  for (const item of inventory) {
    item.canonicalKey = resolveCanonicalKey(item);
  }
  const moved = separateRecoverySessions(params, stores, inventory);
  // The parent rename may already have committed in a different database.
  // Rebuild this index on every pass, including after an interrupted repair.
  const recoveryKeysByIdentity = new Map<string, Set<string>>();
  for (const item of inventory) {
    const recoveryOwner = recoveryKeyPattern.exec(item.canonicalKey)?.[1];
    if (recoveryOwner && item.inventoryFact.currentSessionId) {
      for (const scope of [recoveryOwner, item.storedKey]) {
        const identity = `${scope}\0${item.inventoryFact.currentSessionId}`;
        const keys = recoveryKeysByIdentity.get(identity) ?? new Set<string>();
        keys.add(item.canonicalKey);
        recoveryKeysByIdentity.set(identity, keys);
      }
    }
    const ownerAgentId = parseAgentSessionKey(item.storedKey)?.agentId ?? item.target.agentId;
    for (const key of [item.sessionKey, item.storedKey]) {
      for (const sqlitePath of [item.target.sqlitePath, "*"]) {
        const mappingKey = `${sqlitePath}\0${ownerAgentId}\0${key}`;
        const mapped = canonicalKeysByStoredKey.get(mappingKey) ?? new Set<string>();
        mapped.add(item.canonicalKey);
        canonicalKeysByStoredKey.set(mappingKey, mapped);
      }
    }
  }
  return inventory.map(
    ({ canonicalKey, canonicalOwnerSessionKey, inventoryFact, sessionKey, target }) => {
      const canonicalAgentId =
        canonicalKey === "global" || canonicalKey === "unknown"
          ? target.agentId
          : resolveSessionStoreAgentId(params.cfg, canonicalKey);
      const canonicalizeLineageKey = (value: string | undefined, id?: string) => {
        if (!value) {
          return undefined;
        }
        const storedKey = resolveStoredKey(canonicalAgentId, value);
        const recoveryOwner = storedKey && recoveryKeyPattern.exec(storedKey)?.[1];
        if (recoveryOwner && id) {
          const keys =
            recoveryKeysByIdentity.get(`${storedKey}\0${id}`) ??
            recoveryKeysByIdentity.get(`${recoveryOwner}\0${id}`);
          return keys?.size === 1 ? [...keys][0] : storedKey;
        }
        if (recoveryOwner && moved.size) {
          const exact = bySessionKey.get(`${target.sqlitePath}\0${value}`);
          if (exact) {
            return exact.canonicalKey;
          }
        }
        const ownerAgentId = parseAgentSessionKey(storedKey)?.agentId ?? canonicalAgentId;
        for (const sqlitePath of [target.sqlitePath, "*"]) {
          for (const key of [value, storedKey]) {
            const mapped = canonicalKeysByStoredKey.get(`${sqlitePath}\0${ownerAgentId}\0${key}`);
            if (mapped?.size === 1) {
              return [...mapped][0];
            }
          }
        }
        return storedKey;
      };
      const parentSessionKey = canonicalizeLineageKey(
        inventoryFact.parentSessionKey,
        inventoryFact.parentSessionId,
      );
      const spawnedBy = canonicalizeLineageKey(
        inventoryFact.spawnedBy,
        inventoryFact.spawnedBySessionId ??
          (!inventoryFact.parentSessionKey ||
          inventoryFact.parentSessionKey === inventoryFact.spawnedBy
            ? inventoryFact.parentSessionId
            : undefined),
      );
      const forkSourceSessionKey = canonicalizeLineageKey(
        inventoryFact.forkSourceSessionKey,
        inventoryFact.forkSourceSessionId,
      );
      return Object.assign(
        {
          agentId: target.agentId,
          canonicalKey,
          inventoryFact,
          recoveryMove: moved.has(inventoryFact),
          lineageRepairRequired:
            parentSessionKey !== inventoryFact.parentSessionKey ||
            spawnedBy !== inventoryFact.spawnedBy ||
            forkSourceSessionKey !== inventoryFact.forkSourceSessionKey,
          ownerEvidenceOnly: canonicalOwnerSessionKey !== undefined,
          sessionKey,
          sqlitePath: target.sqlitePath,
          storePath: target.storePath,
        },
        forkSourceSessionKey ? { normalizedForkSourceSessionKey: forkSourceSessionKey } : {},
        parentSessionKey ? { normalizedParentSessionKey: parentSessionKey } : {},
        spawnedBy ? { normalizedSpawnedBy: spawnedBy } : {},
      );
    },
  );
}

export function resolveCanonicalSessionDestination(params: {
  canonicalKey: string;
  cfg: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  sourceAgentId?: string;
}) {
  const agentId =
    params.canonicalKey === "global" || params.canonicalKey === "unknown"
      ? normalizeAgentId(
          params.sourceAgentId ?? resolveSessionStoreAgentId(params.cfg, params.canonicalKey),
        )
      : resolveSessionStoreAgentId(params.cfg, params.canonicalKey);
  const storePath = resolveSessionStorePathCore(params.cfg.session?.store, {
    agentId,
    env: params.env,
  });
  return {
    agentId,
    storePath,
    sqlitePath: resolveTargetSqlitePath({ agentId, storePath }, params.env),
  };
}

export type CanonicalPlacementKey = { agentId: string; foldedKey: string; canonicalKey: string };

export function collectCanonicalSessionRepairPlan(
  params: RepairContext,
  stores: readonly ExistingAgentDatabaseTarget[],
) {
  const candidates = collectCanonicalSessionCandidateFacts(params, stores);
  const isSameDatabasePath = createOpenClawAgentDatabasePathMatcher();
  const byCanonicalKey = groupRecords(candidates, (candidate) => {
    const sentinelOwner =
      candidate.canonicalKey === "global" || candidate.canonicalKey === "unknown"
        ? candidate.agentId
        : "";
    return `${candidate.canonicalKey}\0${sentinelOwner}`;
  });
  const placementKeys = new Map<string, CanonicalPlacementKey | null>();
  const groups: CanonicalSessionRepairGroup[] = [...byCanonicalKey].flatMap(([groupKey, group]) => {
    const first = group[0]!;
    const destination = resolveCanonicalSessionDestination({
      canonicalKey: first.canonicalKey,
      cfg: params.cfg,
      env: params.env,
      sourceAgentId: first.agentId,
    });
    const { agentId, canonicalKey, sessionKey, inventoryFact } = first;
    const id = inventoryFact.ownedSessionId;
    if (
      group.length === 1 &&
      id &&
      agentId === destination.agentId &&
      matrixDmThreadEventId(canonicalKey)
    ) {
      const foldedKey = canonicalKey.toLowerCase();
      if (
        canonicalKey !== foldedKey &&
        (sessionKey === canonicalKey || sessionKey === foldedKey) &&
        resolveDeliveryProvenCanonicalSessionKey(foldedKey, inventoryFact) === canonicalKey
      ) {
        placementKeys.set(id, placementKeys.has(id) ? null : { agentId, canonicalKey, foldedKey });
      }
    }
    const repairRequired =
      group.length > 1 ||
      group.some(
        (candidate) =>
          candidate.inventoryFact.rawCompareRequired ||
          candidate.lineageRepairRequired ||
          candidate.sessionKey !== candidate.canonicalKey ||
          !isSameDatabasePath(candidate.sqlitePath, destination.sqlitePath),
      );
    if (!repairRequired) {
      return [];
    }
    const canonicalRowSurvives = group.some(
      (candidate) =>
        isSameDatabasePath(candidate.sqlitePath, destination.sqlitePath) &&
        candidate.sessionKey === candidate.canonicalKey,
    );
    return [
      { groupKey, candidates: group, removedRows: group.length - (canonicalRowSurvives ? 1 : 0) },
    ];
  });
  // Commit a collision rename and local lineage references in the same source
  // transaction. A restart then sees the new key even before consolidation.
  const moves = candidates.filter((item) => item.recoveryMove);
  const source = moves[0]?.sqlitePath;
  const preparation: CanonicalSessionCandidateFact[] = [];
  if (source) {
    const allocated = new Set(
      moves.filter((item) => item.sqlitePath === source).map((item) => item.canonicalKey),
    );
    for (const item of candidates) {
      if (item.sqlitePath !== source) {
        continue;
      }
      // Include an existing same-ID copy in the ordinary metadata election.
      if (allocated.has(item.canonicalKey)) {
        preparation.push(item);
      } else if (
        item.lineageRepairRequired &&
        [
          item.normalizedParentSessionKey,
          item.normalizedSpawnedBy,
          item.normalizedForkSourceSessionKey,
        ].some((k) => k && allocated.has(k))
      ) {
        preparation.push({ ...item, canonicalKey: item.sessionKey });
      }
    }
  }
  return { groups, placementKeys, preparation };
}
