import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { listAgentIds } from "../agents/agent-scope-config.js";
import {
  readStoredRecoveryKeys,
  recoveryKeyIndex,
} from "../config/sessions/legacy-main-recovery-keys.js";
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
  resolveTargetSqliteOptions,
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
  env: NodeJS.ProcessEnv;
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
  normalizedForkSourceSessionKey?: string;
  normalizedParentSessionKey?: string;
  normalizedSpawnedBy?: string;
};

type CanonicalSessionRepairGroup = {
  groupKey: string;
  candidates: CanonicalSessionCandidateFact[];
  removedRows: number;
};

function collectCanonicalSessionCandidateFacts(
  params: { cfg: OpenClawConfig; env: NodeJS.ProcessEnv },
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
  separateSharedRecoveryKeys(params, stores, inventory);
  for (const item of inventory) {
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
      const canonicalizeLineageKey = (value: string | undefined) => {
        if (!value) {
          return undefined;
        }
        const storedKey = resolveStoredKey(canonicalAgentId, value);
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
      const parentSessionKey = canonicalizeLineageKey(inventoryFact.parentSessionKey);
      const spawnedBy = canonicalizeLineageKey(inventoryFact.spawnedBy);
      const forkSourceSessionKey = canonicalizeLineageKey(inventoryFact.forkSourceSessionKey);
      return Object.assign(
        {
          agentId: target.agentId,
          canonicalKey,
          env: params.env,
          inventoryFact,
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

function separateSharedRecoveryKeys(
  params: { cfg: OpenClawConfig; env: NodeJS.ProcessEnv },
  stores: readonly ExistingAgentDatabaseTarget[],
  inventory: ReadonlyArray<{
    canonicalKey: string;
    sessionKey: string;
    target: ExistingAgentDatabaseTarget;
  }>,
) {
  const claimsByKey = groupRecords(
    inventory.flatMap((item) => {
      const agentId = parseAgentSessionKey(item.canonicalKey)?.agentId;
      const index = agentId ? recoveryKeyIndex(item.canonicalKey, agentId) : undefined;
      return agentId && index !== undefined ? [{ agentId, index, item }] : [];
    }),
    ({ item }) => item.canonicalKey,
  );
  const isSameDatabasePath = createOpenClawAgentDatabasePathMatcher();
  const storedByAgent = new Map<string, ReturnType<typeof readRecoveryKeysFromStores>>();
  for (const [canonicalKey, claims] of claimsByKey) {
    const { agentId, index } = claims[0]!;
    const destination = resolveCanonicalSessionDestination({
      canonicalKey,
      cfg: params.cfg,
      env: params.env,
    });
    const stored =
      storedByAgent.get(agentId) ??
      readRecoveryKeysFromStores(
        params,
        stores.some((store) => isSameDatabasePath(store.sqlitePath, destination.sqlitePath))
          ? stores
          : [...stores, destination],
        agentId,
      );
    storedByAgent.set(agentId, stored);
    const held = stored.filter(
      (row) => row.index === index && isSameDatabasePath(row.sqlitePath, destination.sqlitePath),
    );
    const holderPath = held.length
      ? destination.sqlitePath
      : claims.map(({ item }) => item.target.sqlitePath).toSorted()[0]!;
    const sessionIdOf = (item: (typeof claims)[number]["item"]) =>
      stored.find(
        (row) =>
          row.stored === "node" &&
          row.key === item.sessionKey &&
          isSameDatabasePath(row.sqlitePath, item.target.sqlitePath),
      )?.sessionId;
    const holderNodes = held.filter((row) => row.stored === "node");
    const holderIds = new Set(
      held.length
        ? (holderNodes.length ? holderNodes : held).map((row) => row.sessionId)
        : claims
            .filter(({ item }) => isSameDatabasePath(item.target.sqlitePath, holderPath))
            .map(({ item }) => sessionIdOf(item)),
    );
    const moved = new Map<string | undefined, string>();
    for (const { item } of claims) {
      const sessionId = sessionIdOf(item);
      if (isSameDatabasePath(item.target.sqlitePath, holderPath) || holderIds.has(sessionId)) {
        continue;
      }
      let target = moved.get(sessionId);
      if (!target) {
        const reserved = new Set(stored.map((row) => row.index));
        let next = 1;
        while (reserved.has(next)) {
          next += 1;
        }
        target = `agent:${agentId}:legacy-main-conflict-${next}`;
        moved.set(sessionId, target);
        stored.push({
          index: next,
          key: target,
          sessionId: sessionId ?? "",
          sqlitePath: destination.sqlitePath,
          stored: "node",
        });
      }
      item.canonicalKey = target;
    }
  }
}

function readRecoveryKeysFromStores(
  params: { env: NodeJS.ProcessEnv },
  stores: readonly ExistingAgentDatabaseTarget[],
  agentId: string,
) {
  return stores.flatMap((target) => {
    const result = withOpenClawAgentDatabaseReadOnly(
      (database) => readStoredRecoveryKeys(database, agentId),
      resolveTargetSqliteOptions(target, params.env),
    );
    return result.found
      ? result.value.map((row) => Object.assign(row, { sqlitePath: target.sqlitePath }))
      : [];
  });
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
  params: { cfg: OpenClawConfig; env: NodeJS.ProcessEnv },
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
  return { groups, placementKeys };
}
