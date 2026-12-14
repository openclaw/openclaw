import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { listAgentIds, withAgentRosterFactsBatch } from "../agents/agent-scope-config.js";
import { applyGatewaySessionStoreAdmission } from "../config/sessions/combined-store-gateway.js";
import type { CombinedSessionStoreScopeTargets } from "../config/sessions/combined-store.types.js";
import { isInternalSessionEffectsKey } from "../config/sessions/internal-session-key.js";
import { sessionStoreLane } from "../config/sessions/session-transcript-worker-resources.js";
import { withSessionHistoryWorkerDatabases } from "../config/sessions/session-transcript-worker-runtime.js";
import { MAX_SESSION_ROW_FACTS_KEYS } from "../config/sessions/session-transcript-worker.types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { getPostgresPhysicalFactsForPath } from "../infra/database-engine/physical-facts.js";
import { recordSessionRowSelection } from "../infra/gateway-work-metrics.js";
import { getMainThreadTaskName } from "../infra/main-thread-stall.js";
import { getSqliteDatabaseAdmissionIdentityForPath } from "../infra/sqlite-database-admission.js";
import { resolveDatabasePathKey } from "../infra/sqlite-worker-identity.js";
import {
  isIncognitoSessionKey,
  normalizeAgentId,
  parseAgentSessionKey,
} from "../routing/session-key.js";
import type { SessionRowChange } from "../sessions/session-row-changes.js";
import { prepareOpenClawAgentDatabaseRegistrySnapshotRead } from "../state/openclaw-agent-db-registry-listing.js";
import { SessionRowFactsPending } from "./session-row-prepared-read.js";
import * as records from "./session-row-projection-record.js";
import { isSelectionRowInScope, selectUniqueSessionRow } from "./session-row-selection.js";

type SessionRowScopeTarget = Pick<records.Row, "agentId" | "storeTarget">;
type SessionRowScopeQuery = { agentId?: string; storePath?: string };
type SessionRowScope =
  | Pick<ReturnType<typeof prepareSessionRowScopes>, "physicalPaths">
  | undefined;

/** Discover current keys in SQLite, then prepare every physical competitor before federation. */
export async function readSessionRowLookup(
  selection:
    | { kind: "session-id-or-key"; sessionIdOrKey: string }
    | { kind: "label"; label: string },
  owner: {
    agentId?: string;
    env: NodeJS.ProcessEnv;
    stores: ReadonlyMap<string, records.SessionRowStore>;
    paths: ReadonlyMap<string, number>;
    matching: (query: { key: string }) => records.Row[];
  },
): Promise<records.Lookup[]> {
  const stores = [...owner.stores.values()].filter((store) =>
    owner.paths.has(store.target.storePath),
  );
  return withSessionHistoryWorkerDatabases(
    stores.map((store) => ({ ...store.target, path: store.filename, env: owner.env })),
    async (readers) => {
      const keys = new Set<string>();
      for (const [index, store] of stores.entries()) {
        if (typeof store.identity !== "string") {
          throw new Error("Session lookup requires an admitted durable store");
        }
        const result = await readers[index]!.readExactEntries({
          selection,
          projection: "list",
          env: owner.env,
          expectedIdentity: {
            key: `file:${store.identity}`,
            canonicalPath: store.filename,
            birthtime: store.birthtime,
          },
        });
        for (const entry of result.entries) {
          keys.add(entry.sessionKey);
        }
      }
      for (const reader of readers) {
        reader.assertCurrent();
      }
      return [...keys].flatMap((key) =>
        owner
          .matching({ key })
          .flatMap((row) =>
            owner.paths.has(row.storeTarget.storePath) &&
            (!owner.agentId || row.agentId === owner.agentId)
              ? [{ key, agentId: row.agentId, storePath: row.storeTarget.storePath }]
              : [],
          ),
      );
    },
    sessionStoreLane,
  );
}

/** Keyed publications select resident identities and admit only their named destination. */
export function visitSessionRowPublicationTargets(
  change: Extract<SessionRowChange, { sessionKey: string }>,
  owner: {
    matching: (query: records.Query, kind?: string) => records.Row[];
    scope: SessionRowScope;
    stores: ReadonlyMap<string, records.SessionRowStore>;
    publish: (row: records.Row) => void;
  },
) {
  const query = { ...change, key: change.sessionKey };
  const exact = owner.matching(query);
  for (const previous of new Set(
    change.factsInvalidated === "category" ? exact : [...exact, ...owner.matching(query, "id")],
  )) {
    owner.publish(previous);
  }
  if (
    exact.length ||
    isInternalSessionEffectsKey(change.sessionKey) ||
    isIncognitoSessionKey(change.sessionKey)
  ) {
    return;
  }
  const paths = resolveSessionRowScopePaths(change, owner.scope);
  for (const source of owner.stores.values()) {
    const agentId = parseAgentSessionKey(change.sessionKey)?.agentId ?? source.agentId;
    const row = records.create({
      key: change.sessionKey,
      agentId,
      storeTarget: source.target,
    });
    if (
      matchesSessionRowScope(row, change, paths) &&
      (change.storePath || agentId === source.agentId)
    ) {
      owner.publish(row);
    }
  }
}

