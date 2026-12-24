import { randomUUID } from "node:crypto";
import path from "node:path";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { resolveIdentityPathViaExistingAncestorSync } from "../infra/path-existence.js";
import { enqueueKeyedTask } from "../plugin-sdk/keyed-async-queue.js";
import { createCorePluginStateKeyedStore } from "../plugin-state/plugin-state-store.js";
import { remappedHistoryKey, resourceWorkspaceKey } from "./memory-artifact-identity.js";
import {
  isCuratedMemoryArtifactPath,
  normalizeMemoryArtifactRelativePath,
} from "./memory-artifact-path.js";

const MEMORY_ARTIFACT_PROVENANCE_OWNER_ID = "core:memory-artifact-provenance";
const MEMORY_ARTIFACT_PROVENANCE_NAMESPACE = "workspace-files";
const MEMORY_ARTIFACT_PROVENANCE_MAX_ENTRIES = 50_000;

export type MemoryArtifactOriginClass = "agent" | "untrusted";

export type MemoryArtifactProvenance = {
  fileHash: string;
  originClass: MemoryArtifactOriginClass;
  observedAt: number;
  sessionId?: string;
  sessionKey?: string;
};

export type MemoryArtifactQuarantineScope = "hash" | "path";
export type MemoryArtifactProvenanceObservation = MemoryArtifactProvenance & {
  // Null records an explicitly logical observation, not a path under a later host root.
  historyPath?: string | null;
  historyCreatedAt?: number;
  quarantineMatchScope?: MemoryArtifactQuarantineScope;
  observationSequence?: number;
};

export type StoredMemoryArtifactProvenance = MemoryArtifactProvenanceObservation & {
  version: 1;
  workspaceKey: string;
  relativePath: string;
  reservationId: string;
  ownProvenanceAbsent?: true;
  inheritedQuarantines?: Array<
    MemoryArtifactProvenanceObservation & { pendingBeforeHash?: string; matchesAnyContent?: true }
  >;
  pendingWrite?: {
    beforeHash: string;
    previous?: MemoryArtifactProvenanceObservation;
  };
};

const resourceInitializations = new Map<string, Promise<void>>();
const legacySnapshots = new Map<string, Promise<void>>();

export function resolveMemoryArtifactQuarantineScope(
  record: { quarantineMatchScope?: MemoryArtifactQuarantineScope; matchesAnyContent?: true },
  relativePath: string,
  inherited = false,
): MemoryArtifactQuarantineScope {
  return (
    record.quarantineMatchScope ??
    (record.matchesAnyContent || (!inherited && !isCuratedMemoryArtifactPath(relativePath))
      ? "path"
      : "hash")
  );
}

type StoredMemoryArtifactResourceIdentity = {
  version: 1;
  id: string;
  hostRoot?: string | null;
  previousHostRoots?: string[];
};

function openMemoryArtifactResourceIdentities() {
  return createCorePluginStateKeyedStore<StoredMemoryArtifactResourceIdentity>({
    ownerId: MEMORY_ARTIFACT_PROVENANCE_OWNER_ID,
    namespace: "workspace-resource-identities",
    maxEntries: MEMORY_ARTIFACT_PROVENANCE_MAX_ENTRIES,
    overflowPolicy: "reject-new",
  });
}

function validateResourceIdentity(key: string, value: StoredMemoryArtifactResourceIdentity) {
  if (
    value?.version !== 1 ||
    typeof value.id !== "string" ||
    !value.id.trim() ||
    value.id.length > 4096 ||
    value.id.includes("\0") ||
    resourceWorkspaceKey("", value.id) !== key ||
    (value.hostRoot !== undefined &&
      value.hostRoot !== null &&
      (typeof value.hostRoot !== "string" ||
        !path.isAbsolute(value.hostRoot) ||
        value.hostRoot.includes("\0")))
  ) {
    throw new Error("Invalid stored workspace memory resource identity");
  }
  return value.id;
}

