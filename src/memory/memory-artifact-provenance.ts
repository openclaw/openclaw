import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import {
  listAgentIds,
  readAgentConfigEntry,
  resolveAgentWorkspaceDir,
} from "../agents/agent-scope-config.js";
import { getAgentWorkspaceAccess } from "../agents/workspace-access.js";
import { MAX_WORKSPACE_BOOTSTRAP_FILE_BYTES } from "../agents/workspace-bootstrap-read.js";
import { runtimeConfigPublication } from "../config/runtime-config-publication.js";
import { getRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isMissingPathError, readErrorCause } from "../infra/errors.js";
import { createCorePluginStateKeyedStore } from "../plugin-state/plugin-state-store.js";
import { isDeeplyFrozenPlainData } from "../shared/immutable-data.js";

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

export type MemoryProvenanceMode = "enforce" | "off";

export function resolveAgentMemoryProvenanceMode(
  cfg: OpenClawConfig,
  agentId: string,
): MemoryProvenanceMode {
  return (
    readAgentConfigEntry(cfg, agentId)?.memoryProvenance ??
    cfg.agents?.defaults?.memoryProvenance ??
    "enforce"
  );
}

const enforcingAgentsByConfig = new WeakMap<
  OpenClawConfig,
  { publication: object | undefined; enforcing: ReadonlyMap<string, string[]> }
>();

function resolveEnforcingAgentsByWorkspaceKey(cfg: OpenClawConfig): ReadonlyMap<string, string[]> {
  const current = runtimeConfigPublication.current;
  const publication = current?.config === cfg ? current.revision : undefined;
  const cacheable = publication !== undefined || isDeeplyFrozenPlainData(cfg);
  const cached = cacheable ? enforcingAgentsByConfig.get(cfg) : undefined;
  if (cached && cached.publication === publication) {
    return cached.enforcing;
  }
  const enforcing = new Map<string, string[]>();
  for (const agentId of listAgentIds(cfg)) {
    const key = sha256Hex(normalizeWorkspaceKey(resolveAgentWorkspaceDir(cfg, agentId)));
    const agents = enforcing.get(key) ?? [];
    if (resolveAgentMemoryProvenanceMode(cfg, agentId) !== "off") {
      agents.push(agentId);
    }
    enforcing.set(key, agents);
  }
  if (cacheable) {
    enforcingAgentsByConfig.set(cfg, { publication, enforcing });
  }
  return enforcing;
}

export function listWorkspaceMemoryProvenanceEnforcingAgents(
  cfg: OpenClawConfig,
  workspaceDir: string,
): readonly string[] {
  return (
    resolveEnforcingAgentsByWorkspaceKey(cfg).get(sha256Hex(normalizeWorkspaceKey(workspaceDir))) ??
    []
  );
}

function isMemoryProvenanceOff(workspaceKey: string): boolean {
  const cfg = getRuntimeConfigSnapshot();
  return cfg ? resolveEnforcingAgentsByWorkspaceKey(cfg).get(workspaceKey)?.length === 0 : false;
}

export function isMemoryProvenanceOffForWorkspace(workspaceDir: string): boolean {
  return isMemoryProvenanceOff(sha256Hex(normalizeWorkspaceKey(workspaceDir)));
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
    !/^[a-f0-9]{64}$/u.test(value.fileHash) ||
    (value.originClass !== "agent" && value.originClass !== "untrusted") ||
    !Number.isSafeInteger(value.observedAt) ||
    typeof value.reservationId !== "string" ||
    value.reservationId.length === 0
  ) {
    return undefined;
  }
  return value;
}

function toPublicProvenance(
  stored: StoredMemoryArtifactProvenance,
  provenanceOff: boolean,
): MemoryArtifactProvenance {
  return {
    fileHash: stored.fileHash,
    originClass: provenanceOff ? "agent" : stored.originClass,
    observedAt: stored.observedAt,
    ...(stored.sessionId ? { sessionId: stored.sessionId } : {}),
    ...(stored.sessionKey ? { sessionKey: stored.sessionKey } : {}),
  };
}

