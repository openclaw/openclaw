import { defineCodexBuildState } from "../build-state.js";
import type { CodexAppServerClient } from "./client.js";
import { isJsonObject, type JsonObject, type JsonValue } from "./protocol.js";

const DEFAULT_CODEX_RATE_LIMIT_CACHE_MAX_AGE_MS = 10 * 60_000;
const SPARSE_ACCOUNT_METADATA_KEYS = ["credits", "individualLimit", "planType"] as const;

type CodexRateLimitCacheState = {
  value: JsonValue | undefined;
  updatedAtMs: number;
  resetCredits?: JsonValue;
  resetCreditsUpdatedAtMs?: number;
  revision: number;
  accountGeneration: number;
  writeVersion: number;
};

const rateLimitsByClient = defineCodexBuildState(
  "openclaw.codexAppServerRateLimits",
  () => new WeakMap<CodexAppServerClient, CodexRateLimitCacheState>(),
)();

export function readCodexRateLimitsAccountGeneration(client: CodexAppServerClient): number {
  return rateLimitsByClient.get(client)?.accountGeneration ?? 0;
}

export function readCodexRateLimitsWriteVersion(client: CodexAppServerClient): number {
  return rateLimitsByClient.get(client)?.writeVersion ?? 0;
}

export function rememberCodexRateLimitsRead(
  client: CodexAppServerClient,
  value: JsonValue | undefined,
  source?: JsonValue,
  expectedAccountGeneration?: number,
  options?: {
    allowPositiveCount?: boolean | ((limits: JsonValue) => boolean);
    sourceWriteVersion?: number;
  },
): JsonValue | undefined {
  if (value === undefined) {
    return undefined;
  }
  const current = rateLimitsByClient.get(client);
  const currentGeneration = current?.accountGeneration ?? 0;
  if (expectedAccountGeneration !== undefined && currentGeneration !== expectedAccountGeneration) {
    return undefined;
  }
  const now = Date.now();
  const incoming = rateLimitBuckets(value);
  const cachedNewerThanSource =
    options?.sourceWriteVersion !== undefined &&
    (current?.writeVersion ?? 0) > options.sourceWriteVersion;
  const limits = preserveSpendControl(
    value,
    incoming,
    source,
    current?.value,
    cachedNewerThanSource,
  );
  const hasResetCredits = isJsonObject(limits) && Object.hasOwn(limits, "rateLimitResetCredits");
  const resetCredits = hasResetCredits ? limits.rateLimitResetCredits : undefined;
  const allowPositiveCount =
    typeof options?.allowPositiveCount === "function"
      ? options.allowPositiveCount(limits)
      : options?.allowPositiveCount;
  const cacheResetCredits =
    hasResetCredits && !(allowPositiveCount === false && hasPositiveResetCount(resetCredits));
  const storedValue = hasResetCredits
    ? (({ rateLimitResetCredits: _rc, ...rest }) => rest)(limits)
    : limits;
  rateLimitsByClient.set(client, {
    value: storedValue,
    updatedAtMs: now,
    ...(cacheResetCredits ? { resetCredits, resetCreditsUpdatedAtMs: now } : {}),
    revision: (current?.revision ?? 0) + Number(incoming.some(([id]) => id === "codex")),
    accountGeneration: currentGeneration,
    writeVersion: (current?.writeVersion ?? 0) + 1,
  });
  return limits;
}

