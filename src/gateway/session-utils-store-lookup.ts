import { err, ok, type Result } from "@openclaw/normalization-core/result";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { listAgentIds } from "../agents/agent-scope.js";
import { resolveAgentMainSessionKey, type SessionEntry } from "../config/sessions.js";
import { collectCanonicalSessionLookupKeys } from "../config/sessions/main-session-key.js";
import type { SessionEntryReadScope } from "../config/sessions/session-accessor.types.js";
import { SessionEntryChangedDuringReadError } from "../config/sessions/session-entry-read-errors.js";
import { withSessionEntriesFromStoresInWorker } from "../config/sessions/session-entry-read-runtime.js";
import type { SessionMember } from "../config/sessions/session-membership-facts.types.js";
import { captureSessionStoreTargetInventory } from "../config/sessions/session-store-target-routing.js";
import {
  prepareSessionStorePointInventory,
  prepareSessionStoreTargetInventoryRead,
} from "../config/sessions/session-store-target-runtime.js";
import type { ExistingAgentSessionStoreTargetResolver } from "../config/sessions/targets.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  DEFAULT_AGENT_ID,
  isIncognitoSessionKey,
  normalizeAgentId,
  parseAgentSessionKey,
} from "../routing/session-key.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import {
  prepareSessionRowPublicationScope,
  sessionChangeAffectsStoredRow,
} from "../sessions/session-row-facts.js";
import {
  resolveSessionStoreIdentity,
  resolveStoredSessionKeyForAgentStore,
} from "./session-store-key.js";
import {
  resolveGatewaySessionStoreCandidates,
  resolveGatewaySessionStoreLookupCandidates,
  type GatewaySessionStoreDiscoveryCache,
} from "./session-utils-store-candidates.js";
import { GatewaySessionFactsChangedDuringReadError } from "./session-utils-store-errors.js";
import { prepareIncognitoGatewaySessionStoreTarget } from "./session-utils-store-incognito.js";
import {
  createGatewaySessionStore,
  gatewaySessionStoreReadOptions,
  readGatewaySessionStore,
  type GatewaySessionStoreRead,
  type GatewaySessionStoreCache,
} from "./session-utils-store-read.js";
import {
  captureGatewaySessionReadSource,
  captureGatewaySessionStoreSelection,
  withIncognitoGatewaySessionStoreTarget,
  type GatewaySessionStoreSelection,
} from "./session-utils-store-retained.js";
import {
  resolveGatewaySessionStoreReadResults,
  prepareGatewaySessionStoreReadPlan,
  type GatewaySessionStorePlan,
  type GatewaySessionStoreLookup,
} from "./session-utils-store-selection.js";
import type { GatewaySessionStoreTargetWithStore } from "./session-utils-store.types.js";
export type { GatewaySessionStoreCache } from "./session-utils-store-read.js";

export type GatewaySessionStoreLookupParams = {
  env?: NodeJS.ProcessEnv;
  cfg: OpenClawConfig;
  key: string;
  agentId?: string;
  preserveQualifiedAddress?: boolean;
  clone?: boolean;
  projection?: SessionEntryReadScope["projection"];
  readConsistency?: SessionEntryReadScope["readConsistency"];
  readOnly?: boolean;
  exactRead?: boolean;
  includeStoreChildEntries?: boolean;
  store?: Record<string, SessionEntry>;
  storeCache?: GatewaySessionStoreCache;
  targetDiscoveryCache?: GatewaySessionStoreDiscoveryCache;
  resolveExistingTargets?: ExistingAgentSessionStoreTargetResolver;
  readStore?: typeof readGatewaySessionStore;
};

function prepareGatewaySessionStoreLookup(
  params: GatewaySessionStoreLookupParams & { canonicalKey: string; agentId: string },
  scanTargets: string[],
): GatewaySessionStorePlan<GatewaySessionStoreLookup> {
  const { configured, fallback, candidates } = resolveGatewaySessionStoreLookupCandidates(params);
  if (candidates.length === 0) {
    return {
      reads: [],
      resolve: () => ({
        storePath: fallback.storePath,
        store: createGatewaySessionStore([]),
        match: undefined,
      }),
    };
  }
  const reads = candidates.map((target, index): GatewaySessionStoreRead => ({
    storePath: target.storePath,
    agentId: target.agentId,
    clone: params.clone,
    options: gatewaySessionStoreReadOptions(
      params,
      scanTargets,
      configured ? params.readOnly : true,
    ),
    result:
      index === 0 && target.storePath === fallback.storePath && params.store !== undefined
        ? params.store
        : undefined,
  }));
  return {
    reads,
    resolve: () =>
      resolveGatewaySessionStoreReadResults({
        ...params,
        reads,
        readStore: params.readStore ?? readGatewaySessionStore,
        scanTargets,
      }),
  };
}

