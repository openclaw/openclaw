import { parseDateStringTimestampMs } from "openclaw/plugin-sdk/number-runtime";
import { readProviderJsonResponse } from "openclaw/plugin-sdk/provider-http";
import type { ProviderPlugin } from "openclaw/plugin-sdk/provider-model-shared";
import {
  clampPercent,
  fetchJson,
  type ProviderUsageSnapshot,
} from "openclaw/plugin-sdk/provider-usage";
import { createSubsystemLogger } from "openclaw/plugin-sdk/runtime-env";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { parseGoogleOauthApiKey } from "./oauth-token-shared.js";

const log = createSubsystemLogger("google/plan-usage");
const USAGE_URL = "https://generativelanguage.googleapis.com/v1alpha:getUsagePerUserQuota";

export async function fetchGooglePlanUsage(
  ctx: Parameters<NonNullable<ProviderPlugin["fetchUsageSnapshot"]>>[0],
): Promise<ProviderUsageSnapshot> {
  const snapshot: ProviderUsageSnapshot = {
    provider: "google",
    displayName: "Google",
    windows: [],
  };
  try {
    const token = parseGoogleOauthApiKey(ctx.token)?.token ?? ctx.token;
    const response = await fetchJson(
      USAGE_URL,
      { headers: { Authorization: `Bearer ${token}` }, signal: ctx.signal },
      ctx.timeoutMs,
      ctx.fetchFn,
    );
    if (!response.ok) {
      await response.body?.cancel();
      log.debug(`Allowance check returned HTTP ${response.status}`);
      return ctx.requiredAuthProfileId
        ? { ...snapshot, error: `HTTP ${response.status}` }
        : snapshot;
    }
    const data = await readProviderJsonResponse<unknown>(response, "google-plan-usage");
    if (
      !isRecord(data) ||
      (data.remainingPercentage === undefined &&
        typeof data.resetTime !== "string" &&
        !Array.isArray(data.modelUsages))
    ) {
      log.debug("Allowance check returned no usage data");
      return snapshot;
    }
    const remaining = data.remainingPercentage === undefined ? 0 : data.remainingPercentage;
    if (typeof remaining !== "number" || !Number.isFinite(remaining)) {
      log.debug("Allowance check returned an invalid percentage");
      return snapshot;
    }
    snapshot.windows.push({
      label: "Monthly allowance",
      usedPercent: clampPercent(100 - remaining),
      resetAt: parseDateStringTimestampMs(data.resetTime),
    });
    if (remaining < 100 && Array.isArray(data.modelUsages)) {
      const shares: string[] = [];
      for (const item of data.modelUsages) {
        if (!isRecord(item) || typeof item.modelId !== "string" || !item.modelId) {
          continue;
        }
        const used = item.usedPercentage === undefined ? 0 : item.usedPercentage;
        if (typeof used === "number" && Number.isFinite(used)) {
          shares.push(`${item.modelId} ${clampPercent(used)}%`);
        }
      }
      if (shares.length > 0) {
        snapshot.summary = `Share of usage so far: ${shares.join(", ")}.`;
      }
    }
  } catch {
    log.debug("Allowance check unavailable");
    if (ctx.requiredAuthProfileId) {
      snapshot.error = "Allowance check unavailable";
    }
  }
  return snapshot;
}
