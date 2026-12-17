import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import {
  getAgentWorkspaceAccess,
  prepareAgentWorkspaceMemoryResource,
  prepareAgentWorkspaceMemoryResourceIdentity,
  prepareAgentWorkspaceMemoryHostTargets,
  prepareAgentWorkspaceMemoryHostResources,
  prepareAgentWorkspaceMemoryLocalHostTargets,
  prepareAgentWorkspaceMemoryResourceById,
  WorkspaceAccessUnavailableError,
} from "../agents/workspace-access.js";
import { MAX_WORKSPACE_BOOTSTRAP_FILE_BYTES } from "../agents/workspace-bootstrap-read.js";
import { isMissingPathError, readErrorCause } from "../infra/errors.js";
import { resolveIdentityPathViaExistingAncestorSync } from "../infra/path-existence.js";
import { enqueueKeyedTask } from "../plugin-sdk/keyed-async-queue.js";
import {
  isCuratedMemoryArtifactPath,
  normalizeMemoryArtifactRelativePath,
} from "./memory-artifact-path.js";
import {
  normalizeStoredProvenance,
  prepareLegacyMemoryArtifactSnapshot,
  allocateMemoryArtifactObservationSequence,
  isMemoryArtifactObservationCurrent,
  readMemoryArtifactHostRecoverySequence,
  prepareMemoryArtifactHostProvenanceRetirement,
  openMemoryArtifactProvenanceStore as openStore,
  resourceWorkspaceKey,
  resolveMemoryArtifactQuarantineScope,
  toMemoryArtifactProvenanceObservation,
  toPublicProvenance,
  type MemoryArtifactOriginClass,
  type MemoryArtifactProvenance,
  type MemoryArtifactProvenanceObservation,
  type MemoryArtifactQuarantineScope,
  type StoredMemoryArtifactProvenance,
} from "./memory-artifact-provenance-store.js";
export type {
  MemoryArtifactOriginClass,
  MemoryArtifactProvenance,
} from "./memory-artifact-provenance-store.js";

export { normalizeMemoryArtifactRelativePath } from "./memory-artifact-path.js";

type MemoryArtifactAddress = {
  workspaceKey: string;
  relativePath: string;
  storeKey: string;
  resourceId: string | null;
  hostPath?: string;
};

type MemoryArtifactResource = { resourceId?: string | null };

async function resolveResourceId(
  params: { workspaceDir: string; relativePath?: string } & MemoryArtifactResource,
) {
  if (params.resourceId === null) {
    await prepareAgentWorkspaceMemoryHostResources(
      params.workspaceDir,
      params.relativePath ? path.join(params.workspaceDir, params.relativePath) : undefined,
    );
    return null;
  }
  if (params.resourceId !== undefined) {
    const resourceId = await prepareAgentWorkspaceMemoryResourceIdentity(params.resourceId);
    if (!resourceId) {
      throw new WorkspaceAccessUnavailableError("Workspace memory resource changed");
    }
    return resourceId;
  }
  const resource = await prepareAgentWorkspaceMemoryResource(params.workspaceDir);
  if (!resource) {
    await prepareAgentWorkspaceMemoryHostResources(
      params.workspaceDir,
      params.relativePath ? path.join(params.workspaceDir, params.relativePath) : undefined,
    );
  }
  return resource?.resourceId ?? null;
}

async function resolveAddress(
  params: {
    workspaceDir: string;
    relativePath: string;
  } & MemoryArtifactResource,
): Promise<MemoryArtifactAddress | undefined> {
  const relativePath = normalizeMemoryArtifactRelativePath(params.relativePath);
  if (!relativePath) {
    return undefined;
  }
  const resourceId = await resolveResourceId(params);
  const hostRoot =
    resourceId === null
      ? params.workspaceDir
      : (await prepareAgentWorkspaceMemoryResourceById(resourceId, params.workspaceDir))?.hostRoot;
  if (hostRoot) {
    await prepareAgentWorkspaceMemoryLocalHostTargets(path.join(hostRoot, relativePath));
  }
  const workspaceKey = resourceWorkspaceKey(params.workspaceDir, resourceId);
  return {
    workspaceKey,
    relativePath,
    storeKey: `${workspaceKey}:${sha256Hex(relativePath)}`,
    resourceId,
    ...(hostRoot
      ? { hostPath: resolveIdentityPathViaExistingAncestorSync(path.join(hostRoot, relativePath)) }
      : {}),
  };
}