function prepareExplicitDeletedLegacyMainStoreTarget(
  params: GatewaySessionStoreLookupParams,
): GatewaySessionStorePlan<GatewaySessionStoreTargetWithStore | null> | null {
  const parsed = parseAgentSessionKey(params.key);
  const legacyAgentId = normalizeAgentId(parsed?.agentId);
  if (
    params.preserveQualifiedAddress ||
    !parsed ||
    isIncognitoSessionKey(params.key) ||
    legacyAgentId !== DEFAULT_AGENT_ID ||
    listAgentIds(params.cfg).includes(legacyAgentId)
  ) {
    return null;
  }
  const canonicalKey = resolveStoredSessionKeyForAgentStore({
    cfg: params.cfg,
    agentId: legacyAgentId,
    sessionKey: params.key,
  });
  const agentMainKey = resolveAgentMainSessionKey({ cfg: params.cfg, agentId: legacyAgentId });
  const lookupSeeds = Array.from(
    new Set([params.key, canonicalKey, agentMainKey, `agent:${legacyAgentId}:main`]),
  );
  const { existing } = resolveGatewaySessionStoreCandidates(
    params.cfg,
    legacyAgentId,
    params.targetDiscoveryCache,
    false,
    params.env,
    params.resolveExistingTargets,
  );
  const reads = existing
    .filter((target) => target.agentId === legacyAgentId)
    .map((target): GatewaySessionStoreRead => ({
      storePath: target.storePath,
      clone: params.clone,
      agentId: target.agentId,
      options: gatewaySessionStoreReadOptions(params, lookupSeeds, true),
    }));
  return {
    reads,
    resolve: () => {
      if (reads.length === 0) {
        return null;
      }
      const best = resolveGatewaySessionStoreReadResults({
        reads,
        readStore: params.readStore ?? readGatewaySessionStore,
        scanTargets: lookupSeeds,
        canonicalKey,
      });
      if (!best.match) {
        return null;
      }
      const storeKeys = new Set<string>([canonicalKey]);
      if (params.key !== canonicalKey) {
        storeKeys.add(params.key);
      }
      storeKeys.add(best.match.key);
      for (const seed of lookupSeeds) {
        storeKeys.add(seed);
      }
      return {
        agentId: legacyAgentId,
        storePath: best.storePath,
        canonicalKey,
        storeKeys: Array.from(storeKeys),
        store: best.store,
        ...(best.readSource ? { readSource: best.readSource } : {}),
        ...(best.capturedReadSource ? { capturedReadSource: best.capturedReadSource } : {}),
        capturedReadSources: best.capturedReadSources,
      };
    },
  };
}

function prepareGatewaySessionStoreTarget(
  params: GatewaySessionStoreLookupParams,
): GatewaySessionStorePlan<GatewaySessionStoreTargetWithStore> {
  const key = params.key;
  const { canonicalKey, agentId } = resolveSessionStoreIdentity({
    cfg: params.cfg,
    sessionKey: key,
    agentId: params.agentId,
    preserveQualifiedAddress: params.preserveQualifiedAddress,
  });
  if (isIncognitoSessionKey(canonicalKey)) {
    return prepareIncognitoGatewaySessionStoreTarget({ ...params, agentId, canonicalKey });
  }
  const storeKeys = params.preserveQualifiedAddress
    ? [canonicalKey]
    : collectCanonicalSessionLookupKeys({
        agentId,
        canonicalKey,
        mainKey: params.cfg.session?.mainKey,
        requestedKey: key,
      });
  const lookup = prepareGatewaySessionStoreLookup({ ...params, canonicalKey, agentId }, storeKeys);
  return {
    reads: lookup.reads,
    resolve: () => {
      const { storePath, store, readSource, capturedReadSource, capturedReadSources } =
        lookup.resolve();
      return {
        agentId,
        storePath,
        canonicalKey,
        storeKeys: [...storeKeys],
        store,
        ...(readSource ? { readSource } : {}),
        ...(capturedReadSource ? { capturedReadSource } : {}),
        ...(capturedReadSources ? { capturedReadSources } : {}),
      };
    },
  };
}

