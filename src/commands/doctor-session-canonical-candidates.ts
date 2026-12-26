import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { listAgentIds } from "../agents/agent-scope-config.js";
import { reserveRecoveryKeys } from "../config/sessions/legacy-main-session-key-scan.js";
import { resolveAgentMainSessionKey } from "../config/sessions/main-session.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import {
  listCanonicalSessionRepairFacts,
  type CanonicalSessionRepairFact,
} from "../config/sessions/session-accessor.js";
import { resolveDeliveryProvenCanonicalSessionKey } from "../config/sessions/store-entry.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  resolveSessionStoreAgentId,
  resolveStoredSessionKeyForAgentStore,
} from "../gateway/session-store-key.js";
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
  canonicalAgentId: string;
  lineageRepairRequired: boolean;
  recoveryMove?: string;
  keyOnlyMoves?: string[];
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
  deferredKeys?: ReadonlySet<string>;
};

export const CANONICAL_SESSION_REPAIR_BATCH_GROUP_LIMIT = 64;

export const recoveryKeyPattern = /^agent:([^:]+):legacy-main-conflict-[0-9]+$/u;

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
  const moved = new Map<CanonicalSessionRepairFact, string>();
  const deferred = new Set(params.deferredKeys);
  if (params.deferredKeys?.size) {
    for (const item of inventory) {
      if (params.deferredKeys.has(item.sessionKey)) {
        deferred.add(item.canonicalKey);
      }
    }
  }
  const claims = groupRecords(recovery, (item) => item.canonicalKey);
  const bySessionId = groupRecords(recovery, (item) => item.inventoryFact.currentSessionId);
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
    // Never rehome a shared window or write through another pending rename.
    const generations = new Map<string, string>();
    for (const { inventoryFact } of items) {
      const current = inventoryFact.currentSessionId!;
      for (const id of inventoryFact.recoveryGenerationIds ?? [current]) {
        const existing = generations.get(id);
        if (existing && existing !== current) {
          deferred.add(key);
        }
        generations.set(id, current);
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
      const previous = bySessionId
        .get(id)!
        .filter(
          (item) =>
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
        deferred.add(key);
        deferred.add(replacement);
        continue;
      }
      if (!replacement) {
        do {
          replacement = `agent:${destination.agentId}:legacy-main-conflict-${index++}`;
        } while (reserved.has(replacement));
      }
      reserved.add(replacement);
      for (const item of group) {
        item.canonicalKey = replacement;
        moved.set(item.inventoryFact, key);
      }
    }
  }
  return { moved, deferred };
}

