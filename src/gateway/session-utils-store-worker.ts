import { isDeepStrictEqual } from "node:util";
import { listAgentIds } from "../agents/agent-scope.js";
import { listSubagentSessionListRunsForControllers } from "../agents/subagents/registry/subagent-registry-read.js";
import { readResolvedSessionEntriesInWorker } from "../config/sessions/session-accessor.entry.js";
import { listSessionChildEntriesReadOnly } from "../config/sessions/session-entry-children-read.js";
import { readSessionEntryListing } from "../config/sessions/session-entry-read-pages.js";
import {
  withSessionEntriesFromStoresInWorker,
  withSessionStoreReaderInWorker,
} from "../config/sessions/session-entry-read-runtime.js";
import type {
  PreparedSessionEntryWorkerRead,
  SessionEntryWorkerRead,
} from "../config/sessions/session-entry-read-runtime.types.js";
import type {
  CapturedSessionEntryReadSource,
  SessionEntryReadSource,
} from "../config/sessions/session-entry-read-source.types.js";
import { preparePhysicalSessionStorePath } from "../config/sessions/session-store-path.js";
import { assertSessionStoreReadCandidate } from "../config/sessions/session-store-read-candidates.js";
import {
  prepareSessionStorePointInventory,
  prepareSessionStoreTargetInventoryRead,
} from "../config/sessions/session-store-target-runtime.js";
import { prepareSessionStoreCandidatesInWorker } from "../config/sessions/session-transcript-worker-resources.js";
import { isConfiguredSessionStoreAgentId } from "../config/sessions/targets-configured-agents.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isIncognitoSessionKey, parseAgentSessionKey } from "../routing/session-key.js";
import { isArtifactPreservingStateRead } from "../state/artifact-preserving-state-reads.js";
import { prepareOpenClawAgentDatabaseExecution } from "../state/openclaw-agent-execution.js";
import { resolveSessionStoreIdentity } from "./session-store-key.js";
import type { GatewaySessionStoreDiscoveryCache } from "./session-utils-store-candidates.js";
import { SessionStoreUnavailableError } from "./session-utils-store-error.js";
import {
  prepareGatewaySessionStoreTargetReadOnly,
  prepareGatewaySessionStoreTargetReadPlan,
  prepareGatewaySessionStoreTargetsReadOnly,
  resolveNativeGatewaySessionStoreTargetWithStore,
  type GatewaySessionStoreLookupParams,
} from "./session-utils-store-lookup.js";
import {
  createGatewaySessionStore,
  type GatewaySessionStoreRead,
} from "./session-utils-store-read.js";
import {
  findCanonicalStoreMatch,
  omitInternalSessionEffectsEntries,
} from "./session-utils-store-selection.js";
import type { GatewaySessionStoreTargetWithStore } from "./session-utils-store.types.js";

type GatewaySessionStoreReadPlan = {
  reads: readonly SessionEntryWorkerRead[];
  assertCurrent: () => void;
  assertLegacyCurrent: () => void;
  revalidate: () => Promise<void>;
  selectPrepared: (
    reads: readonly PreparedSessionEntryWorkerRead[],
  ) => GatewaySessionStoreTargetWithStore;
};

export type GatewaySessionEntryReadPlan = {
  reads: readonly SessionEntryWorkerRead[];
  assertCurrent: () => void;
  assertLegacyCurrent: () => void;
  revalidate: () => Promise<void>;
  selectPrepared: (reads: readonly PreparedSessionEntryWorkerRead[]) => SessionEntry | undefined;
};

export async function resolveGatewaySessionStoreTargetInWorker(
  params: GatewaySessionStoreLookupParams & {
    assertActive?: () => void;
    /** One session a request waits on. Store listings and child entries stay bulk. */
    pointRead?: true;
    reuseAdmittedStore?: true;
    signal?: AbortSignal;
    onSelected?: (target: GatewaySessionStoreTargetWithStore) => void;
  },
): Promise<GatewaySessionStoreTargetWithStore> {
  let prepared = await prepareGatewaySessionStoreReadInWorker(params, false, params.onSelected);
  if (
    params.readOnly === false &&
    params.clone !== false &&
    !prepared.target.capturedReadSource &&
    !isIncognitoSessionKey(prepared.target.canonicalKey) &&
    isConfiguredSessionStoreAgentId(params.cfg, prepared.target.agentId)
  ) {
    const path =
      prepared.target.readSource?.path ??
      (await preparePhysicalSessionStorePath(
        {
          agentId: prepared.target.agentId,
          sessionKey: prepared.target.canonicalKey,
          env: params.env,
        },
        params.cfg,
      ));
    await prepareOpenClawAgentDatabaseExecution(
      {
        agentId: prepared.target.readSource?.agentId ?? prepared.target.agentId,
        path,
        env: params.env,
      },
      () => params.assertActive?.(),
    );
    prepared = await prepareGatewaySessionStoreReadInWorker(
      { ...params, readOnly: true },
      false,
      params.onSelected,
    );
  }
  const target = await includeDirectChildEntriesInWorker(prepared.target, params);
  params.assertActive?.();
  return target;
}