export async function retainMemoryArtifactResourceIdentity(
  resourceId: string,
  hostRoot?: string | null,
): Promise<void> {
  const key = resourceWorkspaceKey("", resourceId);
  const value = {
    version: 1 as const,
    id: resourceId,
    ...(hostRoot !== undefined ? { hostRoot } : {}),
  };
  validateResourceIdentity(key, value);
  const store = openMemoryArtifactResourceIdentities();
  let observation = await store.observe(key);
  for (;;) {
    const stored = observation.value;
    if (stored) {
      validateResourceIdentity(key, stored);
      if (hostRoot === undefined || stored.hostRoot === hostRoot) {
        return;
      }
    }
    if (stored && hostRoot !== undefined) {
      await preserveMemoryArtifactResourceMappingQuarantine(resourceId, stored.hostRoot);
    }
    const previousHostRoots = new Set(stored?.previousHostRoots ?? []);
    if (stored?.hostRoot) {
      previousHostRoots.add(stored.hostRoot);
    }
    const result = await store.compareAndApply(key, observation.comparison, {
      operation: "update",
      action: "set",
      value: previousHostRoots.size
        ? { ...value, previousHostRoots: [...previousHostRoots] }
        : value,
    });
    if (result.status !== "conflict") {
      return;
    }
    observation = result.current;
  }
}

async function preserveMemoryArtifactResourceMappingQuarantine(
  resourceId: string,
  previousHostRoot: string | null | undefined,
) {
  const store = openMemoryArtifactProvenanceStore(resourceId);
  const workspaceKey = resourceWorkspaceKey("", resourceId);
  const history = createCorePluginStateKeyedStore<StoredMemoryArtifactProvenance>({
    ownerId: MEMORY_ARTIFACT_PROVENANCE_OWNER_ID,
    namespace: `workspace-remap-history-${workspaceKey}`,
    // Historical reservations accumulate across generations, unlike the bounded live view.
    retention: "retained",
  });
  // Imported aliases have no physical path of their own. Pin their original projection
  // before the identity CAS; retries must not move an already pinned alias.
  const markers = openResourceInitializationMarkers();
  for (const entry of await markers.entriesInKeyRange({
    keyStartInclusive: `${workspaceKey}:`,
    keyEndExclusive: `${workspaceKey};`,
    limit: Number.MAX_SAFE_INTEGER,
    order: "asc",
  })) {
    let marker = await markers.observe(entry.key);
    while (marker.value?.version === 1 && marker.value.historyHostRoot === undefined) {
      const result = await markers.compareAndApply(entry.key, marker.comparison, {
        operation: "update",
        action: "set",
        value: { ...marker.value, historyHostRoot: previousHostRoot ?? null },
      });
      if (result.status !== "conflict") {
        break;
      }
      marker = result.current;
    }
  }

  for (const entry of await store.entries()) {
    let observation = await store.observe(entry.key);
    for (;;) {
      const current = normalizeStoredProvenance(observation.value, {
        workspaceKey,
        relativePath: entry.value.relativePath,
      });
      if (!current) {
        break;
      }
      const recoverySequence = previousHostRoot
        ? await readMemoryArtifactHostRecoverySequence(
            path.join(previousHostRoot, current.relativePath),
          )
        : -1;
      const observationSequence = await allocateMemoryArtifactObservationSequence();
      // The V1 protection follows the resource; the historical write does not.
      const historyPath = (record: MemoryArtifactProvenanceObservation) =>
        record.historyPath !== undefined
          ? record.historyPath
          : previousHostRoot
            ? path.join(previousHostRoot, current.relativePath)
            : null;
      const previous = current.pendingWrite?.previous;
      const historyCreatedAt = current.historyCreatedAt ?? entry.createdAt;
      // Recovery retires live authority, not the writes that memory forget must still find.
      // Capture the original observations before filtering or assigning the new sequence.
      if (entry.key === `${workspaceKey}:${sha256Hex(current.relativePath)}`) {
        const historical = (record: MemoryArtifactProvenanceObservation) => ({
          ...toPublicProvenance(record),
          historyPath: historyPath(record),
        });
        await history.registerIfAbsent(
          remappedHistoryKey(workspaceKey, current.relativePath, current.reservationId),
          {
            version: 1,
            workspaceKey,
            relativePath: current.relativePath,
            reservationId: current.reservationId,
            historyCreatedAt,
            ...historical(current),
            ...(current.ownProvenanceAbsent ? { ownProvenanceAbsent: true } : {}),
            ...(current.inheritedQuarantines
              ? { inheritedQuarantines: current.inheritedQuarantines.map(historical) }
              : {}),
            ...(current.pendingWrite && previous
              ? {
                  pendingWrite: {
                    beforeHash: current.pendingWrite.beforeHash,
                    previous: historical(previous),
                  },
                }
              : {}),
          },
        );
      }
      const pinned = (record: MemoryArtifactProvenanceObservation) => ({
        historyPath: historyPath(record),
        observationSequence,
      });
      const ownCurrent =
        !current.ownProvenanceAbsent &&
        isMemoryArtifactObservationCurrent(current, recoverySequence);
      const inheritedQuarantines = current.inheritedQuarantines
        ?.filter((record) => isMemoryArtifactObservationCurrent(record, recoverySequence))
        .map((record) => Object.assign({}, record, pinned(record)));
      const {
        ownProvenanceAbsent: _absent,
        inheritedQuarantines: _inherited,
        pendingWrite: _pending,
        ...base
      } = current;
      const value: StoredMemoryArtifactProvenance = {
        ...base,
        ...pinned(base),
        historyCreatedAt,
        ...(!ownCurrent ? { ownProvenanceAbsent: true } : {}),
        ...(inheritedQuarantines?.length ? { inheritedQuarantines } : {}),
        ...(current.pendingWrite
          ? {
              pendingWrite: {
                beforeHash: current.pendingWrite.beforeHash,
                ...(previous && isMemoryArtifactObservationCurrent(previous, recoverySequence)
                  ? { previous: { ...previous, ...pinned(previous) } }
                  : {}),
              },
            }
          : {}),
      };
      const result = await store.compareAndApply(entry.key, observation.comparison, {
        operation: "update",
        action: "set",
        value,
      });
      if (result.status !== "conflict") {
        break;
      }
      observation = result.current;
    }
  }
}

