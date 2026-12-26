import {
  asNonNegativeInteger,
  MAX_DATE_TIMESTAMP_MS,
  parseDateStringTimestampMs,
  parseStrictFiniteNumber,
  resolveExpiresAtMsFromEpochSeconds,
} from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { omitNullRequestHeaders } from "../../packages/llm-core/src/utils/request-headers.js";
import { resolveProviderRequestHeaders } from "../agents/provider-request-config.js";
import { fetchUsageJson } from "./provider-usage.fetch.shared.js";
import { clampPercent, PROVIDER_LABELS } from "./provider-usage.shared.js";
import type {
  ProviderUsageResetCredits,
  ProviderUsageSnapshot,
  UsageWindow,
} from "./provider-usage.types.js";

const WEEKLY_RESET_GAP_SECONDS = 3 * 24 * 60 * 60;

function parseResetCreditTimestamp(value: unknown): number | undefined {
  return typeof value === "number"
    ? resolveExpiresAtMsFromEpochSeconds(value, { maxMs: MAX_DATE_TIMESTAMP_MS })
    : parseDateStringTimestampMs(value);
}

function summarizeResetCredits(
  availableCount: number,
  credits: unknown,
  nowMs: number,
): ProviderUsageResetCredits {
  let availableRows = 0;
  let earliestExpiresAt: number | undefined;
  for (const row of Array.isArray(credits) ? credits : []) {
    const credit = asOptionalRecord(row);
    if (
      !credit ||
      !normalizeOptionalString(credit.id) ||
      (credit.status !== undefined && credit.status !== "available") ||
      (credit.reset_type !== undefined && credit.reset_type !== "codex_rate_limits")
    ) {
      continue;
    }
    const expiresAt = parseResetCreditTimestamp(credit.expires_at);
    if (credit.expires_at != null && (expiresAt === undefined || expiresAt <= nowMs)) {
      continue;
    }
    availableRows++;
    if (
      expiresAt !== undefined &&
      (earliestExpiresAt === undefined || expiresAt < earliestExpiresAt)
    ) {
      earliestExpiresAt = expiresAt;
    }
  }
  return earliestExpiresAt === undefined
    ? { availableCount }
    : { availableCount, earliestExpiresAt, expiryComplete: availableRows >= availableCount };
}

export async function fetchCodexUsage(
  token: string,
  accountId: string | undefined,
  timeoutMs: number,
  fetchFn: typeof fetch,
  onPartialSnapshot?: (snapshot: ProviderUsageSnapshot) => void,
  options: { includeResetCreditDetails?: boolean } = {},
): Promise<ProviderUsageSnapshot> {
  const deadline = Date.now() + timeoutMs;
  const version = process.env.OPENCLAW_VERSION?.trim();
  const defaultHeaders: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
    originator: "openclaw",
    ...(version ? { version } : {}),
    "User-Agent": `openclaw/${version || "dev"}`,
  };
  if (accountId) {
    defaultHeaders["ChatGPT-Account-Id"] = accountId;
  }
  const headers =
    resolveProviderRequestHeaders({
      provider: "openai",
      baseUrl: "https://chatgpt.com/backend-api/wham/usage",
      capability: "other",
      transport: "http",
      defaultHeaders,
    }) ?? defaultHeaders;

  const usageRequest = {
    provider: "openai",
    url: "https://chatgpt.com/backend-api/wham/usage",
    init: { method: "GET", headers: omitNullRequestHeaders(headers) },
    timeoutMs,
    fetchFn,
    tokenExpiredStatuses: [401, 403],
  };
  const parsed = await fetchUsageJson(usageRequest);
  if (!parsed.ok) {
    return parsed.snapshot;
  }
  const data = parsed.data as {
    rate_limit?: {
      limit_reached?: boolean;
      primary_window?: {
        limit_window_seconds?: number;
        used_percent?: number;
        reset_at?: number;
        reset_after_seconds?: number;
      };
      secondary_window?: {
        limit_window_seconds?: number;
        used_percent?: number;
        reset_at?: number;
        reset_after_seconds?: number;
      };
    };
    plan_type?: string;
    credits?: { balance?: number | string | null };
    rate_limit_reset_credits?: unknown;
  };
  const windows: UsageWindow[] = [];

  for (const kind of ["primary_window", "secondary_window"] as const) {
    const window = data.rate_limit?.[kind];
    if (!window) {
      continue;
    }
    const primary = kind === "primary_window";
    const windowHours = Math.round(
      (window.limit_window_seconds || (primary ? 10800 : 86400)) / 3600,
    );
    const primaryResetAt = data.rate_limit?.primary_window?.reset_at;
    const label =
      primary || windowHours < 24
        ? `${windowHours}h`
        : windowHours >= 168 ||
            (typeof window.reset_at === "number" &&
              typeof primaryResetAt === "number" &&
              window.reset_at - primaryResetAt >= WEEKLY_RESET_GAP_SECONDS)
          ? "Week"
          : "Day";
    windows.push({
      label,
      usedPercent: clampPercent(window.used_percent || 0),
      resetAt: window.reset_at ? window.reset_at * 1000 : undefined,
    });
  }

  const plan = data.plan_type;
  let billing: ProviderUsageSnapshot["billing"];
  if (data.credits?.balance !== undefined && data.credits.balance !== null) {
    const balance =
      typeof data.credits.balance === "number"
        ? data.credits.balance
        : parseStrictFiniteNumber(data.credits.balance);
    if (balance !== undefined && balance >= 0) {
      billing = [{ type: "balance", amount: balance, unit: "credits" }];
    }
  }

  const snapshot: ProviderUsageSnapshot = {
    provider: "openai",
    displayName: PROVIDER_LABELS.openai,
    windows,
    plan,
    ...(billing ? { billing } : {}),
  };
  const availableCount = asNonNegativeInteger(
    asOptionalRecord(data.rate_limit_reset_credits)?.available_count,
  );
  if (!availableCount) {
    return snapshot;
  }

  const summary = { ...snapshot, resetCredits: { availableCount } };
  if (options.includeResetCreditDetails === false) {
    return summary;
  }
  const remainingMs = Math.min(deadline - Date.now(), 5_000);
  if (remainingMs <= 0) {
    return summary;
  }
  onPartialSnapshot?.(summary);
  const detailUrl = new URL("rate-limit-reset-credits", usageRequest.url).toString();
  const details = await Promise.resolve()
    .then(() => {
      const detailHeaders =
        resolveProviderRequestHeaders({
          provider: "openai",
          baseUrl: detailUrl,
          capability: "other",
          transport: "http",
          defaultHeaders,
        }) ?? defaultHeaders;
      return fetchUsageJson({
        provider: "openai",
        url: detailUrl,
        init: { method: "GET", headers: omitNullRequestHeaders(detailHeaders) },
        timeoutMs: remainingMs,
        fetchFn,
      });
    })
    .catch(() => undefined);
  const detail = details?.ok ? asOptionalRecord(details.data) : undefined;
  const count = asNonNegativeInteger(detail?.available_count) ?? availableCount;
  if (count === 0) {
    return snapshot;
  }
  return {
    ...snapshot,
    resetCredits: summarizeResetCredits(count, detail?.credits, Date.now()),
  };
}