function resolveLookupAgentScope(
  cfg: OpenClawConfig,
  params: { key: string; agentId?: string; preserveQualifiedAddress?: boolean },
) {
  const parsedAgent = parseAgentSessionKey(params.key)?.agentId;
  const retiredOwner = Boolean(parsedAgent && !isConfiguredSessionStoreAgentId(cfg, parsedAgent));
  const agentId = retiredOwner
    ? parsedAgent!
    : resolveSessionStoreIdentity({
        cfg,
        sessionKey: params.key,
        agentId: params.agentId,
        preserveQualifiedAddress: params.preserveQualifiedAddress,
      }).agentId;
  const agentIds = [
    agentId,
    ...(retiredOwner ? listAgentIds(cfg) : []),
    ...(parsedAgent && parsedAgent !== agentId ? [parsedAgent] : []),
  ];
  return { agentId, agentIds, parsedAgent, retiredOwner };
}

type InventoryReadSources = Parameters<
  Parameters<ReturnType<typeof prepareSessionStoreTargetInventoryRead>["withRead"]>[0]
>[0];

function buildTargetDiscoveryCache(
  sources: InventoryReadSources,
  paths: ReadonlyMap<string, { configured: string }>,
): GatewaySessionStoreDiscoveryCache {
  const targetDiscoveryCache: GatewaySessionStoreDiscoveryCache = new Map();
  for (const source of sources.agents) {
    if (!source.result.available && source.result.reason !== "database-missing") {
      throw new SessionStoreUnavailableError(
        source.agentId,
        source.result.reason,
        source.result.error,
      );
    }
    targetDiscoveryCache.set(source.agentId, {
      existing: source.result.available ? source.result.targets : [],
      fallback: {
        agentId: source.agentId,
        storePath: paths.get(source.agentId)!.configured,
      },
    });
  }
  return targetDiscoveryCache;
}