export function rememberCodexResetCreditsRead(
  client: CodexAppServerClient,
  value: JsonValue | undefined,
  expectedAccountGeneration?: number,
  options?: { allowPositiveCount?: boolean },
): boolean {
  const current = rateLimitsByClient.get(client);
  const currentGeneration = current?.accountGeneration ?? 0;
  if (expectedAccountGeneration !== undefined && currentGeneration !== expectedAccountGeneration) {
    return false;
  }
  if (!isJsonObject(value) || !Object.hasOwn(value, "rateLimitResetCredits")) {
    return true;
  }
  const resetCredits = value.rateLimitResetCredits;
  if (options?.allowPositiveCount === false && hasPositiveResetCount(resetCredits)) {
    if (current?.resetCreditsUpdatedAtMs !== undefined) {
      rateLimitsByClient.set(client, {
        value: current.value,
        updatedAtMs: current.updatedAtMs,
        revision: current.revision,
        accountGeneration: currentGeneration,
        writeVersion: current.writeVersion,
      });
    }
    return true;
  }
  rateLimitsByClient.set(client, {
    value: current?.value,
    updatedAtMs: current?.updatedAtMs ?? 0,
    resetCredits,
    resetCreditsUpdatedAtMs: Date.now(),
    revision: current?.revision ?? 0,
    accountGeneration: currentGeneration,
    writeVersion: current?.writeVersion ?? 0,
  });
  return true;
}

function hasPositiveResetCount(resetCredits: JsonValue | undefined): boolean {
  return (
    isJsonObject(resetCredits) &&
    typeof resetCredits.availableCount === "number" &&
    Number.isFinite(resetCredits.availableCount) &&
    resetCredits.availableCount > 0
  );
}

export function mergeCodexRateLimitsUpdate(
  client: CodexAppServerClient,
  value: JsonValue | undefined,
): void {
  const update =
    isJsonObject(value) && isJsonObject(value.rateLimits) ? value.rateLimits : undefined;
  if (!update) {
    return;
  }
  const currentState = rateLimitsByClient.get(client);
  const current = currentState?.value;
  const limitId = readLimitId(update);
  rateLimitsByClient.set(client, {
    value: mergeRateLimitUpdate(current, update),
    updatedAtMs: Date.now(),
    ...(currentState?.resetCreditsUpdatedAtMs !== undefined
      ? {
          resetCredits: currentState.resetCredits,
          resetCreditsUpdatedAtMs: currentState.resetCreditsUpdatedAtMs,
        }
      : {}),
    revision: (currentState?.revision ?? 0) + Number(limitId === "codex"),
    accountGeneration: currentState?.accountGeneration ?? 0,
    writeVersion: (currentState?.writeVersion ?? 0) + 1,
  });
}

export function clearCodexRateLimitsCache(client: CodexAppServerClient): void {
  const current = rateLimitsByClient.get(client);
  rateLimitsByClient.set(client, {
    value: undefined,
    updatedAtMs: 0,
    revision: current?.revision ?? 0,
    accountGeneration: (current?.accountGeneration ?? 0) + 1,
    writeVersion: (current?.writeVersion ?? 0) + 1,
  });
}

export function readCodexRateLimitsRevision(client: CodexAppServerClient): number {
  return rateLimitsByClient.get(client)?.revision ?? 0;
}

export function readRecentCodexRateLimits(
  client: CodexAppServerClient,
  maxAgeMs = DEFAULT_CODEX_RATE_LIMIT_CACHE_MAX_AGE_MS,
): JsonValue | undefined {
  const state = rateLimitsByClient.get(client);
  if (!state || state.value === undefined) {
    return undefined;
  }
  const now = Date.now();
  if (maxAgeMs <= 0 || now - state.updatedAtMs >= maxAgeMs) {
    return undefined;
  }
  if (
    state.resetCreditsUpdatedAtMs !== undefined &&
    now - state.resetCreditsUpdatedAtMs < maxAgeMs &&
    isJsonObject(state.value)
  ) {
    return { ...state.value, rateLimitResetCredits: state.resetCredits ?? null };
  }
  return state.value;
}