function collectCanonicalSessionCandidateFacts(
  params: RepairContext,
  stores: readonly ExistingAgentDatabaseTarget[],
) {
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
  const { moved, deferred } = separateRecoverySessions(params, stores, inventory);
  // The parent rename may already have committed in a different database.
  // Rebuild this index on every pass, including after an interrupted repair.
  const recoveryKeysByIdentity = new Map<string, Set<string>>();
  for (const item of inventory) {
    const recoveryOwner = recoveryKeyPattern.exec(item.canonicalKey)?.[1];
    if (recoveryOwner && item.inventoryFact.currentSessionId) {
      for (const id of item.inventoryFact.recoveryGenerationIds ?? [
        item.inventoryFact.currentSessionId,
      ]) {
        for (const scope of [recoveryOwner, item.storedKey]) {
          const identity = `${scope}\0${id}`;
          const keys = recoveryKeysByIdentity.get(identity) ?? new Set<string>();
          keys.add(item.canonicalKey);
          recoveryKeysByIdentity.set(identity, keys);
        }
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
  const candidates = inventory.map(
    ({ canonicalKey, canonicalOwnerSessionKey, inventoryFact, sessionKey, target }) => {
      const canonicalAgentId =
        canonicalKey === "global" || canonicalKey === "unknown"
          ? target.agentId
          : resolveSessionStoreAgentId(params.cfg, canonicalKey);
      let keyOnlyMoves: string[] | undefined;
      const canonicalizeLineageKey = (value: string | undefined, id?: string) => {
        if (!value) {
          return undefined;
        }
        const storedKey = resolveStoredKey(canonicalAgentId, value);
        const resolvedLink = (key: string) => {
          if (!id && moved.size && key !== storedKey) {
            (keyOnlyMoves ??= []).push(key);
          }
          return key;
        };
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
            return resolvedLink(exact.canonicalKey);
          }
        }
        const ownerAgentId = parseAgentSessionKey(storedKey)?.agentId ?? canonicalAgentId;
        for (const sqlitePath of [target.sqlitePath, "*"]) {
          for (const key of [value, storedKey]) {
            const mapped = canonicalKeysByStoredKey.get(`${sqlitePath}\0${ownerAgentId}\0${key}`);
            if (mapped?.size === 1) {
              return resolvedLink([...mapped][0]!);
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
        spawningSessionId(inventoryFact),
      );
      const forkSourceSessionKey = canonicalizeLineageKey(
        inventoryFact.forkSourceSessionKey,
        inventoryFact.forkSourceSessionId,
      );
      return Object.assign(
        {
          agentId: target.agentId,
          canonicalAgentId,
          canonicalKey,
          inventoryFact,
          recoveryMove: moved.get(inventoryFact),
          keyOnlyMoves,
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
  return { candidates, deferred };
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

function spawningSessionId(fact: CanonicalSessionRepairFact) {
  return (
    fact.spawnedBySessionId ??
    (!fact.parentSessionKey || fact.parentSessionKey === fact.spawnedBy
      ? fact.parentSessionId
      : undefined)
  );
}

function lineageKeys(item: CanonicalSessionCandidateFact) {
  return [
    item.normalizedParentSessionKey,
    item.normalizedSpawnedBy,
    item.normalizedForkSourceSessionKey,
  ].filter((key): key is string => Boolean(key));
}

function scopedKey(key: string, agentId: string) {
  return key === "global" || key === "unknown" ? `${key}\0${agentId}` : key;
}

function groupByOwner(item: CanonicalSessionCandidateFact) {
  return scopedKey(item.canonicalKey, item.agentId);
}

// A child cannot move away from a deferred parent, and may itself be a
// parent. Walk the reverse links once, including cycles and out-of-order rows.
function blockedLineage(candidates: CanonicalSessionCandidateFact[], deferred: Set<string>) {
  if (!deferred.size) {
    return deferred;
  }
  const children = new Map<string, string[]>();
  for (const row of candidates) {
    for (const key of lineageKeys(row)) {
      const parent = scopedKey(key, row.canonicalAgentId);
      const linked = children.get(parent) ?? [];
      linked.push(groupByOwner(row));
      children.set(parent, linked);
    }
  }
  const blocked = new Set(deferred);
  for (const key of blocked) {
    for (const child of children.get(key) ?? []) {
      blocked.add(child);
    }
  }
  return blocked;
}

// References with generation IDs can be recovered on the next inventory pass.
// Key-only references must move in the same source transaction as the parent.
function planRecoveryBatch(candidates: CanonicalSessionCandidateFact[], deferred: Set<string>) {
  const moves = candidates.filter((item) => item.recoveryMove);
  const preparation: CanonicalSessionCandidateFact[] = [];
  if (!moves.length) {
    return preparation;
  }
  const allocations = groupRecords(moves, (item) => item.canonicalKey);
  const links = new Map<string, Set<CanonicalSessionCandidateFact>>();
  const byRow = new Map<CanonicalSessionCandidateFact, string[]>();
  for (const item of candidates) {
    const keys = allocations.has(item.canonicalKey) ? [item.canonicalKey] : [];
    for (const key of item.keyOnlyMoves ?? []) {
      const parents = allocations.get(key);
      if (!parents) {
        continue;
      }
      keys.push(key);
      const unsafeInPlaceWrite = !item.recoveryMove && item.sessionKey !== item.sessionKey.trim();
      if (unsafeInPlaceWrite || !parents.some((parent) => parent.sqlitePath === item.sqlitePath)) {
        deferred.add(key);
      }
    }
    if (item.recoveryMove) {
      keys.push(item.recoveryMove);
    }
    if (!keys.length) {
      continue;
    }
    byRow.set(item, keys);
    for (const key of keys) {
      const linked = links.get(key) ?? new Set();
      linked.add(item);
      links.set(key, linked);
    }
  }

  const visited = new Set<string>();
  const blocked = blockedLineage(candidates, deferred);
  for (const move of moves) {
    if (visited.has(move.canonicalKey)) {
      continue;
    }
    const keys = new Set([move.canonicalKey]);
    const family = new Set<CanonicalSessionCandidateFact>();
    for (const key of keys) {
      visited.add(key);
      for (const row of links.get(key) ?? []) {
        if (!family.has(row)) {
          family.add(row);
          for (const other of byRow.get(row)!) {
            keys.add(other);
          }
        }
      }
    }
    const sources = groupRecords([...family], (row) => row.sqlitePath);
    for (const [path, rows] of sources) {
      if (!rows.some((row) => row.recoveryMove)) {
        sources.delete(path);
      }
    }
    if (
      [...keys].some((k) => deferred.has(k)) ||
      [...family].some((row) => blocked.has(groupByOwner(row))) ||
      [...sources.values()].some((rows) => rows.length > CANONICAL_SESSION_REPAIR_BATCH_GROUP_LIMIT)
    ) {
      for (const key of keys) {
        deferred.add(key);
      }
      continue;
    }
    const source = preparation[0]?.sqlitePath ?? move.sqlitePath;
    const rows = sources.get(source);
    if (!rows || preparation.length + rows.length > CANONICAL_SESSION_REPAIR_BATCH_GROUP_LIMIT) {
      continue;
    }
    preparation.push(...rows);
  }
  const committing = new Set(
    preparation.filter((row) => row.recoveryMove).map((row) => row.canonicalKey),
  );
  const preparedKey = (key: string | undefined, original: string | undefined) =>
    key && (deferred.has(key) || (allocations.has(key) && !committing.has(key))) ? original : key;
  return preparation.map((row) =>
    Object.assign({}, row, {
      canonicalKey: allocations.has(row.canonicalKey) ? row.canonicalKey : row.sessionKey,
      normalizedParentSessionKey: preparedKey(
        row.normalizedParentSessionKey,
        row.inventoryFact.parentSessionKey,
      ),
      normalizedSpawnedBy: preparedKey(row.normalizedSpawnedBy, row.inventoryFact.spawnedBy),
      normalizedForkSourceSessionKey: preparedKey(
        row.normalizedForkSourceSessionKey,
        row.inventoryFact.forkSourceSessionKey,
      ),
    }),
  );
}

export type CanonicalPlacementKey = { agentId: string; foldedKey: string; canonicalKey: string };

export function collectCanonicalSessionRepairPlan(
  params: RepairContext,
  stores: readonly ExistingAgentDatabaseTarget[],
) {
  const { candidates, deferred } = collectCanonicalSessionCandidateFacts(params, stores);
  const preparation = planRecoveryBatch(candidates, deferred);
  const deferredRecoveryGroups = new Set(
    candidates
      .filter((item) => deferred.has(groupByOwner(item)))
      .map((item) => item.recoveryMove ?? groupByOwner(item)),
  ).size;
  const isSameDatabasePath = createOpenClawAgentDatabasePathMatcher();
  const byCanonicalKey = groupRecords(candidates, groupByOwner);
  const blocked = blockedLineage(candidates, deferred);
  const placementKeys = new Map<string, CanonicalPlacementKey | null>();
  const groups: CanonicalSessionRepairGroup[] = [...byCanonicalKey].flatMap(([groupKey, group]) => {
    if (blocked.has(groupKey)) {
      return [];
    }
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
  return { groups, placementKeys, preparation, deferredRecoveryGroups };
}