export async function hasMemoryArtifactResourceIdentity(resourceId: string): Promise<boolean> {
  const key = resourceWorkspaceKey("", resourceId);
  const value = await openMemoryArtifactResourceIdentities().lookup(key);
  return value !== undefined && validateResourceIdentity(key, value) === resourceId;
}

export async function listMemoryArtifactResourceDescriptors() {
  const entries = await openMemoryArtifactResourceIdentities().entries();
  return entries.map(({ key, value }) => {
    validateResourceIdentity(key, value);
    return value;
  });
}

export async function listMemoryArtifactResourceIdentities(): Promise<string[]> {
  return (await listMemoryArtifactResourceDescriptors()).map(({ id }) => id);
}

export function openMemoryArtifactProvenanceStore(resourceId: string | null = null) {
  return createCorePluginStateKeyedStore<StoredMemoryArtifactProvenance>({
    ownerId: MEMORY_ARTIFACT_PROVENANCE_OWNER_ID,
    namespace:
      resourceId === null
        ? MEMORY_ARTIFACT_PROVENANCE_NAMESPACE
        : `workspace-resource-${resourceWorkspaceKey("", resourceId)}`,
    maxEntries: MEMORY_ARTIFACT_PROVENANCE_MAX_ENTRIES,
    overflowPolicy: "reject-new",
  });
}

function openLegacySnapshot(sourceKey: string) {
  return createCorePluginStateKeyedStore<StoredMemoryArtifactProvenance>({
    ownerId: MEMORY_ARTIFACT_PROVENANCE_OWNER_ID,
    namespace: `workspace-legacy-${sourceKey}`,
    maxEntries: MEMORY_ARTIFACT_PROVENANCE_MAX_ENTRIES,
    overflowPolicy: "reject-new",
  });
}

function openLegacySnapshotMarkers() {
  return createCorePluginStateKeyedStore<{ version: 1 }>({
    ownerId: MEMORY_ARTIFACT_PROVENANCE_OWNER_ID,
    namespace: "workspace-legacy-snapshots",
    maxEntries: MEMORY_ARTIFACT_PROVENANCE_MAX_ENTRIES,
    overflowPolicy: "reject-new",
  });
}