async function prepareMutationAddress(params: Parameters<typeof resolveAddress>[0]) {
  const address = await resolveAddress(params);
  if (address?.resourceId === null) {
    await prepareLegacyMemoryArtifactSnapshot(address.workspaceKey);
  }
  return address;
}

const memoryArtifactMutations = new Map<string, Promise<void>>();
const admittedMemoryArtifactMutations = new AsyncLocalStorage<{
  keys: ReadonlySet<string>;
  active: boolean;
}>();

export async function prepareMemoryArtifactMutation(
  targets: ReadonlyArray<{ workspaceDir: string; relativePath: string } & MemoryArtifactResource>,
) {
  const addresses = await Promise.all(targets.map(prepareMutationAddress));
  const keys = [
    ...new Set(
      addresses.flatMap((address) => {
        if (!address) {
          return [];
        }
        const addressKeys = [`record:${address.storeKey}`];
        if (address.hostPath) {
          addressKeys.push(`host:${address.hostPath}`);
        }
        return addressKeys;
      }),
    ),
  ];
  return <T>(task: () => Promise<T>) => {
    const admitted = admittedMemoryArtifactMutations.getStore();
    if (admitted?.active) {
      if (!keys.every((key) => admitted.keys.has(key))) {
        throw new Error("Nested memory publication exceeds its admitted targets");
      }
      return task();
    }
    return enqueueKeyedTask({
      tails: memoryArtifactMutations,
      keys,
      task: () => {
        const admission = { keys: new Set(keys), active: true };
        return admittedMemoryArtifactMutations.run(admission, async () => {
          try {
            return await task();
          } finally {
            admission.active = false;
          }
        });
      },
    });
  };
}

function recoverySequenceForAddress(address: Pick<MemoryArtifactAddress, "hostPath">) {
  return address.hostPath
    ? readMemoryArtifactHostRecoverySequence(address.hostPath)
    : Promise.resolve(-1);
}

type MemoryArtifactWriteParams = {
  workspaceDir: string;
  relativePath: string;
  contentBefore: string | Uint8Array;
  contentBeforeExists?: boolean;
  contentAfter: string | Uint8Array;
  originClass: MemoryArtifactOriginClass;
  quarantineMatchScope?: MemoryArtifactQuarantineScope;
  observedAt: number;
  sessionId?: string;
  sessionKey?: string;
} & MemoryArtifactResource;

export async function recordMemoryArtifactWriteProvenance(
  params: MemoryArtifactWriteParams,
): Promise<(() => Promise<void>) | undefined> {
  return (await reserveMemoryArtifactWrite(params, false))?.rollback;
}

export async function reserveMemoryArtifactWriteProvenance(params: MemoryArtifactWriteParams) {
  return reserveMemoryArtifactWrite(params, true);
}

