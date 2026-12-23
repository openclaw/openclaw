import path from "node:path";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import {
  getAgentWorkspaceMemoryResource,
  getAgentWorkspaceMemoryResources,
} from "../agents/workspace-access.js";
import { resolveIdentityPathViaExistingAncestorSync } from "../infra/path-existence.js";
import { createCorePluginStateKeyedStore } from "../plugin-state/plugin-state-store.js";
import { withArtifactPreservingStateReads } from "../state/artifact-preserving-state-reads.js";
import {
  canonicalWorkspaceKey,
  remappedHistoryKey,
  resourceWorkspaceKey,
} from "./memory-artifact-identity.js";
import { normalizeMemoryArtifactRelativePath } from "./memory-artifact-path.js";

type HistoricalProvenance = {
  fileHash: string;
  originClass: "agent" | "untrusted";
  observedAt: number;
  sessionId?: string;
  sessionKey?: string;
};

function historyStore(namespace: string, env?: NodeJS.ProcessEnv) {
  return createCorePluginStateKeyedStore<unknown>({
    ownerId: "core:memory-artifact-provenance",
    namespace,
    maxEntries: 50_000,
    overflowPolicy: "reject-new",
    env,
  });
}

function provenance(value: unknown): HistoricalProvenance | undefined {
  const record = asNullableRecord(value);
  if (
    !record ||
    typeof record.fileHash !== "string" ||
    !/^[a-f0-9]{64}$/.test(record.fileHash) ||
    (record.originClass !== "agent" && record.originClass !== "untrusted") ||
    typeof record.observedAt !== "number" ||
    !Number.isFinite(record.observedAt)
  ) {
    return undefined;
  }
  return {
    fileHash: record.fileHash,
    originClass: record.originClass,
    observedAt: record.observedAt,
    ...(typeof record.sessionId === "string" ? { sessionId: record.sessionId } : {}),
    ...(typeof record.sessionKey === "string" ? { sessionKey: record.sessionKey } : {}),
  };
}

function physicalPath(value: unknown): value is string {
  return typeof value === "string" && path.isAbsolute(value) && !value.includes("\0");
}

function observations(value: unknown) {
  const record = asNullableRecord(value);
  if (!record) {
    return [];
  }
  const pending = asNullableRecord(record.pendingWrite);
  return [
    ...(record.ownProvenanceAbsent === true ? [] : [record]),
    pending?.previous,
    ...(Array.isArray(record.inheritedQuarantines) ? record.inheritedQuarantines : []),
  ].flatMap((entry) => {
    const selected = provenance(entry);
    const historyPath = asNullableRecord(entry)?.historyPath;
    return selected ? [{ selected, historyPath }] : [];
  });
}

// Retained and bounded namespaces are separate. Preserve reads of earlier bounded archives.
function retainedHistoryStore(namespace: string, env?: NodeJS.ProcessEnv) {
  return createCorePluginStateKeyedStore<unknown>({
    ownerId: "core:memory-artifact-provenance",
    namespace,
    retention: "retained",
    env,
  });
}

async function entries(namespace: string, workspaceKey: string, env?: NodeJS.ProcessEnv) {
  const range = {
    keyStartInclusive: `${workspaceKey}:`,
    keyEndExclusive: `${workspaceKey};`,
    limit: Number.MAX_SAFE_INTEGER,
    order: "asc" as const,
  };
  const rows = await historyStore(namespace, env).entriesInKeyRange(range);
  if (namespace !== `workspace-remap-history-${workspaceKey}`) {
    return rows;
  }
  return [...rows, ...(await retainedHistoryStore(namespace, env).entriesInKeyRange(range))];
}

