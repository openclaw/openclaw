import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import {
  prepareAgentWorkspaceMemoryHostTargets,
  prepareAgentWorkspaceMemoryHostResources,
  prepareAgentWorkspaceMemoryLocalHostTargets,
  prepareAgentWorkspaceMemoryResourceById,
  WorkspaceAccessUnavailableError,
} from "../agents/workspace-access.js";
import { resolveIdentityPathViaExistingAncestorSync } from "../infra/path-existence.js";
import { enqueueKeyedTask } from "../plugin-sdk/keyed-async-queue.js";
import { resourceWorkspaceKey } from "./memory-artifact-identity.js";
import {
  isCuratedMemoryArtifactPath,
  normalizeMemoryArtifactRelativePath,
} from "./memory-artifact-path.js";
import {
  normalizeStoredProvenance,
  memoryArtifactProvenanceForHash as provenanceForHash,
  prepareLegacyMemoryArtifactSnapshot,
  allocateMemoryArtifactObservationSequence,
  readMemoryArtifactHostRecoverySequence,
  prepareMemoryArtifactHostProvenanceRetirement,
  openMemoryArtifactProvenanceStore as openStore,
  type MemoryArtifactProvenanceObservation,
  type MemoryArtifactQuarantineScope,
  type StoredMemoryArtifactProvenance,
} from "./memory-artifact-provenance-store.js";

type MemoryArtifactAddress = {
  workspaceKey: string;
  relativePath: string;
  storeKey: string;
  resourceId: string | null;
  hostPath?: string;
};

type CopyTarget = { workspaceDir: string; relativePath: string; resourceId: string | null };

async function resolveAddress(params: CopyTarget): Promise<MemoryArtifactAddress | undefined> {
  const relativePath = normalizeMemoryArtifactRelativePath(params.relativePath);
  if (!relativePath) {
    return undefined;
  }
  const { resourceId, workspaceDir } = params;
  let hostRoot: string | undefined;
  if (resourceId === null) {
    hostRoot = workspaceDir;
    await prepareAgentWorkspaceMemoryHostResources(
      workspaceDir,
      path.join(workspaceDir, relativePath),
    );
  } else {
    const resource = await prepareAgentWorkspaceMemoryResourceById(resourceId, workspaceDir);
    if (!resource) {
      throw new WorkspaceAccessUnavailableError(
        "Workspace memory resource changed; start its workspace provider first",
      );
    }
    hostRoot = resource.hostRoot;
  }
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

async function prepareMutationAddress(params: CopyTarget) {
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

export async function prepareMemoryArtifactMutation(targets: ReadonlyArray<CopyTarget>) {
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

type MemoryArtifactWriteParams = CopyTarget & {
  contentBefore: string | Uint8Array;
  contentBeforeExists?: boolean;
  contentAfter: string | Uint8Array;
  quarantineMatchScope?: MemoryArtifactQuarantineScope;
  observedAt: number;
  sessionId?: string;
  sessionKey?: string;
};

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
    reserved = {
      version: 1,
      workspaceKey: address.workspaceKey,
      relativePath: address.relativePath,
      fileHash: afterHash,
      originClass: "untrusted",
      quarantineMatchScope:
        params.quarantineMatchScope === "path" ||
        certified?.quarantineMatchScope === "path" ||
        (params.quarantineMatchScope === undefined &&
          !isCuratedMemoryArtifactPath(address.relativePath))
          ? "path"
          : "hash",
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
  params: CopyTarget,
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

export async function readMemoryArtifactProvenanceObservation(
  params: CopyTarget & { fileHash: string },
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
  return provenanceForHash(stored, params.fileHash, recoverySequence);
}