function prepareGatewaySessionStoreTargetLookup(
  params: GatewaySessionStoreLookupParams,
): GatewaySessionStorePlan<GatewaySessionStoreTargetWithStore> {
  const normalized = { ...params, key: normalizeOptionalString(params.key) ?? "" };
  const deletedMain = prepareExplicitDeletedLegacyMainStoreTarget(normalized);
  let current: Result<GatewaySessionStorePlan<GatewaySessionStoreTargetWithStore>, unknown>;
  try {
    current = ok(prepareGatewaySessionStoreTarget(normalized));
  } catch (error) {
    current = err(error);
  }
  return {
    reads: [...(deletedMain?.reads ?? []), ...(current.ok ? current.value.reads : [])],
    resolve() {
      const legacy = deletedMain?.resolve();
      if (legacy) {
        return legacy;
      }
      if (!current.ok) {
        throw current.error;
      }
      return current.value.resolve();
    },
  };
}

export function resolveNativeGatewaySessionStoreTargetWithStore(
  params: GatewaySessionStoreLookupParams,
): GatewaySessionStoreTargetWithStore {
  const normalized = { ...params, key: normalizeOptionalString(params.key) ?? "" };
  const deletedMain = prepareExplicitDeletedLegacyMainStoreTarget(normalized)?.resolve();
  return deletedMain ?? prepareGatewaySessionStoreTarget(normalized).resolve();
}

export async function resolveGatewaySessionStoreTargetWithStoreAsync(
  params: GatewaySessionStoreLookupParams,
): Promise<GatewaySessionStoreTargetWithStore> {
  const { resolveGatewaySessionStoreTargetInWorker } =
    await import("./session-utils-store-worker.js");
  return resolveGatewaySessionStoreTargetInWorker({
    ...params,
    projection: params.projection ?? "full",
    exactRead: params.exactRead ?? false,
    readOnly: params.readOnly ?? false,
  });
}