/** Witness repeated registrations without replacing the topology owner's discovery snapshot. */
export function createSessionRowRegistryRead(owner: {
  env: NodeJS.ProcessEnv;
  stores: () => ReadonlyMap<string, records.SessionRowStore>;
  isActive: () => boolean;
  runAsOwner: <T>(run: () => T) => T;
}) {
  let ready: { stores: ReturnType<typeof owner.stores>; assertCurrent: () => void } | undefined;
  let pending: Promise<void> | undefined;
  return {
    prepare(): Promise<void> | undefined {
      if (!owner.isActive() || ready?.stores === owner.stores()) {
        return undefined;
      }
      pending ??= owner
        .runAsOwner(async () => {
          const stores = owner.stores();
          const captured = [...stores.values()];
          const registry = prepareOpenClawAgentDatabaseRegistrySnapshotRead(
            { env: owner.env, includeIncompatibleSchemaVersions: true },
            (mutation, entries) =>
              mutation.kind === "upsert" &&
              mutation.sources.every(
                (source) =>
                  entries?.some(
                    (entry) =>
                      entry.agentId === source.agentId &&
                      entry.schemaVersion === source.schemaVersion &&
                      (entry.path === source.path || entry.path === source.physicalPath),
                  ) &&
                  captured.some(
                    (store) =>
                      `file:${store.identity}` === source.identity &&
                      store.target.agentId === source.agentId,
                  ),
              ),
          );
          const { assertCurrent } = await registry.read();
          if (owner.isActive() && owner.stores() === stores) {
            ready = { stores, assertCurrent };
          }
        })
        .finally(() => {
          pending = undefined;
        });
      return pending;
    },
    isCurrent() {
      if (!owner.isActive() || !ready || ready.stores !== owner.stores()) {
        return false;
      }
      try {
        ready.assertCurrent();
        return true;
      } catch {
        return false;
      }
    },
    dispose() {
      ready = undefined;
    },
  };
}

/** Early publications retain literal paths until topology has prepared their aliases. */
function resolveSessionRowScopePaths(query: SessionRowScopeQuery, scope: SessionRowScope) {
  return query.storePath
    ? (scope?.physicalPaths(query.storePath, query.agentId) ?? [query.storePath])
    : undefined;
}

function matchesSessionRowScope(
  row: SessionRowScopeTarget,
  query: SessionRowScopeQuery,
  paths: readonly string[] | undefined,
  logicalOwnerOnly = false,
) {
  return (
    (!query.agentId ||
      row.agentId === query.agentId ||
      (!logicalOwnerOnly && row.storeTarget.agentId === query.agentId)) &&
    (!paths || paths.includes(row.storeTarget.storePath))
  );
}

export function selectMatchingSessionRows<T extends SessionRowScopeTarget>(
  params: {
    rows: ReadonlyMap<string, T>;
    indexes: {
      byKey: ReadonlyMap<string, ReadonlySet<string>>;
      byStore: ReadonlyMap<string, ReadonlySet<string>>;
      byAgent: ReadonlyMap<string, ReadonlySet<string>>;
    };
    scope: SessionRowScope;
  },
  query: SessionRowScopeQuery & { key?: string },
  kind = "key",
) {
  const {
    rows,
    indexes: { byKey, byStore, byAgent },
    scope,
  } = params;
  const storePaths = resolveSessionRowScopePaths(query, scope);
  const candidates = query.key
    ? byKey.get(`${kind}:${query.key}`)
    : storePaths
      ? storePaths.length === 1
        ? byStore.get(storePaths[0]!)
        : new Set(storePaths.flatMap((storePath) => Array.from(byStore.get(storePath) ?? [])))
      : query.agentId
        ? byAgent.get(query.agentId)
        : rows;
  if (!candidates) {
    return [];
  }
  const selected: T[] = [];
  for (const id of candidates.keys()) {
    const row = rows.get(id);
    if (row !== undefined && matchesSessionRowScope(row, query, storePaths)) {
      selected.push(row);
    }
  }
  return selected;
}

