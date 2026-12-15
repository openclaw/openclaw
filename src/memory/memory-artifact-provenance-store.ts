import { randomUUID } from "node:crypto";
import path from "node:path";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { enqueueKeyedTask } from "../plugin-sdk/keyed-async-queue.js";
import { createCorePluginStateKeyedStore } from "../plugin-state/plugin-state-store.js";
import { resourceWorkspaceKey } from "./memory-artifact-identity.js";
import {
  isCuratedMemoryArtifactPath,
  normalizeMemoryArtifactRelativePath,
} from "./memory-artifact-path.js";
export { resourceWorkspaceKey } from "./memory-artifact-identity.js";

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
  quarantineMatchScope?: MemoryArtifactQuarantineScope;
};

export type StoredMemoryArtifactProvenance = MemoryArtifactProvenance & {
  version: 1;
  workspaceKey: string;
  relativePath: string;
  reservationId: string;
  quarantineMatchScope?: MemoryArtifactQuarantineScope;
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

function openMemoryArtifactResourceIdentities() {
  return createCorePluginStateKeyedStore<{ version: 1; id: string }>({
    ownerId: MEMORY_ARTIFACT_PROVENANCE_OWNER_ID,
    namespace: "workspace-resource-identities",
    maxEntries: MEMORY_ARTIFACT_PROVENANCE_MAX_ENTRIES,
    overflowPolicy: "reject-new",
  });
}

function validateResourceIdentity(key: string, value: { version: 1; id: string }) {
  if (
    value?.version !== 1 ||
    typeof value.id !== "string" ||
    !value.id.trim() ||
    value.id.length > 4096 ||
    value.id.includes("\0") ||
    resourceWorkspaceKey("", value.id) !== key
  ) {
    throw new Error("Invalid stored workspace memory resource identity");
  }
  return value.id;
}

export async function retainMemoryArtifactResourceIdentity(resourceId: string): Promise<void> {
  const key = resourceWorkspaceKey("", resourceId);
  const value = { version: 1 as const, id: resourceId };
  validateResourceIdentity(key, value);
  const store = openMemoryArtifactResourceIdentities();
  await store.registerIfAbsent(key, value);
  const stored = await store.lookup(key);
  if (!stored || validateResourceIdentity(key, stored) !== resourceId) {
    throw new Error("Workspace memory resource identity changed");
  }
}

export async function hasMemoryArtifactResourceIdentity(resourceId: string): Promise<boolean> {
  const key = resourceWorkspaceKey("", resourceId);
  const value = await openMemoryArtifactResourceIdentities().lookup(key);
  return value !== undefined && validateResourceIdentity(key, value) === resourceId;
}

export async function listMemoryArtifactResourceIdentities(): Promise<string[]> {
  const entries = await openMemoryArtifactResourceIdentities().entries();
  return entries.map(({ key, value }) => validateResourceIdentity(key, value));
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

function openMemoryArtifactHostRetirements() {
  return createCorePluginStateKeyedStore<{
    version: 1;
    workspaceKey: string;
    relativePath: string;
  }>({
    ownerId: MEMORY_ARTIFACT_PROVENANCE_OWNER_ID,
    namespace: "workspace-host-retirements",
    maxEntries: MEMORY_ARTIFACT_PROVENANCE_MAX_ENTRIES,
    overflowPolicy: "reject-new",
  });
}

export async function retireMemoryArtifactHostLegacy(params: {
  workspaceKey: string;
  relativePath: string;
}): Promise<void> {
  await openMemoryArtifactHostRetirements().registerIfAbsent(
    `${params.workspaceKey}:${sha256Hex(params.relativePath)}`,
    { version: 1, workspaceKey: params.workspaceKey, relativePath: params.relativePath },
  );
}

async function isMemoryArtifactHostLegacyRetired(hostPath: string): Promise<boolean> {
  const store = openMemoryArtifactHostRetirements();
  for (let root = path.dirname(hostPath); ; root = path.dirname(root)) {
    const relativePath = normalizeMemoryArtifactRelativePath(
      path.relative(root, hostPath).split(path.sep).join("/"),
    );
    if (relativePath) {
      const workspaceKey = resourceWorkspaceKey(root, null);
      const value = await store.lookup(`${workspaceKey}:${sha256Hex(relativePath)}`);
      if (
        value?.version === 1 &&
        value.workspaceKey === workspaceKey &&
        value.relativePath === relativePath
      ) {
        return true;
      }
    }
    if (path.dirname(root) === root) {
      return false;
    }
  }
}

export async function prepareLegacyMemoryArtifactSnapshot(sourceKey: string) {
  await enqueueKeyedTask({
    tails: legacySnapshots,
    key: sourceKey,
    task: async () => {
      const initialized = createCorePluginStateKeyedStore<{ version: 1 }>({
        ownerId: MEMORY_ARTIFACT_PROVENANCE_OWNER_ID,
        namespace: "workspace-legacy-snapshots",
        maxEntries: MEMORY_ARTIFACT_PROVENANCE_MAX_ENTRIES,
        overflowPolicy: "reject-new",
      });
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
      const initialized = createCorePluginStateKeyedStore<{ version: 1 }>({
        ownerId: MEMORY_ARTIFACT_PROVENANCE_OWNER_ID,
        namespace: "workspace-resources",
        maxEntries: MEMORY_ARTIFACT_PROVENANCE_MAX_ENTRIES,
        overflowPolicy: "reject-new",
      });
      const markerKey = `${workspaceKey}:${sourceKey}`;
      if (await initialized.lookup(markerKey)) {
        return;
      }
      await prepareLegacyMemoryArtifactSnapshot(sourceKey);
      const entries: Array<{ value: StoredMemoryArtifactProvenance }> = [];
      for (const entry of await openLegacySnapshot(sourceKey).entries()) {
        const relativePath = normalizeMemoryArtifactRelativePath(entry.value.relativePath);
        if (
          relativePath &&
          (!params.hostRoot ||
            !(await isMemoryArtifactHostLegacyRetired(path.join(params.hostRoot, relativePath))))
        ) {
          entries.push(entry);
        }
      }
      await mergeResourceProvenance({ ...params, targetWorkspaceKey: workspaceKey, entries });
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
  resolveTargetPath?: (relativePath: string) => string | undefined;
}): Promise<void> {
  const workspaceKey = params.targetWorkspaceKey;
  const store = openMemoryArtifactProvenanceStore(params.resourceId);
  for (const entry of params.entries) {
    const stored = normalizeStoredProvenance(entry.value, {
      workspaceKey: params.sourceWorkspaceKey,
      relativePath: entry.value.relativePath,
    });
    if (
      stored &&
      (!params.quarantineOnly ||
        stored.originClass === "untrusted" ||
        stored.pendingWrite?.previous?.originClass === "untrusted" ||
        stored.inheritedQuarantines?.length)
    ) {
      const relativePath = params.resolveTargetPath
        ? params.resolveTargetPath(stored.relativePath)
        : stored.relativePath;
      if (!relativePath) {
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
          ...(stored.inheritedQuarantines ?? []).map((record) =>
            Object.assign({}, record, {
              quarantineMatchScope: resolveMemoryArtifactQuarantineScope(
                record,
                stored.relativePath,
                true,
              ),
            }),
          ),
          ...(stored.originClass === "untrusted"
            ? [
                {
                  ...toPublicProvenance(stored),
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
          ...(stored.pendingWrite?.previous?.originClass === "untrusted"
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
        const unique = [
          ...new Map(
            inherited.map((record) => [
              `${record.fileHash}:${record.pendingBeforeHash ?? ""}:${record.quarantineMatchScope}`,
              record,
            ]),
          ).values(),
        ];
        const value = current
          ? { ...current, ...(unique.length ? { inheritedQuarantines: unique } : {}) }
          : {
              ...stored,
              workspaceKey,
              relativePath,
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
          value: { ...value, reservationId: randomUUID() },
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

export function toPublicProvenance(stored: MemoryArtifactProvenance): MemoryArtifactProvenance {
  return {
    fileHash: stored.fileHash,
    originClass: stored.originClass,
    observedAt: stored.observedAt,
    ...(stored.sessionId ? { sessionId: stored.sessionId } : {}),
    ...(stored.sessionKey ? { sessionKey: stored.sessionKey } : {}),
  };
}