function openMemoryArtifactHostRetirements() {
  return createCorePluginStateKeyedStore<{
    version: 1;
    sequence: number;
  }>({
    ownerId: MEMORY_ARTIFACT_PROVENANCE_OWNER_ID,
    namespace: "workspace-host-retirements",
    retention: "retained",
  });
}

export async function allocateMemoryArtifactObservationSequence(): Promise<number> {
  const store = createCorePluginStateKeyedStore<{ version: 1; sequence: number }>({
    ownerId: MEMORY_ARTIFACT_PROVENANCE_OWNER_ID,
    namespace: "observation-sequence",
    retention: "retained",
  });
  let observation = await store.observe("current");
  for (;;) {
    const current = observation.value?.sequence ?? 0;
    if (!Number.isSafeInteger(current) || current < 0 || current === Number.MAX_SAFE_INTEGER) {
      throw new Error("Invalid workspace memory observation sequence");
    }
    const sequence = current + 1;
    const result = await store.compareAndApply("current", observation.comparison, {
      operation: "update",
      action: "set",
      value: { version: 1, sequence },
    });
    if (result.status !== "conflict") {
      return sequence;
    }
    observation = result.current;
  }
}

export async function prepareMemoryArtifactHostProvenanceRetirement(hostPath: string) {
  const sequence = await allocateMemoryArtifactObservationSequence();
  const key = resourceWorkspaceKey(resolveIdentityPathViaExistingAncestorSync(hostPath), null);
  return async () => {
    const store = openMemoryArtifactHostRetirements();
    let observation = await store.observe(key);
    for (;;) {
      if ((observation.value?.sequence ?? -1) >= sequence) {
        return;
      }
      const result = await store.compareAndApply(key, observation.comparison, {
        operation: "update",
        action: "set",
        value: { version: 1, sequence },
      });
      if (result.status !== "conflict") {
        return;
      }
      observation = result.current;
    }
  };
}

export async function readMemoryArtifactHostRecoverySequence(hostPath: string): Promise<number> {
  const value = await openMemoryArtifactHostRetirements().lookup(
    resourceWorkspaceKey(resolveIdentityPathViaExistingAncestorSync(hostPath), null),
  );
  if (value === undefined) {
    return -1;
  }
  if (value.version !== 1 || !Number.isSafeInteger(value.sequence) || value.sequence < 1) {
    throw new Error("Invalid workspace memory recovery sequence");
  }
  return value.sequence;
}

export function isMemoryArtifactObservationCurrent(
  observation: Pick<MemoryArtifactProvenanceObservation, "observationSequence">,
  recoverySequence: number,
): boolean {
  return (observation.observationSequence ?? 0) > recoverySequence;
}

export function memoryArtifactProvenanceForHash(
  stored: StoredMemoryArtifactProvenance,
  currentHash: string | null | undefined,
  recoverySequence = -1,
): MemoryArtifactProvenanceObservation | undefined {
  if ((stored.pendingWrite || stored.inheritedQuarantines) && currentHash === null) {
    return undefined;
  }
  let inheritedMatch: MemoryArtifactProvenanceObservation | undefined;
  for (const inherited of stored.inheritedQuarantines ?? []) {
    if (!isMemoryArtifactObservationCurrent(inherited, recoverySequence)) {
      continue;
    }
    if (inherited.pendingBeforeHash !== undefined && currentHash === inherited.pendingBeforeHash) {
      continue;
    }
    const scope = resolveMemoryArtifactQuarantineScope(inherited, stored.relativePath, true);
    if (
      inherited.pendingBeforeHash !== undefined ||
      scope === "path" ||
      currentHash === inherited.fileHash
    ) {
      const matched = {
        ...toMemoryArtifactProvenanceObservation(inherited),
        quarantineMatchScope: scope,
        ...(currentHash ? { fileHash: currentHash } : {}),
      };
      if (scope === "path") {
        return matched;
      }
      inheritedMatch ??= matched;
    }
  }
  const own = (() => {
    if (stored.pendingWrite && currentHash === stored.pendingWrite.beforeHash) {
      const previous = stored.pendingWrite.previous;
      return previous && isMemoryArtifactObservationCurrent(previous, recoverySequence)
        ? previous
        : undefined;
    }
    if (
      stored.ownProvenanceAbsent ||
      !isMemoryArtifactObservationCurrent(stored, recoverySequence)
    ) {
      return undefined;
    }
    if (stored.pendingWrite && stored.originClass === "untrusted" && currentHash) {
      return { ...stored, fileHash: currentHash };
    }
    if (
      resolveMemoryArtifactQuarantineScope(stored, stored.relativePath) === "hash" &&
      currentHash &&
      currentHash !== stored.fileHash
    ) {
      return undefined;
    }
    return stored;
  })();
  const matched = own && {
    ...toMemoryArtifactProvenanceObservation(own),
    ...(own.originClass === "untrusted"
      ? {
          quarantineMatchScope: resolveMemoryArtifactQuarantineScope(own, stored.relativePath),
        }
      : {}),
  };
  return matched?.quarantineMatchScope === "path" ? matched : (inheritedMatch ?? matched);
}