function preserveSpendControl(
  value: JsonValue,
  incoming: [string, JsonObject][],
  source: JsonValue | undefined,
  cached: JsonValue | undefined,
  cachedNewerThanSource = false,
): JsonValue {
  if (!isJsonObject(value)) {
    return value;
  }
  const flags = new Map<string, boolean>();
  const prior = cachedNewerThanSource
    ? [...rateLimitBuckets(source), ...rateLimitBuckets(cached)]
    : [...rateLimitBuckets(cached), ...rateLimitBuckets(source)];
  for (const [id, bucket] of [...prior, ...incoming]) {
    if (typeof bucket.spendControlReached === "boolean") {
      flags.set(id, bucket.spendControlReached);
    }
  }
  if (!flags.size) {
    return value;
  }
  const primary = readObjectField(value, "rateLimits");
  const keyed = readObjectField(value, "rateLimitsByLimitId");
  const result = { ...value };
  const buckets = new Map(incoming);
  if (primary) {
    const id = readLimitId(primary);
    result.rateLimits = withSpendControl(primary, flags.get(id));
  }
  for (const [id, reached] of flags) {
    const bucket = buckets.get(id);
    if (bucket) {
      buckets.set(id, withSpendControl(bucket, reached));
    } else if (reached) {
      buckets.set(id, { limitId: id, spendControlReached: true });
    }
  }
  if (keyed || buckets.size > (primary ? 1 : 0)) {
    result.rateLimitsByLimitId = Object.fromEntries(buckets);
  }
  return result;
}

function withSpendControl(bucket: JsonObject, previous: JsonValue | undefined): JsonObject {
  return bucket.spendControlReached == null && typeof previous === "boolean"
    ? { ...bucket, spendControlReached: previous }
    : bucket;
}

function mergeRateLimitUpdate(current: JsonValue | undefined, update: JsonObject): JsonObject {
  const currentEnvelope = isJsonObject(current) ? current : undefined;
  const currentPrimary = readObjectField(currentEnvelope, "rateLimits");
  const currentByLimitId = readObjectField(currentEnvelope, "rateLimitsByLimitId");
  const limitId = readLimitId(update);
  const currentPrimaryLimitId = currentPrimary ? readLimitId(currentPrimary) : undefined;
  const currentForLimit =
    readObjectField(currentByLimitId, limitId) ??
    (currentPrimaryLimitId === limitId ? currentPrimary : undefined);
  const merged: JsonObject = withSpendControl(
    { ...update, limitId },
    currentForLimit?.spendControlReached,
  );
  for (const key of SPARSE_ACCOUNT_METADATA_KEYS) {
    const previous = currentForLimit?.[key] ?? currentPrimary?.[key];
    if (merged[key] == null && previous != null) {
      merged[key] = previous;
    }
  }
  const nextPrimary =
    !currentPrimary || currentPrimaryLimitId === limitId ? merged : currentPrimary;
  let nextByLimitId: JsonObject | undefined;
  if (currentByLimitId) {
    nextByLimitId = { ...currentByLimitId, [limitId]: merged };
  } else if (currentPrimary && currentPrimaryLimitId && currentPrimaryLimitId !== limitId) {
    nextByLimitId = {
      [currentPrimaryLimitId]: currentPrimary,
      [limitId]: merged,
    };
  }
  return {
    ...currentEnvelope,
    rateLimits: nextPrimary,
    ...(nextByLimitId ? { rateLimitsByLimitId: nextByLimitId } : {}),
  };
}

function rateLimitBuckets(value: JsonValue | undefined): [string, JsonObject][] {
  const entries: [string, JsonObject][] = [];
  if (!isJsonObject(value)) {
    return entries;
  }
  const primary = readObjectField(value, "rateLimits");
  if (primary) {
    entries.push([readLimitId(primary), primary]);
  } else if (typeof value.spendControlReached === "boolean") {
    entries.push([readLimitId(value), value]);
  }
  for (const [key, bucket] of Object.entries(readObjectField(value, "rateLimitsByLimitId") ?? {})) {
    if (isJsonObject(bucket)) {
      entries.push([readLimitId(bucket, key), bucket]);
    }
  }
  return entries;
}

function readLimitId(snapshot: JsonObject, fallback = "codex"): string {
  const value = snapshot.limitId;
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function readObjectField(value: JsonObject | undefined, key: string): JsonObject | undefined {
  return value && isJsonObject(value[key]) ? value[key] : undefined;
}