async function reserveMemoryArtifactWrite(
  params: MemoryArtifactWriteParams,
  preservePrevious: boolean,
) {
  const address = await prepareMutationAddress(params);
  if (!address) {
    return undefined;
  }
  const store = openStore(address.resourceId);
  const reservationId = randomUUID();
  const beforeHash = sha256Hex(params.contentBefore);
  const afterHash = sha256Hex(params.contentAfter);
  const observationSequence = await allocateMemoryArtifactObservationSequence();
  const recoverySequence = await recoverySequenceForAddress(address);
  let previous: StoredMemoryArtifactProvenance | undefined;
  let reserved: StoredMemoryArtifactProvenance;
  let observation = await store.observe(address.storeKey);
  for (;;) {
    previous = normalizeStoredProvenance(observation.value, address);
    const certified =
      params.contentBeforeExists === false
        ? undefined
        : previous && provenanceForHash(previous, beforeHash, recoverySequence);
    const originClass =
      params.originClass === "agent" &&
      (!certified || (certified.originClass === "agent" && certified.fileHash === beforeHash))
        ? "agent"
        : "untrusted";
    reserved = {
      version: 1,
      workspaceKey: address.workspaceKey,
      relativePath: address.relativePath,
      fileHash: afterHash,
      originClass,
      ...(originClass === "untrusted"
        ? {
            quarantineMatchScope:
              params.quarantineMatchScope === "path" ||
              certified?.quarantineMatchScope === "path" ||
              (params.quarantineMatchScope === undefined &&
                !isCuratedMemoryArtifactPath(address.relativePath))
                ? ("path" as const)
                : (params.quarantineMatchScope ??
                  certified?.quarantineMatchScope ??
                  ("hash" as const)),
          }
        : {}),
      observedAt: params.observedAt,
      ...(params.sessionId ? { sessionId: params.sessionId } : {}),
      ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
      reservationId,
      observationSequence,
      ...(preservePrevious
        ? { pendingWrite: { beforeHash, ...(certified ? { previous: certified } : {}) } }
        : {}),
    };
    const result = await store.compareAndApply(address.storeKey, observation.comparison, {
      operation: "update",
      action: "set",
      value: reserved,
    });
    if (result.status !== "conflict") {
      break;
    }
    observation = result.current;
  }

  const settle = async (value: StoredMemoryArtifactProvenance | undefined) => {
    const rollbackStore = openStore(address.resourceId);
    let current = await rollbackStore.observe(address.storeKey);
    while (current.value?.reservationId === reservationId) {
      const inherited = [
        ...(value?.inheritedQuarantines ?? []),
        ...(current.value.inheritedQuarantines ?? []),
      ];
      const byContent = new Map<string, (typeof inherited)[number]>();
      for (const record of inherited) {
        const key = `${record.fileHash}:${record.pendingBeforeHash ?? ""}:${record.quarantineMatchScope ?? ""}`;
        const prior = byContent.get(key);
        if (!prior || (record.observationSequence ?? 0) >= (prior.observationSequence ?? 0)) {
          byContent.set(key, record);
        }
      }
      const inheritedQuarantines = [...byContent.values()];
      const { pendingWrite: _pending, ...currentValue } = current.value;
      const settled = inheritedQuarantines.length
        ? {
            ...(value ?? { ...currentValue, ownProvenanceAbsent: true as const }),
            inheritedQuarantines,
          }
        : value;
      const result = await rollbackStore.compareAndApply(
        address.storeKey,
        current.comparison,
        settled
          ? { operation: "update", action: "set", value: settled }
          : { operation: "delete", action: "delete" },
      );
      if (result.status !== "conflict") {
        return;
      }
      current = result.current;
    }
  };
  return {
    rollback: () => settle(previous),
    commit: async (contentAfter: string | Uint8Array) => {
      const { pendingWrite: _pendingWrite, ...committed } = reserved;
      return settle({
        ...committed,
        fileHash: sha256Hex(contentAfter),
        observationSequence: await allocateMemoryArtifactObservationSequence(),
      });
    },
  };
}

