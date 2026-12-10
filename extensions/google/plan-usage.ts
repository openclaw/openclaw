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
const USAGE_URL =
  "https://generativelanguage.googleapis.com/v1alpha/models/gemini-4-hydrogen:getUsagePerUserQuota";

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
      return snapshot;
    }
    const data = await readProviderJsonResponse<unknown>(response, "google-plan-usage");
    if (!isRecord(data) || !Array.isArray(data.quotaItems)) {
      log.debug("Allowance check returned no quota items");
      return snapshot;
    }
    for (const item of data.quotaItems) {
      if (!isRecord(item) || item.type !== "TOKENS") {
        continue;
      }
      const remaining = item.remainingPercentage === undefined ? 0 : item.remainingPercentage;
      if (typeof remaining !== "number" || !Number.isFinite(remaining)) {
        continue;
      }
      snapshot.windows.push({
        label: "Monthly allowance",
        usedPercent: clampPercent(100 - remaining),
        resetAt: parseDateStringTimestampMs(item.resetTime),
      });
    }
  } catch {
    log.debug("Allowance check unavailable");
  }
  return snapshot;
}