export async function prepareLegacyMemoryArtifactSnapshot(sourceKey: string) {
  await enqueueKeyedTask({
    tails: legacySnapshots,
    key: sourceKey,
    task: async () => {
      const initialized = openLegacySnapshotMarkers();
      if (await initialized.lookup(sourceKey)) {
        return;
      }
      const entries = await openMemoryArtifactProvenanceStore().entriesInKeyRange({
        keyStartInclusive: `${sourceKey}:`,
        keyEndExclusive: `${sourceKey};`,
        limit: Number.MAX_SAFE_INTEGER,
        order: "asc",
      });
      if (await initialized.lookup(sourceKey)) {
        return;
      }
      const snapshot = openLegacySnapshot(sourceKey);
      for (const entry of entries) {
        await snapshot.registerIfAbsent(entry.key, entry.value);
      }
      await initialized.registerIfAbsent(sourceKey, { version: 1 });
    },
  });
}

function openResourceInitializationMarkers() {
  return createCorePluginStateKeyedStore<{ version: 1; historyHostRoot?: string | null }>({
    ownerId: MEMORY_ARTIFACT_PROVENANCE_OWNER_ID,
    namespace: "workspace-resources",
    maxEntries: MEMORY_ARTIFACT_PROVENANCE_MAX_ENTRIES,
    overflowPolicy: "reject-new",
  });
}

export async function initializeMemoryArtifactResource(params: {
  sourceWorkspaceKey: string;
  resourceId: string;
  hostRoot?: string;
}): Promise<void> {
  const workspaceKey = resourceWorkspaceKey("", params.resourceId);
  await enqueueKeyedTask({
    tails: resourceInitializations,
    key: workspaceKey,
    task: async () => {
      const sourceKey = params.sourceWorkspaceKey;
      const initialized = openResourceInitializationMarkers();
      const markerKey = `${workspaceKey}:${sourceKey}`;
      if (await initialized.lookup(markerKey)) {
        return;
      }
      await prepareLegacyMemoryArtifactSnapshot(sourceKey);
      await mergeResourceProvenance({
        ...params,
        targetWorkspaceKey: workspaceKey,
        entries: await openLegacySnapshot(sourceKey).entries(),
        ...(params.hostRoot ? { sourceHostRoot: params.hostRoot } : {}),
      });
      await initialized.register(markerKey, { version: 1 });
    },
  });
}

export async function findMemoryArtifactHostWorkspaceRoots(hostPath: string): Promise<string[]> {
  const roots: string[] = [];
  const store = openMemoryArtifactProvenanceStore();
  for (let root = path.dirname(hostPath); ; root = path.dirname(root)) {
    const relativePath = normalizeMemoryArtifactRelativePath(
      path.relative(root, hostPath).split(path.sep).join("/"),
    );
    if (relativePath) {
      const workspaceKey = resourceWorkspaceKey(root, null);
      const value = await store.lookup(`${workspaceKey}:${sha256Hex(relativePath)}`);
      if (normalizeStoredProvenance(value, { workspaceKey, relativePath })) {
        roots.push(root);
      }
    }
    if (path.dirname(root) === root) {
      return roots;
    }
  }
}