function createWorkerStoreReadPreparer(options: {
  fallbackAgentId: string;
  env: NodeJS.ProcessEnv;
  pointRead?: true;
  ordered: boolean;
  coalesce: boolean;
  signal?: AbortSignal;
  assertCurrent: () => void;
  onCaptured?: (
    read: GatewaySessionStoreRead,
    preparedRead: PreparedSessionEntryWorkerRead,
    readSource: SessionEntryReadSource,
    capturedReadSource: CapturedSessionEntryReadSource | undefined,
  ) => void;
}) {
  return async <T>(reads: readonly GatewaySessionStoreRead[], select: () => T): Promise<T> => {
    options.assertCurrent();
    const pending = reads.filter((read) => read.result === undefined);
    if (pending.length === 0) {
      return select();
    }
    if (pending.some((read) => read.options.exactKeys === undefined)) {
      const readNext = async (index: number): Promise<T> => {
        const read = pending[index];
        if (!read) {
          return select();
        }
        return withSessionStoreReaderInWorker(
          {
            agentId: read.agentId ?? options.fallbackAgentId,
            storePath: read.storePath,
            env: options.env,
          },
          async (source) => {
            const { database } = source;
            const result = await readSessionEntryListing(source, {
              agentId: database.agentId,
              storePath: database.path,
              env: database.env,
              projection: read.options.projection === "list" ? "list" : "full",
              sessionKeys: read.options.exactKeys,
            });
            read.result = createGatewaySessionStore(result.entries);
            read.readSource = { agentId: database.agentId, path: database.path };
            read.capturedReadSource = result.source;
            return readNext(index + 1);
          },
          { dataOnly: true },
        );
      };
      return readNext(0);
    }
    type ReadGroup = {
      agentId: string;
      storePath: string;
      projection: "list" | "exact";
      snapshotFields?: Extract<
        GatewaySessionStoreRead["options"]["projection"],
        readonly unknown[]
      >;
      sessionKeys: string[];
      keySet: Set<string>;
      reads: GatewaySessionStoreRead[];
    };
    const grouped: ReadGroup[] = [];
    const groupsByKey = options.coalesce ? new Map<string, ReadGroup>() : undefined;
    for (const read of pending) {
      const readAgentId = read.agentId ?? options.fallbackAgentId;
      const projection =
        read.options.projection === "list" ? ("list" as const) : ("exact" as const);
      const snapshotFields =
        typeof read.options.projection === "object" ? read.options.projection : undefined;
      const groupKey = groupsByKey
        ? `${readAgentId}\0${read.storePath}\0${projection}\0${snapshotFields ? snapshotFields.join(",") : ""}`
        : undefined;
      let group = groupKey ? groupsByKey?.get(groupKey) : undefined;
      if (!group) {
        group = {
          agentId: readAgentId,
          storePath: read.storePath,
          projection,
          snapshotFields,
          sessionKeys: [],
          keySet: new Set<string>(),
          reads: [],
        };
        grouped.push(group);
        if (groupKey) {
          groupsByKey?.set(groupKey, group);
        }
      }
      group.reads.push(read);
      for (const key of read.options.exactKeys!) {
        if (!group.keySet.has(key)) {
          group.keySet.add(key);
          group.sessionKeys.push(key);
        }
      }
    }
    return await withSessionEntriesFromStoresInWorker(
      grouped.map((group) => ({
        agentId: group.agentId,
        storePath: group.storePath,
        sessionKeys: group.sessionKeys,
        projection: group.projection,
        snapshotFields: group.snapshotFields,
        env: options.env,
        pointRead: options.pointRead,
      })),
      (loaded) => {
        options.assertCurrent();
        for (const [index, group] of grouped.entries()) {
          const preparedRead = loaded[index]!;
          preparedRead.assertCurrent();
          const readSource = {
            agentId: preparedRead.database.agentId,
            path: preparedRead.database.path,
          };
          const capturedReadSource =
            preparedRead.result.snapshotSource ?? preparedRead.result.source;
          if (group.reads.length === 1) {
            const read = group.reads[0]!;
            read.result = createGatewaySessionStore(preparedRead.result.entries);
            read.readSource = readSource;
            read.capturedReadSource = capturedReadSource;
            options.onCaptured?.(read, preparedRead, readSource, capturedReadSource);
            continue;
          }
          const entryByKey = new Map(
            preparedRead.result.entries.map((entry) => [entry.sessionKey, entry] as const),
          );
          for (const read of group.reads) {
            const matched: Array<{ sessionKey: string; entry: SessionEntry }> = [];
            for (const key of read.options.exactKeys!) {
              const found = entryByKey.get(key);
              if (found) {
                matched.push(found);
              }
            }
            read.result = createGatewaySessionStore(matched);
            read.readSource = readSource;
            read.capturedReadSource = capturedReadSource;
            options.onCaptured?.(read, preparedRead, readSource, capturedReadSource);
          }
        }
        return select();
      },
      { ordered: options.ordered, signal: options.signal },
    );
  };
}

async function openGatewaySessionStoreInventory(params: {
  cfg: OpenClawConfig;
  agentIds: readonly string[];
  env?: NodeJS.ProcessEnv;
  retainPlan?: boolean;
  pointRead?: true;
  reuseAdmittedStore?: true;
  signal?: AbortSignal;
}) {
  const { candidates, ...inventory } = {
    ...(await prepareSessionStorePointInventory(
      {
        config: params.cfg,
        agentIds: [...params.agentIds],
        env: { ...(params.env ?? process.env) },
        captureIdentity: params.retainPlan || isArtifactPreservingStateRead() ? undefined : false,
      },
      {
        reuseAdmittedStore: params.pointRead && params.reuseAdmittedStore,
        pointRead: params.pointRead,
        signal: params.signal,
      },
    )),
    ...(isArtifactPreservingStateRead("agent") ? { preserveSourceArtifacts: true as const } : {}),
  };
  const inventoryRead = prepareSessionStoreTargetInventoryRead(
    { ...inventory, candidates },
    undefined,
    undefined,
    undefined,
    params.pointRead,
  );
  return { candidates, inventory, inventoryRead };
}

