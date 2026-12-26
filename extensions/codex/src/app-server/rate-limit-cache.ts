import { defineCodexBuildState } from "../build-state.js";
import type { CodexAppServerClient } from "./client.js";
import { isJsonObject, type JsonObject, type JsonValue } from "./protocol.js";

const DEFAULT_CODEX_RATE_LIMIT_CACHE_MAX_AGE_MS = 10 * 60_000;
const SPARSE_ACCOUNT_METADATA_KEYS = ["credits", "individualLimit", "planType"] as const;
const SPARSE_BUCKET_METADATA_KEYS = ["spendControlReached"] as const;

type CodexRateLimitCacheState = {
  value: JsonValue;
  updatedAtMs: number;
  accountReadUpdatedAtMs?: number;
  revision: number;
};

type CodexStatusResetCreditsState = {
  value: JsonValue | undefined;
  snapshot?: JsonValue;
  detailed: boolean;
  updatedAtMs: number;
};

const rateLimitsByClient = defineCodexBuildState(
  "openclaw.codexAppServerRateLimits",
  () => new WeakMap<CodexAppServerClient, CodexRateLimitCacheState>(),
)();

const statusResetCreditsByClient = defineCodexBuildState(
  "openclaw.codexAppServerStatusResetCredits",
  () => new WeakMap<CodexAppServerClient, CodexStatusResetCreditsState>(),
)();

export function rememberCodexRateLimitsRead(
  client: CodexAppServerClient,
  value: JsonValue | undefined,
): void {
  if (value !== undefined) {
    const currentState = rateLimitsByClient.get(client);
    const now = Date.now();
    rateLimitsByClient.set(client, {
      value,
      updatedAtMs: now,
      accountReadUpdatedAtMs: now,
      revision: (currentState?.revision ?? 0) + Number(hasCodexRateLimit(value)),
    });
  }
}

export function rememberCodexStatusResetCredits(
  client: CodexAppServerClient,
  value: JsonValue | undefined,
  options: { detailed: boolean; saveSnapshot?: boolean },
): void {
  statusResetCreditsByClient.set(client, {
    value: extractResetCreditsInventory(value),
    ...(options.saveSnapshot && value !== undefined ? { snapshot: value } : {}),
    detailed: options.detailed,
    updatedAtMs: Date.now(),
  });
}

export function readRecentCodexStatusResetCredits(
  client: CodexAppServerClient,
  maxAgeMs = DEFAULT_CODEX_RATE_LIMIT_CACHE_MAX_AGE_MS,
  options?: { requireDetails?: boolean },
): { value: JsonValue | undefined; snapshot?: JsonValue } | undefined {
  const state = statusResetCreditsByClient.get(client);
  if (!state || maxAgeMs <= 0 || Date.now() - state.updatedAtMs >= maxAgeMs) {
    return undefined;
  }
  if (options?.requireDetails && !state.detailed && hasPositiveResetCreditCount(state.value)) {
    return undefined;
  }
  return {
    value: state.value,
    ...(state.snapshot !== undefined ? { snapshot: state.snapshot } : {}),
  };
}

export function extractResetCreditsInventory(value: JsonValue | undefined): JsonValue | undefined {
  return isJsonObject(value) && Object.hasOwn(value, "rateLimitResetCredits")
    ? value.rateLimitResetCredits
    : undefined;
}

export function overlayCodexResetCredits(
  base: JsonValue,
  inventory: JsonValue | undefined,
): JsonValue {
  if (!isJsonObject(base)) {
    return base;
  }
  if (inventory === undefined) {
    if (!Object.hasOwn(base, "rateLimitResetCredits")) {
      return base;
    }
    const { rateLimitResetCredits: _rateLimitResetCredits, ...rest } = base;
    return rest;
  }
  return { ...base, rateLimitResetCredits: inventory };
}

export function hasPositiveCodexResetCredits(value: JsonValue | undefined): boolean {
  return hasPositiveResetCreditCount(extractResetCreditsInventory(value));
}

function hasPositiveResetCreditCount(value: JsonValue | undefined): boolean {
  return (
    isJsonObject(value) &&
    typeof value.availableCount === "number" &&
    Number.isInteger(value.availableCount) &&
    value.availableCount > 0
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
    accountReadUpdatedAtMs: currentState?.accountReadUpdatedAtMs,
    revision: (currentState?.revision ?? 0) + Number(limitId === "codex"),
  });
}

export function readCodexRateLimitsRevision(client: CodexAppServerClient): number {
  return rateLimitsByClient.get(client)?.revision ?? 0;
}

export function readRecentCodexRateLimits(
  client: CodexAppServerClient,
  maxAgeMs = DEFAULT_CODEX_RATE_LIMIT_CACHE_MAX_AGE_MS,
  options?: { requireAccountRead?: boolean },
): JsonValue | undefined {
  const state = rateLimitsByClient.get(client);
  if (!state) {
    return undefined;
  }
  const now = Date.now();
  if (maxAgeMs <= 0 || now - state.updatedAtMs >= maxAgeMs) {
    return undefined;
  }
  if (
    state.accountReadUpdatedAtMs === undefined ||
    now - state.accountReadUpdatedAtMs >= maxAgeMs
  ) {
    if (options?.requireAccountRead) {
      return undefined;
    }
    if (isJsonObject(state.value) && Object.hasOwn(state.value, "rateLimitResetCredits")) {
      const { rateLimitResetCredits: _rateLimitResetCredits, ...fresh } = state.value;
      return fresh;
    }
  }
  return state.value;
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
  for (const key of SPARSE_BUCKET_METADATA_KEYS) {
    const previous = currentForLimit?.[key];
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