/** Resolve query-specific federation once when the physical topology is published. */
export function prepareSessionRowScopes(
  cfg: OpenClawConfig,
  agentIds: Iterable<string>,
  residentPaths: ReadonlyMap<string, string>,
  prepared: CombinedSessionStoreScopeTargets,
) {
  const ownerAgentIds: ReadonlySet<string> = new Set(listAgentIds(cfg));
  const residentPath = (pathname: string) => residentPaths.get(pathname) ?? pathname;
  // Resident stores are keyed by canonical filename. Admission may name the same file
  // another way (a different case on a case-insensitive volume), so resolve each physical
  // target once here; row queries then compare the prepared strings only.
  const residentTargets = new Map<string, string>();
  const residentTarget = (pathname: string) => {
    let target = residentTargets.get(pathname);
    if (target === undefined) {
      target =
        residentPaths.get(pathname) ??
        residentPaths.get(resolveDatabasePathKey(pathname)) ??
        pathname;
      residentTargets.set(pathname, target);
    }
    return target;
  };
  const filenames = new Map([...residentPaths].map(([filename, locator]) => [locator, filename]));
  const admittedIdentity = (pathname: string) => {
    const identity = getSqliteDatabaseAdmissionIdentityForPath(pathname);
    if (!identity) {
      return undefined;
    }
    const postgres = getPostgresPhysicalFactsForPath(pathname);
    return JSON.stringify(
      postgres
        ? ["postgres", postgres.namespace, postgres.storeId]
        : ["sqlite", identity.key, identity.birthtime],
    );
  };
  const admittedPaths = new Map<string, string>();
  for (const [filename, locator] of residentPaths) {
    const identity = admittedIdentity(filename);
    if (identity) {
      admittedPaths.set(identity, locator);
    }
  }
  const aliases = new Map<string, Map<string, string>>();
  const capture = (options: { agentId?: string; configuredAgentsOnly?: boolean }) => {
    try {
      const key = options.agentId
        ? `agent:${options.agentId}`
        : options.configuredAgentsOnly
          ? "configured"
          : "all";
      const captured = prepared.get(key);
      if (captured instanceof Error) {
        return captured;
      }
      const resolved = applyGatewaySessionStoreAdmission(
        cfg,
        { ...options, includeIncognito: false },
        expectDefined(captured, "prepared scope topology"),
      );
      for (const [identity, physical] of resolved.physicalTargets) {
        const separator = identity.indexOf("\0");
        const agentId = identity.slice(0, separator);
        const locator = path.resolve(identity.slice(separator + 1));
        const owners = aliases.get(locator) ?? new Map<string, string>();
        owners.set(agentId, residentTarget(physical.storePath));
        aliases.set(locator, owners);
      }
      const paths = resolved.durableTargets.map((target) =>
        residentTarget(
          expectDefined(
            resolved.physicalTargets.get(`${target.agentId}\0${target.storePath}`),
            "physical source",
          ).storePath,
        ),
      );
      return {
        targets: resolved.durableTargets,
        paths: new Map(paths.map((pathname, index) => [pathname, index])),
        path: paths.length === 1 ? (filenames.get(paths[0]!) ?? paths[0]!) : "(multiple)",
        configuredAgentIds: resolved.configuredAgentIds,
        ownerAgentIds,
        agentId: resolved.requestedAgentId,
      };
    } catch (error) {
      return error instanceof Error ? error : new Error(String(error));
    }
  };
  const all = capture({});
  const configured = capture({ configuredAgentsOnly: true });
  const agents = new Map(
    [...new Set([...ownerAgentIds, ...agentIds])].map((agentId) => [agentId, capture({ agentId })]),
  );
  const sharingStores = new Map<string, string | null>();
  for (const owners of aliases.values()) {
    for (const [agentId, store] of owners) {
      const previous = sharingStores.get(agentId);
      if (previous !== store) {
        sharingStores.set(agentId, previous === undefined ? store : null);
      }
    }
  }
  // These lists belong to this topology, not to individual row publications or readers.
  const preparedPaths = new Map(
    [...new Set([...filenames.keys(), ...aliases.keys()])].map((locator) => {
      const owners = aliases.get(locator);
      const fallback: readonly string[] = [locator];
      return [
        locator,
        {
          fallback,
          all: owners ? [...new Set(owners.values())] : fallback,
          byAgent: new Map<string, readonly string[]>(
            [...(owners ?? [])].map(([agentId, target]) => [agentId, [target]]),
          ),
        },
      ] as const;
    }),
  );
  const select = (options: { agentId?: string; configuredAgentsOnly?: boolean }) => {
    const requestedAgentId = options.agentId?.trim()
      ? normalizeAgentId(options.agentId)
      : undefined;
    const scope = requestedAgentId
      ? (agents.get(requestedAgentId) ?? {
          targets: [],
          paths: new Map<string, number>(),
          path: "(multiple)",
          agentId: requestedAgentId,
          configuredAgentIds: undefined,
          ownerAgentIds,
        })
      : options.configuredAgentsOnly
        ? configured
        : all;
    if (scope instanceof Error) {
      throw scope;
    }
    return scope;
  };
  return {
    select,
    singleAgentStore(agentId: string) {
      const store = sharingStores.get(agentId);
      const scope = agents.get(agentId);
      return store && scope && !(scope instanceof Error) && scope.paths.has(store)
        ? store
        : undefined;
    },
    physicalPaths(this: void, locator: string, agentId?: string) {
      // Resident physical locators were normalized when the topology was prepared.
      let normalized = preparedPaths.has(locator) ? locator : residentPath(path.resolve(locator));
      if (!preparedPaths.has(normalized)) {
        const identity = admittedIdentity(normalized);
        normalized = (identity && admittedPaths.get(identity)) || normalized;
      }
      const paths = preparedPaths.get(normalized);
      return agentId
        ? (paths?.byAgent.get(agentId) ??
            paths?.byAgent.get(normalizeAgentId(agentId)) ??
            paths?.fallback ?? [normalized])
        : (paths?.all ?? [normalized]);
    },
  };
}

