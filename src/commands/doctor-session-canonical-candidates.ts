import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { listAgentIds } from "../agents/agent-scope-config.js";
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
      // Only Doctor moves a removed default-agent head into its recorded store owner.
      preserveQualifiedAddress: !repairLegacyMainHead,
    });
  };
  const inventory = stores.flatMap((target) =>
    listCanonicalSessionRepairFacts({
      agentId: target.agentId,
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
        // Cycles keep the repeated row's key; caching that choice would change later roots.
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
    // Resolve each acyclic suffix once, without consuming stack per owner link.
    for (const visited of seen) {
      resolved.set(visited, canonicalKey);
    }
    return canonicalKey;
  };
  const canonicalKeysByStoredKey = new Map<string, Set<string>>();
  for (const item of inventory) {
    item.canonicalKey = resolveCanonicalKey(item);
    const ownerAgentId = parseAgentSessionKey(item.storedKey)?.agentId ?? item.target.agentId;
    // Never synthesize folded aliases from a canonical row: the lowercase peer may be a
    // distinct case-sensitive session whose row was pruned. Only inventoried keys are proof.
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
    sqlitePath: resolveTargetSqlitePath({ agentId, storePath }),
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
  // Keep only delivery-proven legacy spellings. The shared placement must independently
  // match the same agent, current session ID and folded key before Doctor changes it.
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
