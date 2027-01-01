import { defineCodexBuildState } from "../build-state.js";
import type { CodexAppServerClient } from "./client.js";
import { isJsonObject, type JsonObject, type JsonValue } from "./protocol.js";

const DEFAULT_CODEX_RATE_LIMIT_CACHE_MAX_AGE_MS = 10 * 60_000;
const SPARSE_ACCOUNT_METADATA_KEYS = ["credits", "individualLimit", "planType"] as const;

type CodexRateLimitCacheState = {
  value: JsonValue;
  updatedAtMs: number;
  codexUpdatedAtMs?: number;
  revision: number;
};

const rateLimitsByClient = defineCodexBuildState(
  "openclaw.codexAppServerRateLimits",
  () => new WeakMap<CodexAppServerClient, CodexRateLimitCacheState>(),
)();

export function rememberCodexRateLimitsRead(
  client: CodexAppServerClient,
  value: JsonValue | undefined,
): void {
  if (value !== undefined) {
    const currentState = rateLimitsByClient.get(client);
    const now = Date.now();
    const hasCodex = hasCodexRateLimit(value);
    rateLimitsByClient.set(client, {
      value,
      updatedAtMs: now,
      codexUpdatedAtMs: hasCodex ? now : currentState?.codexUpdatedAtMs,
      revision: (currentState?.revision ?? 0) + Number(hasCodex),
    });
  }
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
  const now = Date.now();
  rateLimitsByClient.set(client, {
    value: mergeRateLimitUpdate(current, update),
    updatedAtMs: now,
    codexUpdatedAtMs: limitId === "codex" ? now : currentState?.codexUpdatedAtMs,
    revision: (currentState?.revision ?? 0) + Number(limitId === "codex"),
  });
}

export function readCodexRateLimitsObservedAt(client: CodexAppServerClient): number | undefined {
  return rateLimitsByClient.get(client)?.codexUpdatedAtMs;
}

export function readCodexRateLimitsRevision(client: CodexAppServerClient): number {
  return rateLimitsByClient.get(client)?.revision ?? 0;
}

export function readRecentCodexRateLimits(
  client: CodexAppServerClient,
  maxAgeMs = DEFAULT_CODEX_RATE_LIMIT_CACHE_MAX_AGE_MS,
): JsonValue | undefined {
  const state = rateLimitsByClient.get(client);
  if (!state) {
    return undefined;
  }
  return maxAgeMs <= 0 || Date.now() - state.updatedAtMs >= maxAgeMs ? undefined : state.value;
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
  const merged: JsonObject = { ...update, limitId };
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

function hasCodexRateLimit(value: JsonValue): boolean {
  if (!isJsonObject(value)) {
    return false;
  }
  if (isJsonObject(value.rateLimits) && readLimitId(value.rateLimits) === "codex") {
    return true;
  }
  if (!isJsonObject(value.rateLimitsByLimitId)) {
    return false;
  }
  return Object.entries(value.rateLimitsByLimitId).some(([key, snapshot]) => {
    const id =
      isJsonObject(snapshot) && typeof snapshot.limitId === "string" ? snapshot.limitId.trim() : "";
    return (id || key) === "codex";
  });
}

function readLimitId(snapshot: JsonObject): string {
  const value = snapshot.limitId;
  return typeof value === "string" && value.trim() ? value.trim() : "codex";
}

function readObjectField(value: JsonObject | undefined, key: string): JsonObject | undefined {
  return value && isJsonObject(value[key]) ? value[key] : undefined;
}
