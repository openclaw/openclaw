import { AsyncLocalStorage } from "node:async_hooks";
import { isDeepStrictEqual } from "node:util";
import { getFsSafeNativeConfig } from "@openclaw/fs-safe/config";
import { getAgentWorkspaceAccess } from "../../agents/workspace-access.js";
import { getRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { throwSettledAggregate } from "../../infra/error-graph-internal.js";
import { observeOwnedDirectory } from "../../infra/owned-directory-observation.js";
import { isPathInside } from "../../infra/path-guards.js";
import { runtimeProcessEntrypoints } from "../../infra/runtime-process-entrypoints.js";
import { resolveRuntimeWorkerUrl } from "../../infra/runtime-worker-url.js";
import { createOwnedWorkerTaskPool } from "../../infra/worker-task-pool.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { PluginMetadataSnapshot } from "../../plugins/plugin-metadata-snapshot.types.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { getOrCreatePromise } from "../../shared/lazy-promise.js";
import type { readWorkspaceSkillStatusFacts } from "../discovery/status-files.js";
import type { Skill } from "../loading/skill-contract.js";
import { resolveSkillDiscoveryLimits } from "../loading/skill-root-discovery.js";
import type { SkillSnapshotProjectionInput } from "../loading/skill-snapshot-projection.js";
import {
  splitSkillSourcePlan,
  type WorkspaceSkillSourcePlanOptions,
} from "../loading/workspace-skill-sources.js";
import type {
  WorkspaceSkillSourcePlan,
  WorkspaceSkillSourceRequest,
  WorkspaceSkillSources,
} from "../loading/workspace-skill-sources.types.js";
import { SKILLS_DISCOVERY_KEY, type SkillSnapshot } from "../types.js";
import { createSkillsFilesystemOperations } from "./discovery-filesystem.js";
import {
  captureSkillsDiscoveryEnvironment,
  type SkillsDiscoveryEnvironment,
  type SkillsDiscoveryInput,
  type SkillsDiscoveryResult,
  type SkillsDiscoveryOutput,
  type SkillsDiscoverySourceSelection,
  type SkillsSourcePlanInput,
} from "./discovery-worker-contract.js";
import {
  captureSkillsSourcePlanInput,
  type SkillsWatcherParams,
} from "./discovery-worker-input.js";
import {
  closeRemoteSkillsWatchers,
  disposeRemoteSkillsWatcher,
  ensureRemoteSkillsWatcher,
} from "./refresh-remote.js";
import {
  bumpSkillsSnapshotVersion,
  getSkillsResourceVersion,
  markSkillsSupportingFilesChanged,
  notifySkillsWatchAvailable,
  resetSkillsRefreshStateForTest,
} from "./refresh-state.js";
import { prepareSkillReadIndex } from "./skill-read-index.js";
export { registerSkillsChangeListener } from "./refresh-state.js";

const log = createSubsystemLogger("gateway/skills");
const runInDiscoveryContext = AsyncLocalStorage.snapshot();
const SAFETY_REFRESH_MS = 30 * 60_000;
const MAX_SOURCES = 128;
const STALLED_AFTER_MS = 1_000;
type Scan = {
  progress: Promise<void>;
  refreshEpoch: number;
  generations?: Map<string, number>;
  droppedResults?: Map<string, WorkspaceSkillSources>;
};
type Source = {
  selection: SkillsDiscoverySourceSelection;
  workspaceDir: string;
  environment: SkillsDiscoveryEnvironment;
  watch: boolean;
  dirty: boolean;
  changeGeneration: number;
  publishedGeneration: number;
  publishedRefreshEpoch: number;
  scan?: Scan;
  sources?: WorkspaceSkillSources;
  fingerprint?: string;
  syncedContentDigest?: string;
  syncedContentStamp?: string;
  syncedContentVersion?: number;
  unavailable?: boolean;
  watchDirectories?: string[];
  observations: Map<string, ReturnType<typeof observeOwnedDirectory>>;
  retiredBy?: "refresh" | "shutdown";
};
type DiscoveryState = {
  catalog: Map<string, Skill>;
  sources: Map<string, Source>;
  plans: Map<string, Promise<{ plan: WorkspaceSkillSourcePlan; input: SkillsSourcePlanInput }>>;
  pool?: ReturnType<typeof createOwnedWorkerTaskPool<SkillsDiscoveryInput, SkillsDiscoveryOutput>>;
  refreshTimer?: ReturnType<typeof setTimeout>;
  scan?: Scan;
  refreshEpoch: number;
  closing?: Promise<void>;
};

const state = resolveGlobalSingleton<DiscoveryState>(
  SKILLS_DISCOVERY_KEY,
  () => ({ sources: new Map(), plans: new Map(), catalog: new Map(), refreshEpoch: 0 }),
  () => closeSkillsWatchers(),
);

function shareCatalogSkill(skill: Skill): Skill {
  const key = JSON.stringify([
    skill.filePath,
    skill.sourceInfo,
    skill.discoveryRoot,
    skill.fileHost,
    skill.source,
  ]);
  const previous = state.catalog.get(key);
  if (previous === skill || (previous && isDeepStrictEqual(previous, skill))) {
    return previous;
  }
  Object.freeze(skill.sourceInfo);
  if (skill.discoveryRoot) {
    Object.freeze(skill.discoveryRoot);
  }
  if (skill.resourceRootIdentity) {
    Object.freeze(skill.resourceRootIdentity);
  }
  state.catalog.set(key, Object.freeze(skill));
  if (state.catalog.size > 4096) {
    state.catalog.delete(state.catalog.keys().next().value!);
  }
  return skill;
}

function pool() {
  return (state.pool ??= runInDiscoveryContext(() =>
    createOwnedWorkerTaskPool<SkillsDiscoveryInput, SkillsDiscoveryOutput>(
      {
        workerUrl: resolveRuntimeWorkerUrl(runtimeProcessEntrypoints.skillsDiscovery),
        workerClass: "singleton",
        burstIdleTimeoutMs: 5_000,
      },
      { stalledTasks: { afterMs: STALLED_AFTER_MS, extraWorkers: 2 } },
    ),
  ));
}

export const {
  prepareSkillResourceRoot,
  prepareSandboxMounts,
  prepareSandboxMountSources,
  runSkillLibraryFilesystemTask,
  syncSkillsFilesystem,
  prepareSandboxFsContext,
  prepareSandboxFsPath,
} = createSkillsFilesystemOperations(async () => {
  if (state.closing) {
    await state.closing;
  }
  return pool();
});

function markSourceDirty(source: Source) {
  source.dirty = true;
  source.changeGeneration += 1;
}

function observeSource(source: Source) {
  if (
    !source.watch ||
    !source.watchDirectories ||
    getRuntimeConfigSnapshot()?.skills?.load?.watch === false
  ) {
    return;
  }
  const directories = new Set(source.watchDirectories);
  for (const [directory, observation] of source.observations) {
    if (!directories.has(directory)) {
      observation.close();
      source.observations.delete(directory);
    }
  }
  for (const directory of directories) {
    if (!source.observations.has(directory)) {
      const watchRoot =
        process.platform === "win32"
          ? [source.workspaceDir, source.selection.request.executionWorkspaceDir]
              .filter((root): root is string => Boolean(root && isPathInside(root, directory)))
              .toSorted((a, b) => a.length - b.length)[0]
          : undefined;
      source.observations.set(
        directory,
        observeOwnedDirectory(
          directory,
          () => {
            markSourceDirty(source);
            state.refreshTimer ??= runInDiscoveryContext(() =>
              setTimeout(() => {
                state.refreshTimer = undefined;
                void scanDirtySources().catch((error: unknown) =>
                  log.warn(`passive skills refresh failed: ${String(error)}`),
                );
              }, 50).unref(),
            );
          },
          { recursive: true, reconcileIntervalMs: SAFETY_REFRESH_MS, watchRoot },
        ),
      );
    }
  }
}

function closeSource(source: Source) {
  for (const observation of source.observations.values()) {
    observation.close();
  }
  source.observations.clear();
}

async function scanDirtySources(): Promise<void> {
  if (state.closing) {
    throw new Error("Skills discovery is closing");
  }
  await Promise.all([...state.sources].map(([key, source]) => settleSource({ key, source })));
}

async function settleSource({ key, source }: { key: string; source: Source }): Promise<void> {
  while (state.sources.get(key) === source && (source.dirty || source.scan)) {
    await (findWorkspaceScan(source) ?? state.scan ?? startScan()).progress;
  }
}

async function settlePublishedSource({
  key,
  source,
}: {
  key: string;
  source: Source;
}): Promise<WorkspaceSkillSources | undefined> {
  const requiredGeneration = source.changeGeneration;
  while (state.sources.get(key) === source) {
    if (
      source.sources &&
      source.publishedGeneration >= requiredGeneration &&
      source.publishedRefreshEpoch === state.refreshEpoch
    ) {
      return undefined;
    }
    const scan = source.scan ?? findWorkspaceScan(source) ?? state.scan ?? startScan();
    await scan.progress;
    const dropped = scan.droppedResults?.get(key);
    const droppedGeneration = scan.generations?.get(key);
    if (
      dropped &&
      droppedGeneration !== undefined &&
      droppedGeneration >= requiredGeneration &&
      scan.refreshEpoch === state.refreshEpoch &&
      state.sources.get(key) === source
    ) {
      return dropped;
    }
  }
  return undefined;
}

function findWorkspaceScan({ workspaceDir }: Source): Scan | undefined {
  return [...state.sources.values()].find(
    (source) => source.workspaceDir === workspaceDir && source.scan,
  )?.scan;
}

function listWaitingSources() {
  return [...state.sources].filter(([, source]) => source.dirty && !findWorkspaceScan(source));
}

function startScan(): Scan {
  const selected = listWaitingSources();
  let progress = trackProgress();
  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  let scanningWorkspace: string | undefined;
  const scan: Scan = {
    progress: progress.promise,
    refreshEpoch: state.refreshEpoch,
    droppedResults: new Map(),
  };
  const releasedRequests = new Int32Array(
    new SharedArrayBuffer(selected.length * Int32Array.BYTES_PER_ELEMENT),
  );
  const work = runInDiscoveryContext(async () => {
    const resourceVersions = new Map(
      selected.map(([, source]) => [
        source.workspaceDir,
        getSkillsResourceVersion(source.workspaceDir),
      ]),
    );
    const scanGenerations = new Map(
      selected.map(([key, source]) => [key, source.changeGeneration]),
    );
    scan.generations = scanGenerations;
    for (const [, source] of selected) {
      source.dirty = false;
      source.scan = scan;
    }
    let results: SkillsDiscoveryResult[];
    try {
      const response = await pool().run(
        {
          kind: "scan",
          nativeMode: getFsSafeNativeConfig().mode,
          requests: selected.map(([key, source]) => ({
            key,
            environment: source.environment,
            selection: source.selection,
          })),
          released: releasedRequests,
          path: process.env.PATH,
        },
        {
          timeoutMs: 120_000,
          onNotification: (key) => {
            scanningWorkspace = selected.find(([selectedKey]) => selectedKey === key)?.[1]
              .workspaceDir;
            clearTimeout(stallTimer);
            stallTimer = setTimeout(releaseStalledScan, STALLED_AFTER_MS).unref();
          },
        },
      );
      if (response.kind !== "scan") {
        throw new Error("Unexpected Skills discovery response");
      }
      results = response.results;
    } catch (error) {
      for (const [key, source] of selected) {
        if (state.sources.get(key) !== source || source.scan !== scan) {
          continue;
        }
        markSourceDirty(source);
        if (!state.closing && !source.unavailable) {
          source.unavailable = true;
          bumpSkillsSnapshotVersion({
            workspaceDir: source.workspaceDir,
            reason: "watch-unavailable",
          });
        }
      }
      throw error;
    }
    if (state.closing) {
      return;
    }
    const changed = new Set<string>();
    const syncedContentChanged = new Set<string>();
    const previouslyObserved = [...state.sources.values()].filter(
      (source) => source.sources || source.unavailable,
    );
    const currentObservations: Source[] = [];
    const recovered: Source[] = [];
    for (const result of results) {
      const source = state.sources.get(result.key);
      if (
        !source ||
        source !== selected.find(([key]) => key === result.key)?.[1] ||
        source.scan !== scan
      ) {
        continue;
      }
      if (source.dirty) {
        for (const entry of [...result.sources.entries, ...result.sources.executionEntries]) {
          entry.skill = shareCatalogSkill(entry.skill);
        }
        scan.droppedResults?.set(result.key, result.sources);
        // Publish the covering scan instead of leaving the older catalog in
        // place: a newer edit is already pending (dirty stays set, so the
        // follow-up scan still runs and replaces this), but readers that
        // settle against this scan must observe its contents, not the
        // catalog from before the request.
        if (source.fingerprint !== undefined && source.fingerprint !== result.fingerprint) {
          changed.add(source.workspaceDir);
        }
        source.sources = result.sources;
        source.publishedGeneration = scanGenerations.get(result.key) ?? source.changeGeneration;
        source.publishedRefreshEpoch = scan.refreshEpoch;
        source.fingerprint = result.fingerprint;
        continue;
      }
      if (source.fingerprint !== undefined && source.fingerprint !== result.fingerprint) {
        changed.add(source.workspaceDir);
      }
      const resourceVersion = getSkillsResourceVersion(source.workspaceDir);
      const current = resourceVersions.get(source.workspaceDir) === resourceVersion;
      const { syncedContentDigest: digest, syncedContentStamp: stamp } = result;
      const contentChanged = digest === undefined || source.syncedContentDigest !== digest;
      if (contentChanged) {
        const peers =
          current && stamp !== undefined && !source.sources && !source.unavailable
            ? previouslyObserved.filter((peer) => peer.workspaceDir === source.workspaceDir)
            : [];
        if (
          peers.length === 0 ||
          peers.some(
            (peer) =>
              peer.unavailable ||
              peer.syncedContentVersion !== resourceVersion ||
              peer.syncedContentDigest !== digest ||
              peer.syncedContentStamp !== stamp ||
              peer.fingerprint !== result.fingerprint,
          )
        ) {
          syncedContentChanged.add(source.workspaceDir);
        }
      }
      if (
        current &&
        stamp !== undefined &&
        (contentChanged ||
          (source.syncedContentStamp === stamp && source.syncedContentVersion === resourceVersion))
      ) {
        currentObservations.push(source);
      } else {
        source.syncedContentVersion = undefined;
      }
      source.syncedContentDigest = digest;
      source.syncedContentStamp = stamp;
      if (source.unavailable) {
        source.unavailable = false;
        recovered.push(source);
      }
      if (result.plan && source.selection.plan) {
        const input = source.selection.plan.input;
        state.plans.set(JSON.stringify(input), Promise.resolve({ plan: result.plan, input }));
      }
      for (const entry of [...result.sources.entries, ...result.sources.executionEntries]) {
        entry.skill = shareCatalogSkill(entry.skill);
      }
      source.sources = result.sources;
      source.publishedGeneration = scanGenerations.get(result.key) ?? source.changeGeneration;
      source.publishedRefreshEpoch = scan.refreshEpoch;
      source.fingerprint = result.fingerprint;
      source.watchDirectories = result.watchDirectories;
      observeSource(source);
    }
    while (state.plans.size > MAX_SOURCES) {
      state.plans.delete(state.plans.keys().next().value!);
    }
    for (const workspaceDir of syncedContentChanged) {
      markSkillsSupportingFilesChanged({ workspaceDir });
    }
    for (const workspaceDir of changed) {
      bumpSkillsSnapshotVersion({ workspaceDir, reason: "watch" });
    }
    for (const source of currentObservations) {
      source.syncedContentVersion = getSkillsResourceVersion(source.workspaceDir);
    }
    for (const source of recovered) {
      notifySkillsWatchAvailable({
        workspaceDir: source.workspaceDir,
      });
    }
    finishScan();
    if (!state.scan && listWaitingSources().length) {
      startScan();
    }
  }).finally(finishScan);
  function finishScan() {
    clearTimeout(stallTimer);
    for (const [, source] of selected) {
      if (source.scan === scan) {
        source.scan = undefined;
      }
    }
    if (state.scan === scan) {
      state.scan = undefined;
    }
  }
  function releaseStalledScan() {
    for (const [index, [, source]] of selected.entries()) {
      if (source.scan === scan && source.workspaceDir !== scanningWorkspace) {
        Atomics.store(releasedRequests, index, 1);
        source.scan = undefined;
        markSourceDirty(source);
      }
    }
    if (state.scan === scan) {
      state.scan = undefined;
    }
    const released = progress;
    progress = trackProgress();
    scan.progress = progress.promise;
    released.resolve();
  }
  function trackProgress() {
    const next = Promise.withResolvers<void>();
    next.promise.catch(() => {});
    return next;
  }
  void work.then(
    () => progress.resolve(),
    (error: unknown) => progress.reject(error),
  );
  state.scan = scan;
  return scan;
}

async function registerSource(selection: SkillsDiscoverySourceSelection, watch?: boolean) {
  if (state.closing) {
    await state.closing;
  }
  const environment = selection.plan?.input.environment ?? captureSkillsDiscoveryEnvironment();
  const { request } = selection;
  const key = JSON.stringify(
    selection.plan
      ? { ...request, sourcePlan: undefined, plan: selection.plan }
      : { ...request, environment },
  );
  let source = state.sources.get(key);
  if (!source) {
    if (state.sources.size >= MAX_SOURCES) {
      const oldestKey = state.sources.keys().next().value!;
      const oldest = state.sources.get(oldestKey)!;
      closeSource(oldest);
      state.sources.delete(oldestKey);
      bumpSkillsSnapshotVersion({
        workspaceDir: oldest.workspaceDir,
        reason: "watch",
      });
    }
    source = {
      selection,
      workspaceDir:
        selection.kind === "planned"
          ? selection.plan.input.workspaceDir
          : selection.request.sourcePlan.workspaceDir,
      environment,
      watch: watch !== false,
      dirty: true,
      changeGeneration: 0,
      publishedGeneration: -1,
      publishedRefreshEpoch: -1,
      observations: new Map(),
    };
    state.sources.set(key, source);
  } else {
    source.watch ||= watch !== false;
    state.sources.delete(key);
    state.sources.set(key, source);
  }
  observeSource(source);
  return { key, source };
}

function readRegisteredSource({ key, source }: Awaited<ReturnType<typeof registerSource>>) {
  if (state.sources.get(key) !== source || !source.sources) {
    throw new Error("Skills discovery was retired before publication");
  }
  return source.sources;
}

async function publishRegisteredSource(
  registration: Awaited<ReturnType<typeof registerSource>>,
  retried = false,
): Promise<WorkspaceSkillSources> {
  const { source } = registration;
  if (
    source.dirty ||
    !source.sources ||
    source.publishedGeneration < source.changeGeneration ||
    source.publishedRefreshEpoch !== state.refreshEpoch
  ) {
    const settled = await settlePublishedSource(registration).catch((error: unknown) => {
      if (source.retiredBy !== "refresh") {
        throw error;
      }
      return undefined;
    });
    if (settled) {
      return settled;
    }
  }
  if (!retried && source.retiredBy === "refresh") {
    return publishRegisteredSource(await registerSource(source.selection, source.watch), true);
  }
  return readRegisteredSource(registration);
}

export async function prepareLocalSkillSources(
  request: WorkspaceSkillSourceRequest,
  options: { watch?: boolean; plan?: SkillsDiscoverySourceSelection["plan"] } = {},
): Promise<WorkspaceSkillSources> {
  return publishRegisteredSource(
    await registerSource({ kind: "selected", request, plan: options.plan }, options.watch),
  );
}

export async function prepareSkillSourcePlan(
  workspaceDir: string,
  options: WorkspaceSkillSourcePlanOptions = {},
) {
  if (state.closing) {
    await state.closing;
  }
  const input = captureSkillsSourcePlanInput(workspaceDir, options);
  const key = JSON.stringify(input);
  if (!state.plans.has(key)) {
    for (const [sourceKey, source] of state.sources) {
      if (
        (state.scan || source.scan) &&
        source.workspaceDir === workspaceDir &&
        source.selection.plan &&
        JSON.stringify(source.selection.plan.input) === key
      ) {
        await settleSource({ key: sourceKey, source });
        break;
      }
    }
  }
  return getOrCreatePromise(
    state.plans,
    key,
    () => {
      if (state.plans.size >= MAX_SOURCES) {
        state.plans.delete(state.plans.keys().next().value!);
      }
      return pool()
        .run({ kind: "plan", input }, { timeoutMs: 120_000 })
        .then((result) => {
          if (result.kind !== "plan") {
            throw new Error("Unexpected Skills source plan response");
          }
          return { plan: result.plan, input };
        });
    },
    { cacheRejections: false },
  );
}

export async function projectSkillSnapshot(
  input: SkillSnapshotProjectionInput,
): Promise<SkillSnapshot> {
  const nativeMode = getFsSafeNativeConfig().mode;
  if (state.closing) {
    await state.closing;
  }
  const result = await pool().run(
    {
      kind: "project",
      input,
      environment: captureSkillsDiscoveryEnvironment(),
      nativeMode,
    },
    { timeoutMs: 120_000 },
  );
  if (result.kind !== "project") {
    throw new Error("Unexpected Skills projection response");
  }
  const skills = input.eligible.map(({ skill }, index) =>
    shareCatalogSkill({ ...skill, resourceRootIdentity: result.resourceRoots[index] }),
  );
  const snapshot = {
    ...result.snapshot,
    resolvedSkills: result.resolvedIndices.map((index) => skills[index]!),
    discoverySkills: result.discoveryIndices.map((index) => skills[index]!),
  };
  prepareSkillReadIndex(snapshot);
  return snapshot;
}

export async function prepareSkillStatusFacts(
  input: Parameters<typeof readWorkspaceSkillStatusFacts>[0],
) {
  if (state.closing) {
    await state.closing;
  }
  const result = await pool().run(
    { kind: "status", input, environment: captureSkillsDiscoveryEnvironment() },
    { timeoutMs: 120_000 },
  );
  if (result.kind !== "status") {
    throw new Error("Unexpected Skills status response");
  }
  return result.facts;
}

async function registerSkillsWatcher(params: SkillsWatcherParams) {
  if (state.closing) {
    await state.closing;
  }
  const access = getAgentWorkspaceAccess(params.workspaceDir, "loadSkills");
  const watcherKey = JSON.stringify([
    params.workspaceDir,
    params.executionWorkspaceDir,
    params.executionWorkspaceFileHost,
  ]);
  if (!access?.loadSkills && !params.sourcePlan) {
    await disposeRemoteSkillsWatcher(watcherKey);
    return registerSource(
      {
        kind: "planned",
        request: {
          executionWorkspaceDir: params.executionWorkspaceDir,
          limits: resolveSkillDiscoveryLimits(params.config),
          additionalBins: [],
        },
        plan: { input: captureSkillsSourcePlanInput(params.workspaceDir, params) },
      },
      params.config?.skills?.load?.watch,
    );
  }
  const prepared = params.sourcePlan
    ? undefined
    : await prepareSkillSourcePlan(params.workspaceDir, params);
  const plan = params.sourcePlan ?? prepared!.plan;
  const split = access?.loadSkills ? splitSkillSourcePlan(plan, params) : undefined;
  if (split && params.config?.skills?.load?.watch !== false) {
    await ensureRemoteSkillsWatcher({
      watcherKey,
      workspaceDir: params.workspaceDir,
      executionWorkspaceDir: split.workspaceExecutionWorkspaceDir,
      access: access!,
      sourcePlan: split.workspacePlan,
    });
  } else {
    await disposeRemoteSkillsWatcher(watcherKey);
  }
  return registerSource(
    {
      kind: "selected",
      request: {
        sourcePlan: split?.gatewayPlan ?? plan,
        executionWorkspaceDir: split
          ? split.gatewayExecutionWorkspaceDir
          : params.executionWorkspaceDir,
        limits: resolveSkillDiscoveryLimits(params.config),
        additionalBins: [],
      },
      plan: prepared
        ? { input: prepared.input, ...(split ? { scope: "gateway" as const } : {}) }
        : undefined,
    },
    params.config?.skills?.load?.watch,
  );
}

export async function ensureSkillsWatcher(params: SkillsWatcherParams): Promise<void> {
  await publishRegisteredSource(await registerSkillsWatcher(params));
}

export async function refreshSkillsDiscovery(
  params: {
    workspaceDir?: string;
    config?: OpenClawConfig;
    pluginMetadataSnapshot?: PluginMetadataSnapshot;
    reason?: "manual" | "workshop" | "config-change";
  } = {},
): Promise<void> {
  state.refreshEpoch += 1;
  if (params.reason === "config-change") {
    await resetSkillsDiscoverySources(false);
  }
  for (const source of state.sources.values()) {
    markSourceDirty(source);
  }
  if (params.config) {
    const { listAgentIds, resolveAgentWorkspaceDir } =
      await import("../../agents/agent-scope-config.js");
    const agentIds = listAgentIds(params.config);
    for (let offset = 0; offset < agentIds.length; offset += MAX_SOURCES) {
      const registrations = await Promise.all(
        agentIds.slice(offset, offset + MAX_SOURCES).map((agentId) =>
          registerSkillsWatcher({
            workspaceDir: resolveAgentWorkspaceDir(params.config!, agentId),
            config: params.config,
            pluginMetadataSnapshot: params.pluginMetadataSnapshot,
            agentId,
          }),
        ),
      );
      await scanDirtySources();
      registrations.forEach(readRegisteredSource);
    }
  } else {
    if (!state.sources.size && params.workspaceDir) {
      await registerSkillsWatcher({
        workspaceDir: params.workspaceDir,
        pluginMetadataSnapshot: params.pluginMetadataSnapshot,
      });
    }
    await scanDirtySources();
  }
  bumpSkillsSnapshotVersion({
    workspaceDir: params.workspaceDir,
    reason: params.reason ?? "manual",
  });
}

async function resetSkillsDiscoverySources(
  retireWorker: boolean,
  resetState = false,
): Promise<void> {
  if (state.closing) {
    await state.closing;
    if (!retireWorker || !state.pool) {
      return;
    }
  }
  clearTimeout(state.refreshTimer);
  state.refreshTimer = undefined;
  const activePool = retireWorker ? state.pool : undefined;
  if (retireWorker) {
    state.pool = undefined;
  }
  for (const source of state.sources.values()) {
    closeSource(source);
    source.retiredBy = retireWorker ? "shutdown" : "refresh";
  }
  state.sources.clear();
  state.plans.clear();
  if (retireWorker) {
    state.catalog.clear();
  }
  state.closing = Promise.allSettled([
    state.scan?.progress.catch(() => {}),
    activePool?.close(),
    closeRemoteSkillsWatchers(),
  ])
    .then((results) => {
      if (resetState) {
        resetSkillsRefreshStateForTest();
      }
      throwSettledAggregate(results, "Skills discovery shutdown failed");
    })
    .finally(() => {
      state.closing = undefined;
    });
  return state.closing;
}

export function closeSkillsWatchers(resetState = false): Promise<void> {
  return resetSkillsDiscoverySources(true, resetState);
}

export const detachSkillsWatchers = closeSkillsWatchers;