async function mergeResourceProvenance(params: {
  sourceWorkspaceKey: string;
  resourceId: string | null;
  targetWorkspaceKey: string;
  entries: Array<{ value: StoredMemoryArtifactProvenance }>;
  quarantineOnly?: boolean;
  sourceHostRoot?: string;
  resolveTargetPath?: (relativePath: string) => string | undefined;
}): Promise<void> {
  const workspaceKey = params.targetWorkspaceKey;
  const store = openMemoryArtifactProvenanceStore(params.resourceId);
  for (const entry of params.entries) {
    const stored = normalizeStoredProvenance(entry.value, {
      workspaceKey: params.sourceWorkspaceKey,
      relativePath: entry.value.relativePath,
    });
    if (stored) {
      const relativePath = params.resolveTargetPath
        ? params.resolveTargetPath(stored.relativePath)
        : stored.relativePath;
      if (!relativePath) {
        continue;
      }
      const recoverySequence = params.sourceHostRoot
        ? await readMemoryArtifactHostRecoverySequence(
            path.join(params.sourceHostRoot, stored.relativePath),
          )
        : -1;
      const ownCurrent =
        !stored.ownProvenanceAbsent && isMemoryArtifactObservationCurrent(stored, recoverySequence);
      const sourceQuarantines: NonNullable<StoredMemoryArtifactProvenance["inheritedQuarantines"]> =
        [
          ...(stored.inheritedQuarantines ?? []).filter((record) =>
            isMemoryArtifactObservationCurrent(record, recoverySequence),
          ),
          ...(ownCurrent && stored.originClass === "untrusted"
            ? [
                {
                  ...toMemoryArtifactProvenanceObservation(stored),
                  quarantineMatchScope: resolveMemoryArtifactQuarantineScope(
                    stored,
                    stored.relativePath,
                  ),
                  ...(stored.pendingWrite
                    ? { pendingBeforeHash: stored.pendingWrite.beforeHash }
                    : {}),
                },
              ]
            : []),
          ...(stored.pendingWrite?.previous?.originClass === "untrusted" &&
          isMemoryArtifactObservationCurrent(stored.pendingWrite.previous, recoverySequence)
            ? [
                {
                  ...stored.pendingWrite.previous,
                  quarantineMatchScope: resolveMemoryArtifactQuarantineScope(
                    stored.pendingWrite.previous,
                    stored.relativePath,
                  ),
                },
              ]
            : []),
        ];
      if (!sourceQuarantines.length && (params.quarantineOnly || !ownCurrent)) {
        continue;
      }
      const key = `${workspaceKey}:${sha256Hex(relativePath)}`;
      let observation = await store.observe(key);
      for (;;) {
        const current = normalizeStoredProvenance(observation.value, {
          workspaceKey,
          relativePath,
        });
        const inherited: NonNullable<StoredMemoryArtifactProvenance["inheritedQuarantines"]> = [
          ...(current?.inheritedQuarantines ?? []).map((record) =>
            Object.assign({}, record, {
              quarantineMatchScope: resolveMemoryArtifactQuarantineScope(
                record,
                relativePath,
                true,
              ),
            }),
          ),
          ...sourceQuarantines.map((record) =>
            Object.assign({}, record, {
              quarantineMatchScope: resolveMemoryArtifactQuarantineScope(
                record,
                stored.relativePath,
                true,
              ),
            }),
          ),
        ];
        const byContent = new Map<string, (typeof inherited)[number]>();
        for (const record of inherited) {
          const identity = `${record.fileHash}:${record.pendingBeforeHash ?? ""}:${record.quarantineMatchScope}`;
          const previous = byContent.get(identity);
          if (
            !previous ||
            (record.observationSequence ?? 0) >= (previous.observationSequence ?? 0)
          ) {
            byContent.set(identity, record);
          }
        }
        const unique = [...byContent.values()];
        const value = current
          ? { ...current, ...(unique.length ? { inheritedQuarantines: unique } : {}) }
          : {
              ...stored,
              workspaceKey,
              relativePath,
              ...(!ownCurrent ? { ownProvenanceAbsent: true as const } : {}),
              ...(stored.originClass === "untrusted"
                ? {
                    quarantineMatchScope: resolveMemoryArtifactQuarantineScope(
                      stored,
                      stored.relativePath,
                    ),
                  }
                : {}),
              ...(unique.length ? { inheritedQuarantines: unique } : {}),
            };
        const result = await store.compareAndApply(key, observation.comparison, {
          operation: "update",
          action: "set",
          value: { ...value, reservationId: current?.reservationId ?? randomUUID() },
        });
        if (result.status !== "conflict") {
          break;
        }
        observation = result.current;
      }
    }
  }
}