export async function resolveGatewaySessionStoreTargetsInWorker(params: {
  cfg: OpenClawConfig;
  targets: readonly { key: string; agentId?: string }[];
  env?: NodeJS.ProcessEnv;
  assertActive?: () => void;
  signal?: AbortSignal;
}): Promise<GatewaySessionStoreTargetWithStore[]> {
  if (params.targets.length === 0) {
    return [];
  }
  if (params.targets.length === 1) {
    const only = params.targets[0]!;
    return [
      await resolveGatewaySessionStoreTargetInWorker({
        cfg: params.cfg,
        key: only.key,
        agentId: only.agentId,
        env: params.env,
        assertActive: params.assertActive,
        signal: params.signal,
        pointRead: true,
        reuseAdmittedStore: true,
      }),
    ];
  }
  params.assertActive?.();
  const results = Array.from<GatewaySessionStoreTargetWithStore | undefined>({
    length: params.targets.length,
  });
  const durable: Array<{ index: number; key: string; agentId?: string; resolvedAgentId: string }> =
    [];
  const allAgentIds = new Set<string>();
  for (const [index, target] of params.targets.entries()) {
    if (isIncognitoSessionKey(target.key)) {
      results[index] = resolveNativeGatewaySessionStoreTargetWithStore({
        cfg: params.cfg,
        key: target.key,
        agentId: target.agentId,
        env: params.env,
        readOnly: true,
        projection: "list",
        exactRead: true,
      });
      continue;
    }
    const scope = resolveLookupAgentScope(params.cfg, target);
    for (const id of scope.agentIds) {
      allAgentIds.add(id);
    }
    durable.push({
      index,
      key: target.key,
      agentId: target.agentId,
      resolvedAgentId: scope.agentId,
    });
  }
  if (durable.length === 0) {
    params.assertActive?.();
    return results.filter(
      (entry): entry is GatewaySessionStoreTargetWithStore => entry !== undefined,
    );
  }
  const { inventory, inventoryRead } = await openGatewaySessionStoreInventory({
    cfg: params.cfg,
    agentIds: [...allAgentIds],
    env: params.env,
    signal: params.signal,
  });
  const resolvedDurable = await inventoryRead.withRead(
    async (sources, assertCurrent) => {
      const targetDiscoveryCache = buildTargetDiscoveryCache(sources, inventory.paths);
      const prepareReads = createWorkerStoreReadPreparer({
        fallbackAgentId: durable[0]!.resolvedAgentId,
        env: inventory.env,
        ordered: false,
        coalesce: true,
        signal: params.signal,
        assertCurrent,
      });
      const selected = await prepareGatewaySessionStoreTargetsReadOnly(
        durable.map((item) => ({
          cfg: params.cfg,
          key: item.key,
          agentId: item.agentId,
          env: inventory.env,
          targetDiscoveryCache,
        })),
        prepareReads,
      );
      assertCurrent();
      return selected;
    },
    params.assertActive,
    params.signal,
  );
  for (const [offset, item] of durable.entries()) {
    results[item.index] = resolvedDurable[offset]!;
  }
  params.assertActive?.();
  return results.filter(
    (entry): entry is GatewaySessionStoreTargetWithStore => entry !== undefined,
  );
}

async function includeDirectChildEntriesInWorker(
  target: GatewaySessionStoreTargetWithStore,
  params: GatewaySessionStoreLookupParams,
): Promise<GatewaySessionStoreTargetWithStore> {
  if (!params.includeStoreChildEntries) {
    return target;
  }
  try {
    const parentKeys = new Set([target.canonicalKey, ...target.storeKeys]);
    const children = await listSessionChildEntriesReadOnly(
      {
        agentId: target.readSource?.agentId ?? target.agentId,
        storePath: target.readSource?.path ?? target.storePath,
        env: params.env,
        projection: "list",
        sessionKey: target.canonicalKey,
      },
      [...parentKeys],
    );
    for (const { sessionKey, entry } of children) {
      target.store[sessionKey] = entry;
    }
    const hintedKeys = [
      ...new Set(
        listSubagentSessionListRunsForControllers([...parentKeys]).map(
          ({ childSessionKey }) => childSessionKey,
        ),
      ),
    ].filter((key) => !target.store[key]);
    if (hintedKeys.length) {
      const retainedChildren = await readResolvedSessionEntriesInWorker(
        {
          cfg: params.cfg,
          env: params.env,
          sessionKeys: hintedKeys,
        },
        "list",
      );
      for (const { canonicalKey, entry } of retainedChildren.values()) {
        if (entry && !parentKeys.has(canonicalKey)) {
          target.store[canonicalKey] = entry;
        }
      }
    }
  } catch {}
  return target;
}