type SessionRowEntrySelection = {
  cfg: OpenClawConfig;
  scope: ReturnType<typeof prepareSessionRowScopes>;
  byAgent: ReadonlyMap<string, ReadonlySet<string>>;
  byKey: ReadonlyMap<string, ReadonlySet<string>>;
  byParent: ReadonlyMap<string, ReadonlySet<string>>;
  rows: ReadonlyMap<string, records.Row>;
  dirty: ReadonlySet<string>;
  hasUnresolvedCategories: boolean;
  matching: (query: records.Query, kind?: string) => records.Row[];
  acquire: (row: records.Row) => records.Row | undefined;
  referenced: (reference: string) => records.Row | undefined;
};

/** Selection consumes prepared metadata in the projection's synchronous owner frame. */
export function createSessionRowEntrySelector(owner: {
  isActive: () => boolean;
  runAsOwner: <T>(read: () => T) => T;
  prepare: () => boolean;
  state: () => SessionRowEntrySelection;
}) {
  const noDirtyRows = new Set<string>();
  function withSelection<T>(consume: (state: SessionRowEntrySelection) => T) {
    return owner.runAsOwner(() => {
      if (!owner.prepare()) {
        throw new Error("Session row topology changed; prepare current facts before reading");
      }
      const state = owner.state();
      return withAgentRosterFactsBatch(state.cfg, () => consume(state));
    });
  }
  function selectEntries(query: records.Query = {}, metadataPrepared = false) {
    if (!owner.isActive() || query.candidateSessionIdsOrKeys?.size === 0) {
      return [];
    }
    const task = getMainThreadTaskName();
    const selected = withSelection((state) =>
      selectSessionRowEntries(state, query, metadataPrepared ? noDirtyRows : state.dirty),
    );
    recordSessionRowSelection(
      query.candidateSessionIdsOrKeys
        ? "running-candidate"
        : query.sessionIdOrKey
          ? "session-id"
          : query.parentSessionKey
            ? "parent"
            : query.key
              ? "exact"
              : query.storePath
                ? "store"
                : query.agentId
                  ? "agent"
                  : "broad",
      selected.length,
      task,
    );
    return selected;
  }
  /** Read clean singleton keys directly; dirty rows and collisions keep selection's acquisition rules. */
  function withExactEntrySelection<T>(
    consume: (
      select: (key: string, agentQualified?: boolean) => records.SelectionRow | undefined,
    ) => T,
  ) {
    const task = getMainThreadTaskName();
    const state = withSelection((current) => current);
    const scope = state.scope.select({});
    let selected = 0;
    const result = consume((key, agentQualified) => {
      const ids = state.byKey.get(`key:${key}`);
      if (!ids) {
        return undefined;
      }
      const id = expectDefined(ids.values().next().value, "indexed row");
      const row = state.rows.get(id);
      // Every row in an exact-key bucket shares the key's parsed namespace.
      if (agentQualified && row?.selection.parsedKey === null) {
        return undefined;
      }
      if (ids.size === 1 && !state.dirty.has(id) && row?.unresolvedDatabaseFacts !== "category") {
        if (!records.hasEntry(row)) {
          return undefined;
        }
        selected++;
        return isSelectionRowInScope(state.cfg, scope, row) ? row : undefined;
      }
      const rows = withSelection((current) =>
        selectSessionRowEntries(current, { key, sortBy: null }, current.dirty),
      );
      selected += rows.length;
      return selectUniqueSessionRow(state.cfg, scope, rows);
    });
    recordSessionRowSelection("exact", selected, task);
    return result;
  }
  return { selectEntries, withExactEntrySelection };
}

