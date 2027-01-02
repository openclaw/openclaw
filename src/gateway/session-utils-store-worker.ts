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
  const configuredAgentIds = listAgentIds(params.cfg);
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
    const parsedAgent = parseAgentSessionKey(target.key)?.agentId;
    const retiredOwner = parsedAgent && !isConfiguredSessionStoreAgentId(params.cfg, parsedAgent);
    const agentId = retiredOwner
      ? parsedAgent
      : resolveSessionStoreIdentity({
          cfg: params.cfg,
          sessionKey: target.key,
          agentId: target.agentId,
        }).agentId;
    allAgentIds.add(agentId);
    if (retiredOwner) {
      for (const id of configuredAgentIds) {
        allAgentIds.add(id);
      }
    }
    if (parsedAgent && parsedAgent !== agentId) {
      allAgentIds.add(parsedAgent);
    }
    durable.push({ index, key: target.key, agentId: target.agentId, resolvedAgentId: agentId });
  }
  const fallbackAgentId = durable[0]?.resolvedAgentId ?? "";
  if (durable.length === 0) {
    params.assertActive?.();
    return results.filter(
      (entry): entry is GatewaySessionStoreTargetWithStore => entry !== undefined,
    );
  }
  const { candidates, ...inventory } = {
    ...(await prepareSessionStorePointInventory(
      {
        config: params.cfg,
        agentIds: [...allAgentIds],
        env: { ...(params.env ?? process.env) },
        captureIdentity: isArtifactPreservingStateRead() ? undefined : false,
      },
      {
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
    undefined,
  );
  const resolvedDurable = await inventoryRead.withRead(
    async (sources, assertCurrent) => {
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
            storePath: inventory.paths.get(source.agentId)!.configured,
          },
        });
      }
      const prepareReads = async <T>(
        reads: readonly GatewaySessionStoreRead[],
        select: () => T,
      ): Promise<T> => {
        assertCurrent();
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
              { agentId: read.agentId, storePath: read.storePath, env: inventory.env },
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
        const groups = new Map<
          string,
          {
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
          }
        >();
        for (const read of pending) {
          const readAgentId = read.agentId ?? fallbackAgentId;
          const projection =
            read.options.projection === "list" ? ("list" as const) : ("exact" as const);
          const snapshotFields =
            typeof read.options.projection === "object" ? read.options.projection : undefined;
          const groupKey = `${readAgentId}\0${read.storePath}\0${projection}\0${snapshotFields ? snapshotFields.join(",") : ""}`;
          let group = groups.get(groupKey);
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
            groups.set(groupKey, group);
          }
          group.reads.push(read);
          for (const key of read.options.exactKeys!) {
            if (!group.keySet.has(key)) {
              group.keySet.add(key);
              group.sessionKeys.push(key);
            }
          }
        }
        const grouped = [...groups.values()];
        return await withSessionEntriesFromStoresInWorker(
          grouped.map((group) => ({
            agentId: group.agentId,
            storePath: group.storePath,
            sessionKeys: group.sessionKeys,
            projection: group.projection,
            snapshotFields: group.snapshotFields,
            env: inventory.env,
          })),
          (loaded) => {
            assertCurrent();
            for (const [index, group] of grouped.entries()) {
              const preparedRead = loaded[index]!;
              preparedRead.assertCurrent();
              const readSource = {
                agentId: preparedRead.database.agentId,
                path: preparedRead.database.path,
              };
              const capturedReadSource =
                preparedRead.result.snapshotSource ?? preparedRead.result.source;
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
              }
            }
            return select();
          },
          { ordered: false, signal: params.signal },
        );
      };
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
  const parsedAgent = parseAgentSessionKey(params.key)?.agentId;
  const retiredOwner = parsedAgent && !isConfiguredSessionStoreAgentId(params.cfg, parsedAgent);
  const agentId = retiredOwner
    ? parsedAgent
    : resolveSessionStoreIdentity({
        cfg: params.cfg,
        sessionKey: params.key,
        agentId: params.agentId,
        preserveQualifiedAddress: params.preserveQualifiedAddress,
      }).agentId;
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
  const agentIds = [
    agentId,
    ...(retiredOwner ? listAgentIds(params.cfg) : []),
    ...(parsedAgent && parsedAgent !== agentId ? [parsedAgent] : []),
  ];
  const pointRead =
    params.pointRead &&
    agentIds.length === 1 &&
    (parsedAgent ? !retiredOwner : isConfiguredSessionStoreAgentId(params.cfg, agentId))
      ? true
      : undefined;
  const { candidates, ...inventory } = {
    ...(await prepareSessionStorePointInventory(
      {
        config: params.cfg,
        agentIds,
        env: { ...(params.env ?? process.env) },
        captureIdentity: retainPlan || isArtifactPreservingStateRead() ? undefined : false,
      },
      {
        reuseAdmittedStore: pointRead && params.reuseAdmittedStore,
        pointRead,
        signal: params.signal,
      },
    )),
    ...(isArtifactPreservingStateRead("agent") ? { preserveSourceArtifacts: true as const } : {}),
  };
  const readCustody = retainPlan
    ? candidates.map((candidate) => ({ sourcePath: candidate.path, candidates: [candidate] }))
    : undefined;
  const inventoryRead = prepareSessionStoreTargetInventoryRead(
    { ...inventory, candidates },
    undefined,
    undefined,
    undefined,
    pointRead,
  );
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
            storePath: inventory.paths.get(source.agentId)!.configured,
          },
        });
      }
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
      const prepareReads = async <T>(
        reads: readonly GatewaySessionStoreRead[],
        select: () => T,
      ) => {
        assertCurrent();
        const pending = reads.filter((read) => read.result === undefined);
        if (pending.some((read) => read.options.exactKeys === undefined)) {
          const readNext = async (index: number): Promise<T> => {
            const read = pending[index];
            if (!read) {
              return select();
            }
            return withSessionStoreReaderInWorker(
              { agentId: read.agentId ?? agentId, storePath: read.storePath, env: inventory.env },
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
        return await withSessionEntriesFromStoresInWorker(
          pending.map((read) => ({
            agentId: read.agentId ?? agentId,
            storePath: read.storePath,
            sessionKeys: read.options.exactKeys!,
            projection: read.options.projection === "list" ? ("list" as const) : ("exact" as const),
            snapshotFields:
              typeof read.options.projection === "object" ? read.options.projection : undefined,
            env: inventory.env,
            pointRead,
          })),
          (loaded) => {
            assertCurrent();
            for (const [index, read] of pending.entries()) {
              const preparedRead = loaded[index]!;
              read.result = createGatewaySessionStore(preparedRead.result.entries);
              read.readSource = {
                agentId: preparedRead.database.agentId,
                path: preparedRead.database.path,
              };
              preparedRead.assertCurrent();
              read.capturedReadSource =
                preparedRead.result.snapshotSource ?? preparedRead.result.source;
              if (retainPlan) {
                captured.set(read, {
                  input: {
                    agentId: preparedRead.database.agentId,
                    storePath: preparedRead.database.path,
                    sessionKeys: [...read.options.exactKeys!],
                    projection: "exact",
                    env: inventory.env,
                    readCustody,
                  },
                  source: read.readSource,
                  expectedSource: read.capturedReadSource,
                });
              }
            }
            return select();
          },
          { ordered: onSelected !== undefined, signal: params.signal },
        );
      };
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