async function prepareGatewaySessionStoreReadInWorker(
  params: Parameters<typeof resolveGatewaySessionStoreTargetInWorker>[0],
  retainPlan = false,
  onSelected?: (target: GatewaySessionStoreTargetWithStore) => void,
): Promise<{ target: GatewaySessionStoreTargetWithStore; readPlan?: GatewaySessionStoreReadPlan }> {
  params.assertActive?.();
  if (isIncognitoSessionKey(params.key)) {
    const target = resolveNativeGatewaySessionStoreTargetWithStore({
      ...params,
      readOnly: true,
      projection: params.projection ?? "list",
      exactRead: true,
    });
    onSelected?.(target);
    return { target };
  }
  const { agentId, agentIds, parsedAgent, retiredOwner } = resolveLookupAgentScope(
    params.cfg,
    params,
  );
  const pointRead =
    params.pointRead &&
    agentIds.length === 1 &&
    (parsedAgent ? !retiredOwner : isConfiguredSessionStoreAgentId(params.cfg, agentId))
      ? true
      : undefined;
  const { candidates, inventory, inventoryRead } = await openGatewaySessionStoreInventory({
    cfg: params.cfg,
    agentIds,
    env: params.env,
    retainPlan,
    pointRead,
    reuseAdmittedStore: params.reuseAdmittedStore,
    signal: params.signal,
  });
  const readCustody = retainPlan
    ? candidates.map((candidate) => ({ sourcePath: candidate.path, candidates: [candidate] }))
    : undefined;
  const captured = new Map<
    GatewaySessionStoreRead,
    {
      input: SessionEntryWorkerRead;
      source: SessionEntryReadSource;
      expectedSource?: CapturedSessionEntryReadSource;
    }
  >();
  const prepared = await inventoryRead.withRead(
    async (sources, assertCurrent) => {
      const targetDiscoveryCache = buildTargetDiscoveryCache(sources, inventory.paths);
      const lookup = {
        ...params,
        cfg: params.cfg,
        key: params.key,
        env: inventory.env,
        targetDiscoveryCache,
        exactRead: retainPlan ? true : params.exactRead,
        projection: params.projection,
        preserveQualifiedAddress: params.preserveQualifiedAddress,
      };
      const prepareReads = createWorkerStoreReadPreparer({
        fallbackAgentId: agentId,
        env: inventory.env,
        pointRead,
        ordered: onSelected !== undefined,
        coalesce: false,
        signal: params.signal,
        assertCurrent,
        onCaptured: retainPlan
          ? (read, preparedRead, readSource, capturedReadSource) => {
              captured.set(read, {
                input: {
                  agentId: preparedRead.database.agentId,
                  storePath: preparedRead.database.path,
                  sessionKeys: [...read.options.exactKeys!],
                  projection: "exact",
                  env: inventory.env,
                  readCustody,
                },
                source: readSource,
                expectedSource: capturedReadSource,
              });
            }
          : undefined,
      });
      const selected =
        retainPlan || onSelected
          ? await prepareGatewaySessionStoreTargetReadPlan(lookup, prepareReads, onSelected)
          : {
              target: await prepareGatewaySessionStoreTargetReadOnly(lookup, prepareReads),
              plan: undefined,
            };
      assertCurrent();
      return selected;
    },
    params.assertActive,
    params.signal,
  );
  params.assertActive?.();
  if (!retainPlan || !prepared.plan) {
    return { target: prepared.target };
  }
  const assertCurrent = inventoryRead.assertRegistryCurrent;
  const sources = candidates.flatMap((candidate) =>
    candidate.identity ? [{ path: candidate.path, identity: candidate.identity }] : [],
  );
  const { target: initialTarget, plan } = prepared;
  const selectedSource = {
    agentId: initialTarget.agentId,
    canonicalKey: initialTarget.canonicalKey,
    storePath: initialTarget.storePath,
    readSource: initialTarget.readSource,
  };
  const reads = plan.reads.map((read) => {
    const source = captured.get(read);
    if (!source) {
      throw new Error("Prepared session lookup source is unavailable");
    }
    return { read, ...source };
  });
  const select = (
    snapshots: readonly {
      entries: readonly { sessionKey: string; entry: SessionEntry }[];
      source: SessionEntryReadSource;
      capturedReadSource?: CapturedSessionEntryReadSource;
      assertCurrent: () => void;
    }[],
  ) => {
    assertCurrent();
    if (snapshots.length !== reads.length) {
      throw new Error("Prepared session lookup facts are incomplete");
    }
    try {
      for (const [index, { read, source, expectedSource }] of reads.entries()) {
        const current = snapshots[index]!;
        current.assertCurrent();
        if (
          current.source.agentId !== source.agentId ||
          current.source.path !== source.path ||
          current.capturedReadSource?.databaseIdentity !== expectedSource?.databaseIdentity ||
          current.capturedReadSource?.databaseBirthtime !== expectedSource?.databaseBirthtime
        ) {
          throw new Error("Prepared session lookup source changed");
        }
        read.result = createGatewaySessionStore(current.entries);
        read.readSource = current.source;
        read.capturedReadSource = current.capturedReadSource;
      }
      const target = plan.resolve();
      assertCurrent();
      if (
        target.agentId !== selectedSource.agentId ||
        target.canonicalKey !== selectedSource.canonicalKey ||
        target.storePath !== selectedSource.storePath ||
        !isDeepStrictEqual(target.readSource, selectedSource.readSource)
      ) {
        throw new Error("Prepared session lookup selected another source");
      }
      return target;
    } finally {
      for (const { read } of reads) {
        read.result = undefined;
        read.readSource = undefined;
        read.capturedReadSource = undefined;
      }
    }
  };
  assertCurrent();
  for (const { read } of reads) {
    read.result = undefined;
    read.readSource = undefined;
    read.capturedReadSource = undefined;
  }
  return {
    target: initialTarget,
    readPlan: {
      reads: reads.map(({ input }) => input),
      assertCurrent,
      assertLegacyCurrent() {
        assertCurrent();
        for (const candidate of candidates) {
          assertSessionStoreReadCandidate(candidate.path, [candidate]);
        }
      },
      async revalidate() {
        await prepareSessionStoreCandidatesInWorker({ validate: { candidates, sources } });
        assertCurrent();
      },
      selectPrepared(current) {
        return select(
          current.map((read) => ({
            entries: read.result.entries,
            source: { agentId: read.database.agentId, path: read.database.path },
            capturedReadSource: read.result.source,
            assertCurrent: read.assertCurrent,
          })),
        );
      },
    },
  };
}

