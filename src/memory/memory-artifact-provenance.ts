import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { getAgentWorkspaceAccess } from "../agents/workspace-access.js";
import { MAX_WORKSPACE_BOOTSTRAP_FILE_BYTES } from "../agents/workspace-bootstrap-read.js";
import { isMissingPathError, readErrorCause } from "../infra/errors.js";
import { createCorePluginStateKeyedStore } from "../plugin-state/plugin-state-store.js";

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

type StoredMemoryArtifactProvenance = MemoryArtifactProvenance & {
  version: 1;
  workspaceKey: string;
  relativePath: string;
  reservationId: string;
  pendingWrite?: {
    beforeHash: string;
    previous?: MemoryArtifactProvenance;
  };
};

type MemoryArtifactAddress = {
  workspaceKey: string;
  relativePath: string;
  storeKey: string;
};

function normalizeWorkspaceKey(workspaceDir: string): string {
  const resolved = path.resolve(workspaceDir);
  let canonical = resolved;
  try {
    // Provenance follows the physical workspace so symlink or junction aliases
    // cannot split the writer and reader into different trust records.
    canonical = realpathSync.native(resolved);
  } catch (error) {
    if (!isMissingPathError(error)) {
      throw error;
    }
  }
  const normalized = canonical.replaceAll("\\", "/");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

/** Root MEMORY.md/USER.md and personal USER.md: records certify only the bytes they hashed. */
function isCuratedMemoryArtifactPath(relativePath: string): boolean {
  return (
    ["MEMORY.md", "memory.md", "USER.md"].includes(relativePath) ||
    /^users\/[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}\/USER\.md$/.test(relativePath)
  );
}

export function normalizeMemoryArtifactRelativePath(relativePath: string): string | undefined {
  const normalized = relativePath.replaceAll("\\", "/");
  if (
    !normalized ||
    normalized.startsWith("/") ||
    normalized.split("/").some((segment) => segment === "..")
  ) {
    return undefined;
  }
  if (isCuratedMemoryArtifactPath(normalized)) {
    return normalized;
  }
  if (!normalized.startsWith("memory/") || !normalized.endsWith(".md")) {
    return undefined;
  }
  if (normalized.startsWith("memory/dreaming/") || normalized.startsWith("memory/.dreams/")) {
    return undefined;
  }
  return normalized;
}

function resolveAddress(params: {
  workspaceDir: string;
  relativePath: string;
}): MemoryArtifactAddress | undefined {
  const relativePath = normalizeMemoryArtifactRelativePath(params.relativePath);
  if (!relativePath) {
    return undefined;
  }
  const workspaceKey = sha256Hex(normalizeWorkspaceKey(params.workspaceDir));
  return {
    workspaceKey,
    relativePath,
    storeKey: `${workspaceKey}:${sha256Hex(relativePath)}`,
  };
}

function openStore() {
  return createCorePluginStateKeyedStore<StoredMemoryArtifactProvenance>({
    ownerId: MEMORY_ARTIFACT_PROVENANCE_OWNER_ID,
    namespace: MEMORY_ARTIFACT_PROVENANCE_NAMESPACE,
    maxEntries: MEMORY_ARTIFACT_PROVENANCE_MAX_ENTRIES,
    overflowPolicy: "reject-new",
  });
}

function normalizeStoredProvenance(
  value: StoredMemoryArtifactProvenance | undefined,
  address: Pick<MemoryArtifactAddress, "workspaceKey" | "relativePath">,
): StoredMemoryArtifactProvenance | undefined {
  if (
    value?.version !== 1 ||
    value.workspaceKey !== address.workspaceKey ||
    value.relativePath !== address.relativePath ||
    !isMemoryArtifactProvenance(value) ||
    typeof value.reservationId !== "string" ||
    value.reservationId.length === 0 ||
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

function toPublicProvenance(stored: StoredMemoryArtifactProvenance): MemoryArtifactProvenance {
  return {
    fileHash: stored.fileHash,
    originClass: stored.originClass,
    observedAt: stored.observedAt,
    ...(stored.sessionId ? { sessionId: stored.sessionId } : {}),
    ...(stored.sessionKey ? { sessionKey: stored.sessionKey } : {}),
  };
}

type MemoryArtifactWriteParams = {
  workspaceDir: string;
  relativePath: string;
  contentBefore: string | Uint8Array;
  contentAfter: string | Uint8Array;
  originClass: MemoryArtifactOriginClass;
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
  const address = resolveAddress(params);
  if (!address) {
    return undefined;
  }
  const store = openStore();
  const reservationId = randomUUID();
  const beforeHash = sha256Hex(params.contentBefore);
  const afterHash = sha256Hex(params.contentAfter);
  let previous: StoredMemoryArtifactProvenance | undefined;
  let reserved: StoredMemoryArtifactProvenance;
  let observation = await store.observe(address.storeKey);
  for (;;) {
    previous = normalizeStoredProvenance(observation.value, address);
    // A stale curated record means an unrecorded writer (Control UI, editor,
    // sync) replaced the bytes it certified; classify as if no record exists.
    // Daily files keep the record sticky so flush quarantine survives edits.
    const certified = previous && provenanceForHash(previous, beforeHash);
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
      observedAt: params.observedAt,
      ...(params.sessionId ? { sessionId: params.sessionId } : {}),
      ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
      reservationId,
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
    const rollbackStore = openStore();
    let current = await rollbackStore.observe(address.storeKey);
    while (current.value?.reservationId === reservationId) {
      const result = await rollbackStore.compareAndApply(
        address.storeKey,
        current.comparison,
        value
          ? { operation: "update", action: "set", value }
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
    commit: (contentAfter: string | Uint8Array) => {
      const { pendingWrite: _pendingWrite, ...committed } = reserved;
      return settle({ ...committed, fileHash: sha256Hex(contentAfter) });
    },
  };
}

function provenanceForHash(
  stored: StoredMemoryArtifactProvenance,
  currentHash: string | null | undefined,
): MemoryArtifactProvenance | undefined {
  if (stored.pendingWrite && currentHash === null) {
    return undefined;
  }
  if (stored.pendingWrite && currentHash === stored.pendingWrite.beforeHash) {
    return stored.pendingWrite.previous;
  }
  if (
    isCuratedMemoryArtifactPath(stored.relativePath) &&
    currentHash &&
    currentHash !== stored.fileHash
  ) {
    return undefined;
  }
  return toPublicProvenance(stored);
}

/**
 * Automatic rewrite of a curated file (dreaming promotion, memory forget). The owner reads the
 * current bytes itself, so the new bytes inherit their class: a caller cannot mark untrusted
 * content trusted. Daily files are not recorded; their quarantine stays sticky.
 */
export async function recordCuratedMemoryArtifactRewrite(params: {
  workspaceDir: string;
  relativePath: string;
  contentAfter: string;
  observedAt: number;
}): Promise<(() => Promise<void>) | undefined> {
  const relativePath = normalizeMemoryArtifactRelativePath(params.relativePath);
  if (!relativePath || !isCuratedMemoryArtifactPath(relativePath)) {
    return undefined;
  }
  let contentBefore: Uint8Array = new Uint8Array();
  try {
    contentBefore = await readCurrentBytes(params.workspaceDir, relativePath);
  } catch (error) {
    if (!isMissingPathError(error) && !isMissingPathError(readErrorCause(error))) {
      throw error;
    }
  }
  return await recordMemoryArtifactWriteProvenance({
    ...params,
    relativePath,
    contentBefore,
    originClass: "agent",
  });
}

async function readCurrentBytes(workspaceDir: string, relativePath: string): Promise<Uint8Array> {
  const access = getAgentWorkspaceAccess(workspaceDir);
  const filePath = path.join(workspaceDir, relativePath);
  // Memory maintenance reads curated files whole; the document bridge applies the bootstrap cap.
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

function readPendingHostFileHash(workspaceDir: string, relativePath: string) {
  // Pending reservations describe the Gateway host publication, not a remote workspace copy.
  // A missing file has no published bytes; other read failures retain the recorded class.
  return fs
    .readFile(path.join(workspaceDir, relativePath))
    .then(sha256Hex, (error: unknown) => (isMissingPathError(error) ? null : undefined));
}

export async function clearMemoryArtifactProvenance(params: {
  workspaceDir: string;
  relativePath: string;
  contentBefore: string | Uint8Array;
}): Promise<void> {
  const address = resolveAddress(params);
  if (!address) {
    return;
  }
  const expectedHash = sha256Hex(params.contentBefore);
  const store = openStore();
  let observation = await store.observe(address.storeKey);
  while (
    observation.value?.fileHash === expectedHash ||
    observation.value?.pendingWrite?.beforeHash === expectedHash
  ) {
    const result = await store.compareAndApply(address.storeKey, observation.comparison, {
      operation: "delete",
      action: "delete",
    });
    if (result.status !== "conflict") {
      return;
    }
    observation = result.current;
  }
}

export async function readMemoryArtifactProvenance(params: {
  workspaceDir: string;
  relativePath: string;
  fileHash?: string;
}): Promise<MemoryArtifactProvenance | undefined> {
  const address = resolveAddress(params);
  if (!address) {
    return undefined;
  }
  const stored = normalizeStoredProvenance(await openStore().lookup(address.storeKey), address);
  if (!stored) {
    return undefined;
  }
  if (stored.pendingWrite || isCuratedMemoryArtifactPath(address.relativePath)) {
    // An unreadable file keeps its recorded class.
    const currentHash =
      params.fileHash ??
      (await (stored.pendingWrite
        ? readPendingHostFileHash(params.workspaceDir, address.relativePath)
        : readCurrentBytes(params.workspaceDir, address.relativePath).then(
            sha256Hex,
            () => undefined,
          )));
    return provenanceForHash(stored, currentHash);
  }
  return toPublicProvenance(stored);
}

export async function listMemoryArtifactProvenance(params: {
  workspaceDir: string;
}): Promise<Array<{ relativePath: string; provenance: MemoryArtifactProvenance }>> {
  const workspaceKey = sha256Hex(normalizeWorkspaceKey(params.workspaceDir));
  // The adjacent ASCII separators bound exactly this workspace's key prefix.
  const entries = await openStore().entriesInKeyRange({
    keyStartInclusive: `${workspaceKey}:`,
    keyEndExclusive: `${workspaceKey};`,
    limit: Number.MAX_SAFE_INTEGER,
    order: "asc",
  });
  // Stable sorting preserves the store's key order when creation times tie.
  const selected = [];
  for (const entry of entries.toSorted((left, right) => left.createdAt - right.createdAt)) {
    const stored = normalizeStoredProvenance(entry.value, {
      workspaceKey,
      relativePath: entry.value.relativePath,
    });
    if (!stored) {
      continue;
    }
    const provenance = stored.pendingWrite
      ? provenanceForHash(
          stored,
          await readPendingHostFileHash(params.workspaceDir, stored.relativePath),
        )
      : toPublicProvenance(stored);
    if (provenance) {
      selected.push({ relativePath: stored.relativePath, provenance });
    }
  }
  return selected;
}