export async function reconcileMemoryArtifactHostQuarantine(params: {
  hostRoot: string;
  resourceId: string;
  sharedHosts: Array<{ hostRoot: string; resourceId: string }>;
  localRoots: readonly string[];
}): Promise<void> {
  const isInside = (root: string, target: string) => {
    const relative = path.relative(root, target);
    return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`);
  };
  const sharedHosts = params.sharedHosts.filter(
    (target) =>
      isInside(params.hostRoot, target.hostRoot) || isInside(target.hostRoot, params.hostRoot),
  );
  const localRoots = new Set(
    params.localRoots.filter(
      (root) => isInside(params.hostRoot, root) || isInside(root, params.hostRoot),
    ),
  );
  for (const { hostRoot } of sharedHosts) {
    localRoots.add(hostRoot);
    for (let root = path.dirname(hostRoot); ; root = path.dirname(root)) {
      const prefix = path.relative(root, hostRoot).split(path.sep).join("/");
      if (normalizeMemoryArtifactRelativePath(`${prefix}/memory/example.md`)) {
        localRoots.add(root);
      }
      if (path.dirname(root) === root) {
        break;
      }
    }
  }
  const resolveTargetPath = (sourceRoot: string, targetRoot: string) => (relativePath: string) => {
    const relative = path.relative(targetRoot, path.join(sourceRoot, relativePath));
    return path.isAbsolute(relative)
      ? undefined
      : normalizeMemoryArtifactRelativePath(relative.split(path.sep).join("/"));
  };
  await enqueueKeyedTask({
    tails: resourceInitializations,
    key: resourceWorkspaceKey("", params.resourceId),
    task: async () => {
      const resourceKey = resourceWorkspaceKey("", params.resourceId);
      for (const source of [
        ...[...localRoots].map((hostRoot) => ({ hostRoot, resourceId: null })),
        ...sharedHosts,
      ]) {
        const sourceWorkspaceKey = resourceWorkspaceKey(source.hostRoot, null);
        const transfer = {
          resourceId: params.resourceId,
          targetWorkspaceKey: resourceKey,
          quarantineOnly: true,
          sourceHostRoot: source.hostRoot,
          resolveTargetPath: resolveTargetPath(source.hostRoot, params.hostRoot),
        };
        if (source.resourceId === null) {
          await mergeResourceProvenance({
            ...transfer,
            sourceWorkspaceKey,
            entries: await openMemoryArtifactProvenanceStore().entriesInKeyRange({
              keyStartInclusive: `${sourceWorkspaceKey}:`,
              keyEndExclusive: `${sourceWorkspaceKey};`,
              limit: Number.MAX_SAFE_INTEGER,
              order: "asc",
            }),
          });
        } else if (source.resourceId !== params.resourceId) {
          await mergeResourceProvenance({
            ...transfer,
            sourceWorkspaceKey: resourceWorkspaceKey("", source.resourceId),
            entries: await openMemoryArtifactProvenanceStore(source.resourceId).entries(),
          });
        }
      }
      const reconciled = await openMemoryArtifactProvenanceStore(params.resourceId).entries();
      for (const target of [
        ...[...localRoots].map((hostRoot) => ({ hostRoot, resourceId: null })),
        ...sharedHosts,
      ]) {
        const targetWorkspaceKey = resourceWorkspaceKey(target.hostRoot, null);
        const transfer = {
          sourceWorkspaceKey: resourceKey,
          entries: reconciled,
          quarantineOnly: true,
          sourceHostRoot: params.hostRoot,
          resolveTargetPath: resolveTargetPath(params.hostRoot, target.hostRoot),
        };
        if (target.resourceId === null) {
          await prepareLegacyMemoryArtifactSnapshot(targetWorkspaceKey);
          await mergeResourceProvenance({ ...transfer, targetWorkspaceKey, resourceId: null });
        } else if (target.resourceId !== params.resourceId) {
          await mergeResourceProvenance({
            ...transfer,
            targetWorkspaceKey: resourceWorkspaceKey("", target.resourceId),
            resourceId: target.resourceId,
          });
        }
      }
    },
  });
}

export function normalizeStoredProvenance(
  value: StoredMemoryArtifactProvenance | undefined,
  address: { workspaceKey: string; relativePath: string },
): StoredMemoryArtifactProvenance | undefined {
  if (
    value?.version !== 1 ||
    value.workspaceKey !== address.workspaceKey ||
    value.relativePath !== address.relativePath ||
    !isMemoryArtifactProvenance(value) ||
    !isObservationSequence(value.observationSequence) ||
    (value.ownProvenanceAbsent !== undefined && !value.ownProvenanceAbsent) ||
    typeof value.reservationId !== "string" ||
    value.reservationId.length === 0 ||
    (value.quarantineMatchScope !== undefined &&
      value.quarantineMatchScope !== "hash" &&
      value.quarantineMatchScope !== "path") ||
    (value.inheritedQuarantines !== undefined &&
      (!Array.isArray(value.inheritedQuarantines) ||
        !value.inheritedQuarantines.every(
          (record) =>
            record.originClass === "untrusted" &&
            isMemoryArtifactProvenance(record) &&
            isObservationSequence(record.observationSequence) &&
            isQuarantineScope(record.quarantineMatchScope) &&
            (record.matchesAnyContent === undefined || record.matchesAnyContent) &&
            (record.pendingBeforeHash === undefined ||
              /^[a-f0-9]{64}$/u.test(record.pendingBeforeHash)),
        ))) ||
    (value.pendingWrite !== undefined &&
      (!value.pendingWrite ||
        !/^[a-f0-9]{64}$/u.test(value.pendingWrite.beforeHash) ||
        (value.pendingWrite.previous !== undefined &&
          (!isMemoryArtifactProvenance(value.pendingWrite.previous) ||
            !isObservationSequence(value.pendingWrite.previous.observationSequence) ||
            !isQuarantineScope(value.pendingWrite.previous.quarantineMatchScope)))))
  ) {
    return undefined;
  }
  return value;
}

function isMemoryArtifactProvenance(value: MemoryArtifactProvenance | undefined): boolean {
  return (
    value != null &&
    /^[a-f0-9]{64}$/u.test(value.fileHash) &&
    (value.originClass === "agent" || value.originClass === "untrusted") &&
    Number.isSafeInteger(value.observedAt)
  );
}

function isQuarantineScope(value: unknown): boolean {
  return value === undefined || value === "hash" || value === "path";
}

function isObservationSequence(value: unknown): boolean {
  return (
    value === undefined || (typeof value === "number" && Number.isSafeInteger(value) && value > 0)
  );
}

export function toMemoryArtifactProvenanceObservation(
  stored: MemoryArtifactProvenanceObservation,
): MemoryArtifactProvenanceObservation {
  return {
    ...toPublicProvenance(stored),
    ...(stored.historyPath !== undefined ? { historyPath: stored.historyPath } : {}),
    ...(stored.quarantineMatchScope ? { quarantineMatchScope: stored.quarantineMatchScope } : {}),
    ...(stored.observationSequence !== undefined
      ? { observationSequence: stored.observationSequence }
      : {}),
  };
}

export function toPublicProvenance(stored: MemoryArtifactProvenance): MemoryArtifactProvenance {
  return {
    fileHash: stored.fileHash,
    originClass: stored.originClass,
    observedAt: stored.observedAt,
    ...(stored.sessionId ? { sessionId: stored.sessionId } : {}),
    ...(stored.sessionKey ? { sessionKey: stored.sessionKey } : {}),
  };
}