export async function withGatewaySessionStoreTarget<T>(
  params: Pick<
    GatewaySessionStoreLookupParams,
    "cfg" | "key" | "agentId" | "env" | "projection" | "preserveQualifiedAddress"
  > & {
    includeMembership?: boolean;
    ordered?: boolean;
    pointRead?: true;
    relatedKeys?: ReadonlyArray<
      Pick<GatewaySessionStoreLookupParams, "key" | "agentId" | "preserveQualifiedAddress">
    >;
  },
  consume: (
    target: GatewaySessionStoreTargetWithStore,
    membership: ReadonlyMap<string, readonly SessionMember[]>,
    assertCurrent: () => void,
    relatedTargets: readonly GatewaySessionStoreTargetWithStore[],
    selection?: GatewaySessionStoreSelection,
  ) => T,
): Promise<T> {
  const normalized = {
    ...params,
    key: normalizeOptionalString(params.key) ?? "",
    exactRead: true,
    readOnly: true,
  };
  const identity = resolveSessionStoreIdentity({
    cfg: params.cfg,
    sessionKey: normalized.key,
    agentId: params.agentId,
    preserveQualifiedAddress: params.preserveQualifiedAddress,
  });
  if (isIncognitoSessionKey(identity.canonicalKey)) {
    if (params.relatedKeys?.length) {
      throw new Error("Related incognito rows require their captured actor");
    }
    return withIncognitoGatewaySessionStoreTarget({
      env: params.env,
      includeMembership: params.includeMembership,
      identity,
      consume: (target, membership, assertCurrent) =>
        consume(target, membership, assertCurrent, []),
    });
  }
  const related = (params.relatedKeys ?? []).map((selection) =>
    Object.assign({}, normalized, selection, {
      key: normalizeOptionalString(selection.key) ?? "",
    }),
  );
  const identities = [
    identity,
    ...related.map((selection) =>
      resolveSessionStoreIdentity({
        cfg: params.cfg,
        sessionKey: selection.key,
        agentId: selection.agentId,
        preserveQualifiedAddress: selection.preserveQualifiedAddress,
      }),
    ),
  ];
  if (identities.some((selected) => isIncognitoSessionKey(selected.canonicalKey))) {
    throw new Error("Related incognito rows require their captured actor");
  }
  const capturedInventory = captureSessionStoreTargetInventory(
    params.cfg,
    [
      ...identities.map((selected) => selected.agentId),
      ...[normalized, ...related].flatMap(
        (selection) => parseAgentSessionKey(selection.key)?.agentId ?? [],
      ),
    ],
    params.env,
  );
  const pointRead = related.length === 0 ? params.pointRead : undefined;
  const inventory = {
    ...(await prepareSessionStorePointInventory(
      { inventory: true, ...capturedInventory, captureIdentity: false },
      { reuseAdmittedStore: pointRead, pointRead },
    )),
    config: capturedInventory.config,
    env: capturedInventory.env,
  };
  const inventoryRead = prepareSessionStoreTargetInventoryRead(
    inventory,
    undefined,
    undefined,
    undefined,
    pointRead,
  );
  return inventoryRead.withRead(async (sources, assertDiscoveryCurrent) => {
    const targetDiscoveryCache: GatewaySessionStoreDiscoveryCache = new Map();
    for (const source of sources.agents) {
      if (!source.result.available && source.result.reason !== "database-missing") {
        throw new Error(
          `Session store discovery failed (${source.result.reason}); retry after storage is available.`,
        );
      }
      targetDiscoveryCache.set(source.agentId, {
        existing: source.result.available ? source.result.targets : [],
        fallback: {
          agentId: source.agentId,
          storePath: inventory.paths.get(source.agentId)!.configured,
        },
      });
    }
    const plans = [normalized, ...related].map((selection) =>
      prepareGatewaySessionStoreTargetLookup({
        ...selection,
        cfg: inventory.config,
        env: inventory.env,
        targetDiscoveryCache,
      }),
    );
    const reads = plans.flatMap((plan) => plan.reads);
    const publications = reads.map((read) => ({
      read,
      scope: prepareSessionRowPublicationScope([read.storePath]),
    }));
    let changed = false;
    const stop = sessionChanges.subscribeFacts((change) => {
      if (
        publications.some(({ read, scope }) =>
          sessionChangeAffectsStoredRow(change, {
            ...scope,
            agentId: read.agentId,
            sessionKeys: read.options.exactKeys ?? [],
          }),
        )
      ) {
        changed = true;
      }
    });
    let consumed = false;
    try {
      for (let attempt = 0; ; attempt += 1) {
        const ordered = params.ordered || params.includeMembership || attempt > 0;
        changed = false;
        assertDiscoveryCurrent();
        try {
          return await withSessionEntriesFromStoresInWorker(
            reads.map((read) => ({
              agentId: read.agentId ?? identity.agentId,
              storePath: read.storePath,
              sessionKeys: read.options.exactKeys ?? [],
              projection:
                typeof params.projection === "object" && !params.includeMembership
                  ? "exact"
                  : params.projection === "list" && !params.includeMembership
                    ? "sharing"
                    : "full",
              snapshotFields:
                typeof params.projection === "object"
                  ? params.projection
                  : params.projection === "list"
                    ? []
                    : undefined,
              pointRead,
              includeMembers: params.includeMembership,
              includeAuthorization: true,
              env: inventory.env,
            })),
            (prepared) => {
              const assertCurrent = () => {
                assertDiscoveryCurrent();
                if (changed) {
                  throw new GatewaySessionFactsChangedDuringReadError();
                }
                for (const owner of prepared) {
                  owner.assertCurrent();
                }
              };
              for (const [index, read] of reads.entries()) {
                const owner = prepared[index]!;
                read.result = createGatewaySessionStore(owner.result.entries);
                read.readSource = { agentId: owner.database.agentId, path: owner.database.path };
                read.capturedReadSource =
                  captureGatewaySessionReadSource(read.readSource, owner.result.databaseIdentity) ??
                  read.capturedReadSource;
              }
              assertCurrent();
              const target = plans[0]!.resolve();
              const selection =
                related.length === 0 && reads.length === 1
                  ? captureGatewaySessionStoreSelection(inventory, target, normalized.key)
                  : undefined;
              const memberships = new Map<string, readonly SessionMember[]>();
              for (const owner of prepared) {
                if (owner.database.path === target.readSource?.path) {
                  for (const [key, members] of Object.entries(owner.result.members ?? {})) {
                    memberships.set(key, members);
                  }
                }
              }
              consumed = true;
              return consume(
                target,
                memberships,
                assertCurrent,
                plans.slice(1).map((plan) => plan.resolve()),
                selection,
              );
            },
            {
              ordered,
              onReadAdmitted: ordered
                ? () => {
                    assertDiscoveryCurrent();
                    changed = false;
                  }
                : undefined,
              prepareSource(input, database, source) {
                for (const { read, scope } of publications) {
                  if (
                    read.storePath === input.storePath &&
                    (read.agentId ?? identity.agentId) === input.agentId
                  ) {
                    scope.prepareSource(database, source);
                    read.capturedReadSource = captureGatewaySessionReadSource(
                      database,
                      source.key.startsWith("file:")
                        ? { identity: source.key.slice(5), birthtime: source.birthtime }
                        : undefined,
                    );
                  }
                }
              },
            },
          );
        } catch (error) {
          if (
            consumed ||
            attempt >= 1 ||
            (!(error instanceof GatewaySessionFactsChangedDuringReadError) &&
              (!params.includeMembership || !(error instanceof SessionEntryChangedDuringReadError)))
          ) {
            throw error;
          }
        }
      }
    } finally {
      stop();
    }
  });
}