function resourceIdentity(key: string, value: unknown) {
  const record = asNullableRecord(value);
  const hostRoot = record?.hostRoot;
  if (
    record?.version !== 1 ||
    typeof record.id !== "string" ||
    !record.id.trim() ||
    record.id.length > 4096 ||
    record.id.includes("\0") ||
    resourceWorkspaceKey("", record.id) !== key ||
    (hostRoot !== undefined &&
      hostRoot !== null &&
      (typeof hostRoot !== "string" || !path.isAbsolute(hostRoot) || hostRoot.includes("\0")))
  ) {
    return undefined;
  }
  const previousHostRoots = Array.isArray(record.previousHostRoots)
    ? record.previousHostRoots.filter(physicalPath)
    : [];
  return { id: record.id, hostRoot, previousHostRoots };
}

export async function listHistoricalMemoryArtifactWrites(params: {
  workspaceDir: string;
  resourceId?: string | null;
}): Promise<Array<{ relativePath: string; provenance: HistoricalProvenance }>> {
  return withArtifactPreservingStateReads(async () => {
    const declared = getAgentWorkspaceMemoryResource(params.workspaceDir);
    const currentResources = getAgentWorkspaceMemoryResources();
    const resourcesById = new Map(currentResources.map((resource) => [resource.id, resource]));
    const identities = new Map(
      (await historyStore("workspace-resource-identities").entries()).flatMap(({ key, value }) => {
        const identity = resourceIdentity(key, value);
        return identity ? [[key, identity] as const] : [];
      }),
    );
    const physicalRootsByKey = new Map(currentResources.flatMap((resource) => resource.hostRoots));
    for (const identity of identities.values()) {
      for (const root of identity.previousHostRoots) {
        physicalRootsByKey.set(canonicalWorkspaceKey(root), root);
      }
      if (typeof identity.hostRoot === "string") {
        physicalRootsByKey.set(canonicalWorkspaceKey(identity.hostRoot), identity.hostRoot);
      }
    }
    const resourceId = params.resourceId === undefined ? declared?.id : params.resourceId;
    const resourceKey = resourceId ? resourceWorkspaceKey("", resourceId) : undefined;
    const current = resourceId ? resourcesById.get(resourceId) : undefined;
    const sources: Array<{ namespace: string; key: string; physicalRoot?: string }> = resourceKey
      ? [
          {
            namespace: `workspace-resource-${resourceKey}`,
            key: resourceKey,
            physicalRoot: identities.get(resourceKey)?.hostRoot ?? undefined,
          },
        ]
      : [];
    const addLegacySource = async (
      key: string,
      resource: string | undefined,
      physicalRoot?: string,
      includeLive = false,
    ) => {
      const projectionRoot =
        physicalRoot ?? (resource ? (identities.get(resource)?.hostRoot ?? undefined) : undefined);
      const hasSnapshot = Boolean(await historyStore("workspace-legacy-snapshots").lookup(key));
      const imported = resource
        ? asNullableRecord(await historyStore("workspace-resources").lookup(`${resource}:${key}`))
        : undefined;
      const originalRoot = imported?.historyHostRoot;
      const snapshotRoot =
        physicalRoot ?? (physicalPath(originalRoot) ? originalRoot : projectionRoot);
      if (hasSnapshot || imported) {
        // A logical-only import belongs to its resource, not a subsequently attached host.
        if (originalRoot !== null || resource === resourceKey) {
          sources.push({
            namespace: `workspace-legacy-${key}`,
            key,
            physicalRoot: originalRoot === null ? undefined : snapshotRoot,
          });
        }
      }
      if (includeLive || (!hasSnapshot && !imported)) {
        sources.push({ namespace: "workspace-files", key, physicalRoot: projectionRoot });
      }
    };
    let targetRoot = resourceKey
      ? undefined
      : resolveIdentityPathViaExistingAncestorSync(params.workspaceDir);
    const legacyKeys = new Set(
      current?.legacyWorkspaceKeys ?? [resourceWorkspaceKey(params.workspaceDir, null)],
    );
    if (resourceKey) {
      const stored = identities.get(resourceKey);
      const declaredHostRoot = current?.hostRoot;
      const storedHostRoot = stored?.hostRoot;
      const physicalRoot = declaredHostRoot === undefined ? storedHostRoot : declaredHostRoot;
      if (typeof physicalRoot === "string") {
        targetRoot = physicalRoot;
      }
      for (const hostRoot of [declaredHostRoot, storedHostRoot]) {
        if (typeof hostRoot === "string") {
          legacyKeys.add(canonicalWorkspaceKey(hostRoot));
        }
      }
      for (const { key, value } of await entries("workspace-resources", resourceKey)) {
        const sourceKey = key.slice(resourceKey.length + 1);
        if (asNullableRecord(value)?.version === 1 && /^[a-f0-9]{64}$/.test(sourceKey)) {
          legacyKeys.add(sourceKey);
        }
      }
    }
    for (const key of legacyKeys) {
      const physicalRoot = physicalRootsByKey.get(key);
      await addLegacySource(key, resourceKey, physicalRoot, !resourceKey || Boolean(physicalRoot));
    }
    if (targetRoot) {
      const localRoots = new Set<string>();
      const addLocalRoots = (root: string) => {
        for (
          let candidate = root;
          !localRoots.has(candidate);
          candidate = path.dirname(candidate)
        ) {
          localRoots.add(candidate);
        }
      };
      addLocalRoots(targetRoot);
      const contains = (root: string, target: string) => {
        const relative = path.relative(root, target);
        return (
          !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`)
        );
      };
      for (const root of physicalRootsByKey.values()) {
        if (contains(targetRoot, root) || contains(root, targetRoot)) {
          addLocalRoots(root);
        }
      }
      for (const resource of currentResources) {
        const key = resourceWorkspaceKey("", resource.id);
        if (!identities.has(key) && resource.hostRoot !== undefined) {
          identities.set(key, {
            id: resource.id,
            hostRoot: resource.hostRoot,
            previousHostRoots: [],
          });
        }
      }
      for (const [key, record] of identities) {
        const target = targetRoot;
        const matches = (root: string) => contains(target, root) || contains(root, target);
        const physicalRoot = record.hostRoot ?? undefined;
        if (!(physicalRoot && matches(physicalRoot)) && !record.previousHostRoots.some(matches)) {
          continue;
        }
        if (physicalRoot && matches(physicalRoot)) {
          addLocalRoots(physicalRoot);
        }
        sources.push({ namespace: `workspace-resource-${key}`, key, physicalRoot });
        const legacyWorkspaceKeys = new Set(resourcesById.get(record.id)?.legacyWorkspaceKeys);
        for (const { key: marker, value: imported } of await entries("workspace-resources", key)) {
          const sourceKey = marker.slice(key.length + 1);
          if (asNullableRecord(imported)?.version === 1 && /^[a-f0-9]{64}$/.test(sourceKey)) {
            legacyWorkspaceKeys.add(sourceKey);
          }
        }
        for (const sourceKey of legacyWorkspaceKeys) {
          const legacyRoot = physicalRootsByKey.get(sourceKey);
          await addLegacySource(sourceKey, key, legacyRoot, Boolean(legacyRoot));
        }
      }
      for (const physicalRoot of localRoots) {
        const key = canonicalWorkspaceKey(physicalRoot);
        await addLegacySource(key, undefined, physicalRoot, true);
      }
    }
    for (const { key, namespace } of sources.slice()) {
      if (
        namespace === `workspace-resource-${key}` &&
        (key === resourceKey || identities.get(key)?.previousHostRoots.length)
      ) {
        sources.push({ namespace: `workspace-remap-history-${key}`, key });
      }
    }
    const candidates: Array<{
      key: string;
      createdAt: number;
      relativePath: string;
      provenance: HistoricalProvenance;
    }> = [];
    const seenSources = new Set<string>();
    for (const source of sources) {
      const projection = targetRoot ? (source.physicalRoot ?? targetRoot) : undefined;
      const sourceIdentity = JSON.stringify([source.namespace, source.key, projection]);
      if (seenSources.has(sourceIdentity)) {
        continue;
      }
      seenSources.add(sourceIdentity);
      for (const entry of await entries(source.namespace, source.key)) {
        const record = asNullableRecord(entry.value);
        const storedPath =
          typeof record?.relativePath === "string"
            ? normalizeMemoryArtifactRelativePath(record.relativePath)
            : undefined;
        if (
          record?.version !== 1 ||
          record.workspaceKey !== source.key ||
          !storedPath ||
          (source.namespace === `workspace-remap-history-${source.key}`
            ? typeof record.reservationId !== "string" ||
              entry.key !== remappedHistoryKey(source.key, storedPath, record.reservationId)
            : entry.key !== `${source.key}:${sha256Hex(storedPath)}`)
        ) {
          continue;
        }
        for (const { selected, historyPath } of observations(record)) {
          if (historyPath === null && source.key !== resourceKey) {
            continue;
          }
          const location =
            historyPath === null
              ? undefined
              : physicalPath(historyPath)
                ? historyPath
                : source.physicalRoot && path.join(source.physicalRoot, storedPath);
          if (
            targetRoot &&
            !location &&
            !resourceKey &&
            source.namespace.startsWith("workspace-resource-")
          ) {
            continue;
          }
          const relativePath =
            targetRoot && location
              ? normalizeMemoryArtifactRelativePath(
                  path.relative(targetRoot, location).split(path.sep).join("/"),
                )
              : storedPath;
          if (!relativePath) {
            continue;
          }
          candidates.push({
            key: `${source.key}:${sha256Hex(storedPath)}`,
            createdAt:
              typeof record.historyCreatedAt === "number" &&
              Number.isSafeInteger(record.historyCreatedAt)
                ? record.historyCreatedAt
                : entry.createdAt,
            relativePath,
            provenance: selected,
          });
        }
      }
    }
    const result = new Map<string, { relativePath: string; provenance: HistoricalProvenance }>();
    for (const entry of candidates.toSorted(
      (left, right) => left.createdAt - right.createdAt || left.key.localeCompare(right.key),
    )) {
      const key = JSON.stringify([entry.relativePath, entry.provenance]);
      if (!result.has(key)) {
        result.set(key, { relativePath: entry.relativePath, provenance: entry.provenance });
      }
    }
    return [...result.values()];
  });
}

export async function hasHistoricalMemoryQuarantine(env?: NodeJS.ProcessEnv): Promise<boolean> {
  return withArtifactPreservingStateReads(async () => {
    const containsQuarantine = async (namespace: string) =>
      (await historyStore(namespace, env).entries()).some(({ value }) =>
        observations(value).some(({ selected }) => selected.originClass === "untrusted"),
      );
    if (await containsQuarantine("workspace-files")) {
      return true;
    }
    for (const { key, value } of await historyStore("workspace-legacy-snapshots", env).entries()) {
      if (
        /^[a-f0-9]{64}$/.test(key) &&
        asNullableRecord(value)?.version === 1 &&
        (await containsQuarantine(`workspace-legacy-${key}`))
      ) {
        return true;
      }
    }
    for (const { key, value } of await historyStore(
      "workspace-resource-identities",
      env,
    ).entries()) {
      const record = asNullableRecord(value);
      if (
        record?.version === 1 &&
        typeof record.id === "string" &&
        resourceWorkspaceKey("", record.id) === key &&
        ((await containsQuarantine(`workspace-resource-${key}`)) ||
          (await entries(`workspace-remap-history-${key}`, key, env)).some(({ value: archived }) =>
            observations(archived).some(({ selected }) => selected.originClass === "untrusted"),
          ))
      ) {
        return true;
      }
    }
    return false;
  });
}
