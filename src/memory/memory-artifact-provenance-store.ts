import { randomUUID } from "node:crypto";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { enqueueKeyedTask } from "../plugin-sdk/keyed-async-queue.js";
import { createCorePluginStateKeyedStore } from "../plugin-state/plugin-state-store.js";
import { resourceWorkspaceKey } from "./memory-artifact-identity.js";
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

export type StoredMemoryArtifactProvenance = MemoryArtifactProvenance & {
  version: 1;
  workspaceKey: string;
  relativePath: string;
  reservationId: string;
  inheritedQuarantines?: Array<MemoryArtifactProvenance & { pendingBeforeHash?: string }>;
  pendingWrite?: {
    beforeHash: string;
    previous?: MemoryArtifactProvenance;
  };
};

const resourceInitializations = new Map<string, Promise<void>>();
const legacySnapshots = new Map<string, Promise<void>>();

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
      const entries = await openLegacySnapshot(sourceKey).entries();
      await mergeResourceProvenance({ ...params, targetWorkspaceKey: workspaceKey, entries });
      await initialized.register(markerKey, { version: 1 });
    },
  });
}

async function mergeResourceProvenance(params: {
  sourceWorkspaceKey: string;
  resourceId: string | null;
  targetWorkspaceKey: string;
  entries: Array<{ value: StoredMemoryArtifactProvenance }>;
  quarantineOnly?: boolean;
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
      const key = `${workspaceKey}:${sha256Hex(stored.relativePath)}`;
      let observation = await store.observe(key);
      for (;;) {
        const current = normalizeStoredProvenance(observation.value, {
          workspaceKey,
          relativePath: stored.relativePath,
        });
        const inherited: NonNullable<StoredMemoryArtifactProvenance["inheritedQuarantines"]> = [
          ...(current?.inheritedQuarantines ?? []),
          ...(stored.inheritedQuarantines ?? []),
          ...(stored.originClass === "untrusted"
            ? [
                {
                  ...toPublicProvenance(stored),
                  ...(stored.pendingWrite
                    ? { pendingBeforeHash: stored.pendingWrite.beforeHash }
                    : {}),
                },
              ]
            : []),
          ...(stored.pendingWrite?.previous?.originClass === "untrusted"
            ? [stored.pendingWrite.previous]
            : []),
        ];
        const unique = [
          ...new Map(
            inherited.map((record) => [
              `${record.fileHash}:${record.pendingBeforeHash ?? ""}`,
              record,
            ]),
          ).values(),
        ];
        const value = current
          ? { ...current, ...(unique.length ? { inheritedQuarantines: unique } : {}) }
          : { ...stored, workspaceKey };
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
  sourceWorkspaceKey: string;
  resourceId: string;
}): Promise<void> {
  await enqueueKeyedTask({
    tails: resourceInitializations,
    key: resourceWorkspaceKey("", params.resourceId),
    task: async () => {
      const entries = await openMemoryArtifactProvenanceStore().entriesInKeyRange({
        keyStartInclusive: `${params.sourceWorkspaceKey}:`,
        keyEndExclusive: `${params.sourceWorkspaceKey};`,
        limit: Number.MAX_SAFE_INTEGER,
        order: "asc",
      });
      const resourceKey = resourceWorkspaceKey("", params.resourceId);
      await mergeResourceProvenance({
        ...params,
        targetWorkspaceKey: resourceKey,
        entries,
        quarantineOnly: true,
      });
      await prepareLegacyMemoryArtifactSnapshot(params.sourceWorkspaceKey);
      await mergeResourceProvenance({
        sourceWorkspaceKey: resourceKey,
        targetWorkspaceKey: params.sourceWorkspaceKey,
        resourceId: null,
        entries: await openMemoryArtifactProvenanceStore(params.resourceId).entries(),
        quarantineOnly: true,
      });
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
    (value.inheritedQuarantines !== undefined &&
      (!Array.isArray(value.inheritedQuarantines) ||
        !value.inheritedQuarantines.every(
          (record) =>
            record.originClass === "untrusted" &&
            isMemoryArtifactProvenance(record) &&
            (record.pendingBeforeHash === undefined ||
              /^[a-f0-9]{64}$/u.test(record.pendingBeforeHash)),
        ))) ||
    (value.pendingWrite !== undefined &&
      (!value.pendingWrite ||
        !/^[a-f0-9]{64}$/u.test(value.pendingWrite.beforeHash) ||
        (value.pendingWrite.previous !== undefined &&
          !isMemoryArtifactProvenance(value.pendingWrite.previous))))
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

export function toPublicProvenance(
  stored: StoredMemoryArtifactProvenance,
): MemoryArtifactProvenance {
  return {
    fileHash: stored.fileHash,
    originClass: stored.originClass,
    observedAt: stored.observedAt,
    ...(stored.sessionId ? { sessionId: stored.sessionId } : {}),
    ...(stored.sessionKey ? { sessionKey: stored.sessionKey } : {}),
  };
}