function provenanceForHash(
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

export async function recordCuratedMemoryArtifactRewrite(
  params: {
    workspaceDir: string;
    relativePath: string;
    contentAfter: string;
    observedAt: number;
  } & MemoryArtifactResource,
): Promise<(() => Promise<void>) | undefined> {
  const relativePath = normalizeMemoryArtifactRelativePath(params.relativePath);
  if (!relativePath || !isCuratedMemoryArtifactPath(relativePath)) {
    return undefined;
  }
  let contentBefore: Uint8Array = new Uint8Array();
  const resourceId = await resolveResourceId(params);
  try {
    contentBefore = await readCurrentBytes(params.workspaceDir, relativePath, resourceId);
  } catch (error) {
    if (!isMissingPathError(error) && !isMissingPathError(readErrorCause(error))) {
      throw error;
    }
  }
  return await recordMemoryArtifactWriteProvenance({
    ...params,
    resourceId,
    relativePath,
    contentBefore,
    originClass: "agent",
  });
}

async function readCurrentBytes(
  workspaceDir: string,
  relativePath: string,
  resourceId: string | null,
): Promise<Uint8Array> {
  const filePath = path.join(workspaceDir, relativePath);
  if (resourceId === null) {
    return await fs.readFile(filePath);
  }
  const access = getAgentWorkspaceAccess(workspaceDir);
  if (access?.memoryResource?.id !== resourceId) {
    throw new WorkspaceAccessUnavailableError("Workspace memory resource changed");
  }
  const maintenance = access?.memoryFiles?.maintenance;
  if (maintenance) {
    return await maintenance.readFile(filePath);
  }
  return access
    ? await access.bridge.readFile({
        filePath: relativePath,
        maxBytes: MAX_WORKSPACE_BOOTSTRAP_FILE_BYTES,
      })
    : await fs.readFile(filePath);
}

function readResourceFileHash(
  workspaceDir: string,
  relativePath: string,
  resourceId: string | null,
) {
  return readCurrentBytes(workspaceDir, relativePath, resourceId).then(
    sha256Hex,
    (error: unknown) => (isMissingPathError(error) ? null : undefined),
  );
}

type MemoryArtifactRemovalParams = {
  workspaceDir: string;
  relativePath: string;
  contentBefore: string | Uint8Array;
} & MemoryArtifactResource;

export function createMemoryArtifactRemovalContext() {
  const retirements = new Map<string, Promise<() => Promise<void>>>();
  return {
    prepareHost(hostPath: string) {
      let retirement = retirements.get(hostPath);
      if (!retirement) {
        retirement = prepareMemoryArtifactHostProvenanceRetirement(hostPath);
        retirements.set(hostPath, retirement);
      }
      return retirement;
    },
  };
}

export async function prepareMemoryArtifactProvenanceAbsence(
  params: Omit<MemoryArtifactRemovalParams, "contentBefore">,
  context = createMemoryArtifactRemovalContext(),
) {
  const address = await prepareMutationAddress(params);
  if (!address) {
    return undefined;
  }
  const store = openStore(address.resourceId);
  const captured = await store.observe(address.storeKey);
  const reservationId = captured.value?.reservationId;
  const retireHost = address.hostPath ? await context.prepareHost(address.hostPath) : undefined;
  return async () => {
    await retireHost?.();
    if (!reservationId) {
      return;
    }
    let current = captured;
    while (current.value?.reservationId === reservationId) {
      const result = await store.compareAndApply(address.storeKey, current.comparison, {
        operation: "delete",
        action: "delete",
      });
      if (result.status !== "conflict") {
        return;
      }
      current = result.current;
    }
  };
}

export async function clearMemoryArtifactProvenance(
  params: MemoryArtifactRemovalParams,
): Promise<void> {
  await (
    await captureMemoryArtifactRemoval(params, false)
  )?.();
}

export async function prepareMemoryArtifactProvenanceRemoval(
  params: MemoryArtifactRemovalParams,
  context = createMemoryArtifactRemovalContext(),
) {
  return captureMemoryArtifactRemoval(params, true, context);
}

async function captureMemoryArtifactRemoval(
  params: MemoryArtifactRemovalParams,
  allowCertified: boolean,
  context = createMemoryArtifactRemovalContext(),
): Promise<(() => Promise<void>) | undefined> {
  const address = await prepareMutationAddress(params);
  if (!address) {
    return undefined;
  }
  const expectedHash = sha256Hex(params.contentBefore);
  const store = openStore(address.resourceId);
  const captured = await store.observe(address.storeKey);
  const stored = normalizeStoredProvenance(captured.value, address);
  const recoverySequence = await recoverySequenceForAddress(address);
  const matches = Boolean(
    stored &&
    (stored.fileHash === expectedHash ||
      stored.pendingWrite?.beforeHash === expectedHash ||
      (allowCertified &&
        provenanceForHash(stored, expectedHash, recoverySequence)?.originClass === "untrusted")),
  );
  if (!matches && !(allowCertified && address.hostPath)) {
    return undefined;
  }
  const retireHost =
    allowCertified && address.hostPath ? await context.prepareHost(address.hostPath) : undefined;
  return async () => {
    await retireHost?.();
    if (!matches || !stored) {
      return;
    }
    let observation = captured;
    while (observation.value?.reservationId === stored.reservationId) {
      const result = await store.compareAndApply(address.storeKey, observation.comparison, {
        operation: "delete",
        action: "delete",
      });
      if (result.status !== "conflict") {
        return;
      }
      observation = result.current;
    }
  };
}

export async function readMemoryArtifactProvenance(
  params: {
    workspaceDir: string;
    relativePath: string;
    fileHash?: string;
  } & MemoryArtifactResource,
): Promise<MemoryArtifactProvenance | undefined> {
  const observation = await readMemoryArtifactProvenanceObservation(params);
  return observation && toPublicProvenance(observation);
}

export async function readMemoryArtifactProvenanceObservation(
  params: {
    workspaceDir: string;
    relativePath: string;
    fileHash?: string;
  } & MemoryArtifactResource,
): Promise<MemoryArtifactProvenanceObservation | undefined> {
  const address = await resolveAddress(params);
  if (!address) {
    return undefined;
  }
  if (address.resourceId === null) {
    await prepareAgentWorkspaceMemoryHostTargets(
      path.join(params.workspaceDir, address.relativePath),
    );
  }
  const stored = normalizeStoredProvenance(
    await openStore(address.resourceId).lookup(address.storeKey),
    address,
  );
  if (!stored) {
    return undefined;
  }
  const recoverySequence = await recoverySequenceForAddress(address);
  if (
    stored.pendingWrite ||
    stored.inheritedQuarantines ||
    stored.quarantineMatchScope === "hash" ||
    isCuratedMemoryArtifactPath(address.relativePath)
  ) {
    const currentHash =
      params.fileHash ??
      (await (stored.pendingWrite || stored.inheritedQuarantines
        ? readResourceFileHash(params.workspaceDir, address.relativePath, address.resourceId)
        : readCurrentBytes(params.workspaceDir, address.relativePath, address.resourceId).then(
            sha256Hex,
            () => undefined,
          )));
    return provenanceForHash(stored, currentHash, recoverySequence);
  }
  return provenanceForHash(stored, params.fileHash, recoverySequence);
}

export async function listMemoryArtifactProvenance(
  params: {
    workspaceDir: string;
  } & MemoryArtifactResource,
): Promise<Array<{ relativePath: string; provenance: MemoryArtifactProvenance }>> {
  const resourceId = await resolveResourceId(params);
  if (resourceId === null) {
    await prepareAgentWorkspaceMemoryHostResources(params.workspaceDir);
  }
  const workspaceKey = resourceWorkspaceKey(params.workspaceDir, resourceId);
  const entries = await openStore(resourceId).entriesInKeyRange({
    keyStartInclusive: `${workspaceKey}:`,
    keyEndExclusive: `${workspaceKey};`,
    limit: Number.MAX_SAFE_INTEGER,
    order: "asc",
  });
  const selected = [];
  for (const entry of entries.toSorted((left, right) => left.createdAt - right.createdAt)) {
    const stored = normalizeStoredProvenance(entry.value, {
      workspaceKey,
      relativePath: entry.value.relativePath,
    });
    if (!stored) {
      continue;
    }
    const address = await resolveAddress({
      ...params,
      resourceId,
      relativePath: stored.relativePath,
    });
    const recoverySequence = address ? await recoverySequenceForAddress(address) : -1;
    const provenance = provenanceForHash(
      stored,
      stored.pendingWrite || stored.inheritedQuarantines || stored.quarantineMatchScope === "hash"
        ? await readResourceFileHash(params.workspaceDir, stored.relativePath, resourceId)
        : undefined,
      recoverySequence,
    );
    if (provenance) {
      selected.push({
        relativePath: stored.relativePath,
        provenance: toPublicProvenance(provenance),
      });
    }
  }
  return selected;
}