export async function prepareGatewaySessionStoreTargetReadOnly(
  params: GatewaySessionStoreLookupParams & {
    targetDiscoveryCache: GatewaySessionStoreDiscoveryCache;
  },
  prepareReads: <T>(reads: readonly GatewaySessionStoreRead[], select: () => T) => Promise<T>,
): Promise<GatewaySessionStoreTargetWithStore> {
  return (await prepareGatewaySessionStoreTargetReadPlan(params, prepareReads)).target;
}

export async function prepareGatewaySessionStoreTargetsReadOnly(
  requests: readonly (GatewaySessionStoreLookupParams & {
    targetDiscoveryCache: GatewaySessionStoreDiscoveryCache;
  })[],
  prepareReads: <T>(reads: readonly GatewaySessionStoreRead[], select: () => T) => Promise<T>,
): Promise<GatewaySessionStoreTargetWithStore[]> {
  if (requests.length === 0) {
    return [];
  }
  const normalized = requests.map((params) => ({
    ...params,
    key: normalizeOptionalString(params.key) ?? "",
    exactRead: params.exactRead ?? true,
    readOnly: true,
    projection: params.projection ?? ("list" as const),
  }));
  const legacyPlans = normalized.map(prepareExplicitDeletedLegacyMainStoreTarget);
  const resolved = Array.from<GatewaySessionStoreTargetWithStore | undefined>({
    length: requests.length,
  });
  const legacyReads = legacyPlans.flatMap((plan) => plan?.reads ?? []);
  if (legacyReads.length > 0) {
    await prepareReads(legacyReads, () => {
      for (const [index, plan] of legacyPlans.entries()) {
        if (!plan) {
          continue;
        }
        if (plan.reads.some((read) => read.result === undefined)) {
          throw new Error("Session lookup facts were not prepared");
        }
        const match = plan.resolve();
        if (match) {
          resolved[index] = match;
        }
      }
    });
  }
  const currentPlans = normalized.map((params, index) =>
    resolved[index] ? undefined : prepareGatewaySessionStoreTarget(params),
  );
  const currentReads = currentPlans.flatMap((plan) => plan?.reads ?? []);
  await prepareReads(currentReads, () => {
    for (const [index, plan] of currentPlans.entries()) {
      if (!plan) {
        continue;
      }
      if (plan.reads.some((read) => read.result === undefined)) {
        throw new Error("Session lookup facts were not prepared");
      }
      resolved[index] = plan.resolve();
    }
  });
  return resolved as GatewaySessionStoreTargetWithStore[];
}

export async function prepareGatewaySessionStoreTargetReadPlan(
  params: GatewaySessionStoreLookupParams & {
    targetDiscoveryCache: GatewaySessionStoreDiscoveryCache;
  },
  prepareReads: <T>(reads: readonly GatewaySessionStoreRead[], select: () => T) => Promise<T>,
  onSelected?: (target: GatewaySessionStoreTargetWithStore) => void,
): Promise<{
  target: GatewaySessionStoreTargetWithStore;
  plan: GatewaySessionStorePlan<GatewaySessionStoreTargetWithStore>;
}> {
  const normalized = {
    ...params,
    key: normalizeOptionalString(params.key) ?? "",
    exactRead: params.exactRead ?? true,
    readOnly: true,
    projection: params.projection ?? ("list" as const),
  };
  return prepareGatewaySessionStoreReadPlan({
    legacy: prepareExplicitDeletedLegacyMainStoreTarget(normalized),
    prepareCurrent: () => prepareGatewaySessionStoreTarget(normalized),
    prepareReads,
    onSelected,
  });
}
