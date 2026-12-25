import {
  positiveSecondsToSafeMilliseconds,
  resolveExpiresAtMsFromEpochSeconds,
} from "@openclaw/normalization-core/number-coercion";
import { z } from "zod";
import { resolveUsageWindowUntil } from "./usage-failure-state.js";
import type { WhamCooldownProbeResult } from "./usage-reduction.js";

const WHAM_BURST_COOLDOWN_MS = 15_000;
export const WHAM_PROBE_FAILURE_COOLDOWN_MS = 30_000;

const whamUsageWindowSchema = z.object({
  used_percent: z.number().optional(),
  reset_at: z.number().optional(),
  reset_after_seconds: z.number().optional(),
});
type WhamUsageWindow = z.infer<typeof whamUsageWindowSchema>;
const whamRateLimitSchema = z.object({
  limit_reached: z.boolean().optional(),
  primary_window: whamUsageWindowSchema.nullish(),
  secondary_window: whamUsageWindowSchema.nullish(),
});
const whamCreditsSchema = z.object({
  has_credits: z.boolean().optional(),
  unlimited: z.boolean().optional(),
  overage_limit_reached: z.boolean().optional(),
});
export const whamUsageSchema = z.object({
  account_id: z.string().nullish(),
  user_id: z.string().nullish(),
  rate_limit: whamRateLimitSchema,
  additional_rate_limits: z
    .array(z.object({ rate_limit: whamRateLimitSchema.nullish() }))
    .nullish(),
  spend_control: z.object({ reached: z.boolean() }).nullish(),
  credits: whamCreditsSchema.nullish(),
  rate_limit_upsell: z.object({ blocked_model_slug: z.string().min(1).nullish() }).nullish(),
  rate_limit_reached_type: z
    .object({
      type: z.enum([
        "rate_limit_reached",
        "workspace_owner_credits_depleted",
        "workspace_member_credits_depleted",
        "workspace_owner_usage_limit_reached",
        "workspace_member_usage_limit_reached",
        "unknown",
      ]),
    })
    .nullish(),
});
export type WhamUsage = z.infer<typeof whamUsageSchema>;

function resolveWhamResetMs(window: WhamUsageWindow, now: number): number | null {
  if (window.reset_after_seconds !== undefined && window.reset_after_seconds > 0) {
    return positiveSecondsToSafeMilliseconds(window.reset_after_seconds) ?? null;
  }
  if (window.reset_at !== undefined && window.reset_at > 0) {
    const resetAtMs = resolveExpiresAtMsFromEpochSeconds(window.reset_at);
    return resetAtMs === undefined ? null : Math.max(0, resetAtMs - now);
  }
  return null;
}

function isWhamWindowExhausted(
  window: WhamUsageWindow | null | undefined,
): window is WhamUsageWindow {
  return window?.used_percent !== undefined && window.used_percent >= 100;
}

function whamCreditsCoverExhaustedWindows(usage: WhamUsage): boolean {
  const credits = usage.credits;
  if (!credits || credits.overage_limit_reached === true) {
    return false;
  }
  if (credits.unlimited !== true && credits.has_credits !== true) {
    return false;
  }
  const reachedType = usage.rate_limit_reached_type?.type;
  return reachedType === undefined || reachedType === "rate_limit_reached";
}

export function classifyWhamUsage(usage: WhamUsage, now: number): WhamCooldownProbeResult {
  const failedProbe = { cooldownMs: WHAM_PROBE_FAILURE_COOLDOWN_MS };
  if (usage.spend_control?.reached) {
    return failedProbe;
  }
  const limits = [
    usage.rate_limit,
    ...(usage.additional_rate_limits ?? []).flatMap((entry) =>
      entry.rate_limit ? [entry.rate_limit] : [],
    ),
  ];
  let resetMs: number | undefined;
  for (const limit of limits) {
    const windows = [limit.primary_window, limit.secondary_window].filter(isWhamWindowExhausted);
    if (limit.limit_reached === false && windows.length === 0) {
      continue;
    }
    if (windows.length === 0 && limit.primary_window && !limit.secondary_window) {
      windows.push(limit.primary_window);
    }
    if (windows.length === 0) {
      return failedProbe;
    }
    const covered = limit === usage.rate_limit && whamCreditsCoverExhaustedWindows(usage);
    for (const window of windows) {
      const remainingMs = resolveWhamResetMs(window, now);
      if (remainingMs === null || remainingMs <= 0) {
        return failedProbe;
      }
      resetMs = Math.max(resetMs ?? 0, covered ? 0 : remainingMs);
    }
  }
  const reachedType = usage.rate_limit_reached_type?.type;
  if (resetMs === undefined && reachedType && reachedType !== "unknown") {
    return failedProbe;
  }
  if (resetMs) {
    return {
      cooldownMs: WHAM_BURST_COOLDOWN_MS,
      blockedUntil: resolveUsageWindowUntil(now, resetMs),
    };
  }
  if (usage.rate_limit_upsell) {
    const exceptModel = usage.rate_limit_upsell.blocked_model_slug;
    return exceptModel
      ? { available: true, exceptModel, cooldownMs: WHAM_BURST_COOLDOWN_MS }
      : failedProbe;
  }
  return { available: true, cooldownMs: WHAM_BURST_COOLDOWN_MS };
}

export type QuotaReading = { remainingPercent: number; nextResetAt?: number };

export function readWhamQuota(usage: WhamUsage, now: number): QuotaReading | undefined {
  const included = [usage.rate_limit.primary_window, usage.rate_limit.secondary_window];
  if (!included.some(Boolean)) {
    return undefined;
  }
  const additional = (usage.additional_rate_limits ?? []).flatMap((entry) => [
    entry.rate_limit?.primary_window,
    entry.rate_limit?.secondary_window,
  ]);
  const reading: QuotaReading = { remainingPercent: 100 };
  for (const window of [...included, ...additional]) {
    if (!window) {
      continue;
    }
    if (window.used_percent === undefined || !Number.isFinite(window.used_percent)) {
      return undefined;
    }
    reading.remainingPercent = Math.min(
      reading.remainingPercent,
      Math.max(0, 100 - window.used_percent),
    );
    const resetMs = resolveWhamResetMs(window, now);
    if (resetMs !== null) {
      reading.nextResetAt = Math.min(reading.nextResetAt ?? Infinity, now + resetMs);
    }
  }
  return reading;
}
