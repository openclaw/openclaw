import os from "node:os";
import v8 from "node:v8";
import { readProcessMemoryLimitBytes } from "../../infra/host-memory.js";
import type { SessionActorStoredState } from "./session-actor-hydration.types.js";

const MIB = 1024 * 1024;
const GIB = 1024 ** 3;
const SMALL_RESIDENCY_BYTES = 8 * MIB;
const MEDIUM_RESIDENCY_BYTES = 32 * MIB;
const LARGE_RESIDENCY_BYTES = 64 * MIB;
const MEDIUM_HOST_MEMORY_BYTES = 8 * GIB;
const LARGE_HOST_MEMORY_BYTES = 64 * GIB;
const MAX_WORKER_HEAP_FRACTION = 16;
const MAX_ESTIMATE_DEPTH = 24;

const cachedRowBytes = new WeakMap<object, number>();

export function resolveSessionActorResidencyBudgetBytes(): number {
  const total = os.totalmem();
  const constrained = readProcessMemoryLimitBytes();
  const effectiveBytes = constrained > 0 ? Math.min(total, constrained) : total;
  let hostTierBytes = SMALL_RESIDENCY_BYTES;
  if (effectiveBytes >= LARGE_HOST_MEMORY_BYTES) {
    hostTierBytes = LARGE_RESIDENCY_BYTES;
  } else if (effectiveBytes >= MEDIUM_HOST_MEMORY_BYTES) {
    hostTierBytes = MEDIUM_RESIDENCY_BYTES;
  }
  const heapLimitBytes = v8.getHeapStatistics().heap_size_limit;
  if (heapLimitBytes > 0) {
    const heapCapBytes = Math.max(
      SMALL_RESIDENCY_BYTES,
      Math.floor(heapLimitBytes / MAX_WORKER_HEAP_FRACTION),
    );
    return Math.min(hostTierBytes, heapCapBytes);
  }
  return hostTierBytes;
}

function estimateDeepValueBytes(value: object, seen?: Set<object>): number {
  const visited = seen ?? new Set<object>();
  const pending = [value];
  let total = 0;
  while (pending.length) {
    total += estimateValueBytes(pending.pop(), MAX_ESTIMATE_DEPTH - 1, visited, pending);
  }
  return total;
}

function estimateValueBytes(
  value: unknown,
  depth: number,
  seen?: Set<object>,
  pending?: object[],
): number {
  if (value === null || value === undefined) {
    return 8;
  }
  if (typeof value === "string") {
    return 32 + (value.length < 64 ? value.length * 2 : Buffer.byteLength(value, "utf8"));
  }
  const kind = typeof value;
  if (kind === "number" || kind === "boolean" || kind === "bigint" || kind === "symbol") {
    return 8;
  }
  if (kind !== "object") {
    return 64;
  }
  if (depth >= MAX_ESTIMATE_DEPTH) {
    if (!pending) {
      return estimateDeepValueBytes(value, seen);
    }
    pending.push(value);
    return 0;
  }
  if (seen) {
    if (seen.has(value)) {
      return 8;
    }
    seen.add(value);
  }
  if (ArrayBuffer.isView(value)) {
    return 64 + value.byteLength;
  }
  if (value instanceof ArrayBuffer) {
    return 64 + value.byteLength;
  }
  if (Array.isArray(value)) {
    let total = 64 + value.length * 8;
    for (const item of value) {
      total += estimateValueBytes(item, depth + 1, seen, pending);
    }
    return total;
  }
  if (value instanceof Map) {
    let total = 96;
    for (const [entryKey, entryValue] of value) {
      total +=
        16 +
        estimateValueBytes(entryKey, depth + 1, seen, pending) +
        estimateValueBytes(entryValue, depth + 1, seen, pending);
    }
    return total;
  }
  if (value instanceof Set) {
    let total = 96;
    for (const entryValue of value) {
      total += 16 + estimateValueBytes(entryValue, depth + 1, seen, pending);
    }
    return total;
  }
  if (value instanceof Date) {
    return 48;
  }
  const record = value as Record<string, unknown>;
  let total = 64;
  for (const key in record) {
    if (Object.hasOwn(record, key)) {
      total += 24 + key.length + estimateValueBytes(record[key], depth + 1, seen, pending);
    }
  }
  return total;
}

function estimateImmutableRowBytes(row: object): number {
  const cached = cachedRowBytes.get(row);
  if (cached !== undefined) {
    return cached;
  }
  const estimated = estimateValueBytes(row, 0);
  cachedRowBytes.set(row, estimated);
  return estimated;
}

function estimateImmutableMapBytes<K, V extends object>(map: Map<K, V>): number {
  let total = 96;
  for (const [key, value] of map) {
    total += 16 + estimateValueBytes(key, 0) + estimateImmutableRowBytes(value);
  }
  return total;
}

function estimateImmutableArrayBytes(items: readonly object[]): number {
  let total = 64 + items.length * 8;
  for (const item of items) {
    total += estimateImmutableRowBytes(item);
  }
  return total;
}

export function estimateSessionActorStoredStateBytes(state: SessionActorStoredState): number {
  const { transcript } = state;
  const seen = new Set<object>();
  let total =
    256 +
    estimateValueBytes(state.agentId, 0) +
    estimateValueBytes(state.path, 0) +
    estimateValueBytes(state.hot, 0, seen) +
    estimateValueBytes(state.entryRows, 0, seen) +
    estimateValueBytes(state.window, 0, seen) +
    estimateValueBytes(state.pendingInputs, 0, seen) +
    estimateImmutableMapBytes(state.completions) +
    estimateValueBytes(transcript.coldArchive, 0, seen) +
    estimateValueBytes(transcript.projection, 0, seen) +
    estimateImmutableMapBytes(transcript.identities) +
    estimateImmutableMapBytes(transcript.active) +
    estimateImmutableArrayBytes(transcript.navigation) +
    estimateValueBytes(transcript.contextMetadata, 0, seen) +
    estimateValueBytes(transcript.contextStats, 0, seen);
  for (const [seq, payload] of transcript.payloads) {
    total += 32 + estimateValueBytes(seq, 0) + payload.serializedBytes;
  }
  return total;
}