export async function loadGatewaySessionEntryReadOnlyInWorker(
  params: Parameters<typeof resolveGatewaySessionStoreTargetInWorker>[0] & {
    excludeInternalEffects?: boolean;
    includeStoreChildEntries?: boolean;
  },
) {
  const { excludeInternalEffects, ...lookup } = params;
  const target = await resolveGatewaySessionStoreTargetInWorker({
    ...lookup,
    projection: params.projection ?? "full",
  });
  params.assertActive?.();
  if (excludeInternalEffects) {
    omitInternalSessionEffectsEntries(target.store, target.storeKeys);
  }
  const match = findCanonicalStoreMatch(target.store, target.storeKeys);
  return {
    ...target,
    cfg: params.cfg,
    entry: match?.entry,
    legacyKey: match?.key !== target.canonicalKey ? match?.key : undefined,
  };
}

export async function prepareGatewaySessionEntryReadOnlyInWorker(
  params: Parameters<typeof loadGatewaySessionEntryReadOnlyInWorker>[0],
): Promise<{
  loaded: Awaited<ReturnType<typeof loadGatewaySessionEntryReadOnlyInWorker>>;
  readPlan?: GatewaySessionEntryReadPlan;
}> {
  const { excludeInternalEffects, ...lookup } = params;
  const { target, readPlan } = await prepareGatewaySessionStoreReadInWorker(
    {
      ...lookup,
      projection: params.projection ?? "full",
    },
    true,
  );
  params.assertActive?.();
  const select = (current: GatewaySessionStoreTargetWithStore) => {
    if (excludeInternalEffects) {
      omitInternalSessionEffectsEntries(current.store, current.storeKeys);
    }
    return findCanonicalStoreMatch(current.store, current.storeKeys);
  };
  await includeDirectChildEntriesInWorker(target, params);
  params.assertActive?.();
  const match = select(target);
  return {
    loaded: {
      ...target,
      cfg: params.cfg,
      entry: match?.entry,
      legacyKey: match?.key !== target.canonicalKey ? match?.key : undefined,
    },
    readPlan: readPlan && {
      reads: readPlan.reads,
      assertCurrent: readPlan.assertCurrent,
      assertLegacyCurrent: readPlan.assertLegacyCurrent,
      revalidate: readPlan.revalidate,
      selectPrepared: (reads) => select(readPlan.selectPrepared(reads))?.entry,
    },
  };
}