export async function recordMemoryArtifactWriteProvenance(params: {
  workspaceDir: string;
  relativePath: string;
  contentBefore: string | Uint8Array;
  contentAfter: string;
  originClass: MemoryArtifactOriginClass;
  observedAt: number;
  sessionId?: string;
  sessionKey?: string;
}): Promise<(() => Promise<void>) | undefined> {
  const address = resolveAddress(params);
  if (!address) {
    return undefined;
  }
  const store = openStore();
  const provenanceOff = isMemoryProvenanceOff(address.workspaceKey);
  const reservationId = randomUUID();
  const beforeHash = sha256Hex(params.contentBefore);
  const afterHash = sha256Hex(params.contentAfter);
  let previous: StoredMemoryArtifactProvenance | undefined;
  let observation = await store.observe(address.storeKey);
  for (;;) {
    previous = normalizeStoredProvenance(observation.value, address);
    // A stale curated record means an unrecorded writer (Control UI, editor,
    // sync) replaced the bytes it certified; classify as if no record exists.
    // Daily files keep the record sticky so flush quarantine survives edits.
    const certified =
      isCuratedMemoryArtifactPath(address.relativePath) && previous?.fileHash !== beforeHash
        ? undefined
        : previous;
    const originClass =
      provenanceOff ||
      (params.originClass === "agent" &&
        (!certified || (certified.originClass === "agent" && certified.fileHash === beforeHash)))
        ? "agent"
        : "untrusted";
    const result = await store.compareAndApply(address.storeKey, observation.comparison, {
      operation: "update",
      action: "set",
      value: {
        version: 1,
        workspaceKey: address.workspaceKey,
        relativePath: address.relativePath,
        fileHash: afterHash,
        originClass,
        observedAt: params.observedAt,
        ...(params.sessionId ? { sessionId: params.sessionId } : {}),
        ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
        reservationId,
      },
    });
    if (result.status !== "conflict") {
      break;
    }
    observation = result.current;
  }

  return async () => {
    const rollbackStore = openStore();
    let current = await rollbackStore.observe(address.storeKey);
    while (current.value?.reservationId === reservationId) {
      const result = await rollbackStore.compareAndApply(
        address.storeKey,
        current.comparison,
        previous
          ? { operation: "update", action: "set", value: previous }
          : { operation: "delete", action: "delete" },
      );
      if (result.status !== "conflict") {
        return;
      }
      current = result.current;
    }
  };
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

export async function clearMemoryArtifactProvenance(params: {
  workspaceDir: string;
  relativePath: string;
  contentBefore: string;
}): Promise<void> {
  const address = resolveAddress(params);
  if (!address) {
    return;
  }
  const expectedHash = sha256Hex(params.contentBefore);
  const store = openStore();
  let observation = await store.observe(address.storeKey);
  while (observation.value?.fileHash === expectedHash) {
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
  if (isCuratedMemoryArtifactPath(address.relativePath)) {
    // An unreadable file keeps its recorded class.
    const currentHash =
      params.fileHash ??
      (await readCurrentBytes(params.workspaceDir, address.relativePath).then(
        sha256Hex,
        () => undefined,
      ));
    // The record certifies only the bytes it hashed; other bytes are owner-controlled.
    if (currentHash && currentHash !== stored.fileHash) {
      return undefined;
    }
  }
  return toPublicProvenance(stored, isMemoryProvenanceOff(address.workspaceKey));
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
  const provenanceOff = isMemoryProvenanceOff(workspaceKey);
  // Stable sorting preserves the store's key order when creation times tie.
  return entries
    .toSorted((left, right) => left.createdAt - right.createdAt)
    .flatMap((entry) => {
      const stored = normalizeStoredProvenance(entry.value, {
        workspaceKey,
        relativePath: entry.value.relativePath,
      });
      return stored
        ? [
            {
              relativePath: stored.relativePath,
              provenance: toPublicProvenance(stored, provenanceOff),
            },
          ]
        : [];
    });
}