/** Select metadata before federation, visibility, and reader-only materialization. */
function selectSessionRowEntries(
  params: SessionRowEntrySelection,
  query: records.Query,
  dirty: ReadonlySet<string>,
) {
  const { cfg, scope, byAgent, byParent, rows, matching, acquire } = params;
  const paths = resolveSessionRowScopePaths(query, scope);
  const parent = query.parentSessionKey;
  let keys: Set<string> | undefined;
  if (parent) {
    const parentKey = typeof parent === "string" ? parent : parent.key;
    keys = new Set<string>();
    const addReference = (ref: string) => {
      for (const id of byParent.get(ref) ?? []) {
        const row = rows.get(id);
        if (row) {
          keys!.add(row.key);
        }
      }
    };
    if (parentKey === "global" || parentKey === "unknown") {
      // Sentinels retain physical and cross-agent alias links even without a parent row.
      for (const ref of byParent.keys()) {
        if (ref.slice(ref.indexOf("\0") + 1) === parentKey) {
          addReference(ref);
        }
      }
    } else if (typeof parent !== "string" && parentKey.startsWith("agent:")) {
      addReference(records.logicalSessionRowIdentity(parent.agentId, parentKey));
    } else {
      const owner = parseAgentSessionKey(parentKey)?.agentId;
      const agents = owner ? [owner] : query.agentId ? [query.agentId] : byAgent.keys();
      for (const agentId of agents) {
        addReference(
          records.parentReference(cfg, parentKey, agentId, undefined, params.referenced),
        );
      }
    }
  }
  const identities =
    query.candidateSessionIdsOrKeys ?? (query.sessionIdOrKey ? [query.sessionIdOrKey] : undefined);
  if (identities) {
    // Broad publications can change IDs before the resident index has caught up.
    for (const id of dirty) {
      const row = rows.get(id);
      // Category cannot change an ID; unrelated uncertain categories do not
      // participate in the structural refresh needed to resolve this lookup.
      if (
        row &&
        row.unresolvedDatabaseFacts !== "category" &&
        matchesSessionRowScope(row, query, paths, true)
      ) {
        acquire(row);
      }
    }
    keys = new Set<string>();
    for (const identity of identities) {
      const indexed = { ...query, key: identity };
      for (const row of [...matching(indexed, "id"), ...matching(indexed)]) {
        keys.add(row.key);
      }
    }
  }
  // Keep every physical competitor; federation precedes ID, parent, and visibility filtering.
  const candidates = keys
    ? [...keys].flatMap((key) => matching({ ...query, key }))
    : matching(query);
  // The facts owner tracks category uncertainty even when display rows are evicted.
  if (params.hasUnresolvedCategories) {
    const pending: records.Lookup[] = [];
    for (const row of candidates) {
      if (
        row.unresolvedDatabaseFacts === "category" &&
        matchesSessionRowScope(row, query, paths, true)
      ) {
        pending.push({ agentId: row.agentId, key: row.key, storePath: row.storeTarget.storePath });
        if (pending.length === MAX_SESSION_ROW_FACTS_KEYS) {
          break;
        }
      }
    }
    if (pending.length > 0) {
      throw new SessionRowFactsPending(pending);
    }
  }
  const acquired =
    identities || dirty.size === 0
      ? candidates
      : candidates.map((row) => (dirty.has(records.identity(row)) ? acquire(row) : row));
  // Each candidate path returns an owned array. Finish all acquisitions before
  // compacting it, since acquiring one dirty row can update another row's facts.
  let selectedCount = 0;
  for (const row of acquired) {
    if (records.hasEntry(row) && matchesSessionRowScope(row, query, paths, true)) {
      acquired[selectedCount++] = row;
    }
  }
  acquired.length = selectedCount;
  // SAFETY: The compacted prefix contains only rows accepted by records.hasEntry.
  return records.sort(acquired as records.EntryRow[], query.sortBy);
}
