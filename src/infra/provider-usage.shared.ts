import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { resolveTimerTimeoutMs } from "@openclaw/normalization-core/number-coercion";
import bundledProviderNames from "../shared/provider-names.generated.js";
import type { ProviderUsageResetCredits, UsageProviderId } from "./provider-usage.types.js";

export const PROVIDER_USAGE_TIMEOUT_MS = 5000;

export const PROVIDER_LABELS = {
  anthropic: bundledProviderNames.anthropic,
  clawrouter: bundledProviderNames.clawrouter,
  deepseek: bundledProviderNames.deepseek,
  "github-copilot": bundledProviderNames["github-copilot"],
  "google-gemini-cli": bundledProviderNames["google-gemini-cli"],
  minimax: bundledProviderNames.minimax,
  openai: bundledProviderNames.openai,
  openrouter: bundledProviderNames.openrouter,
  venice: bundledProviderNames.venice,
  xai: bundledProviderNames.xai,
  xiaomi: bundledProviderNames.xiaomi,
  "xiaomi-token-plan": bundledProviderNames["xiaomi-token-plan"],
  zai: bundledProviderNames.zai,
} as const satisfies Readonly<Record<string, string>>;

export function providerUsageLabel(provider: string): string | undefined {
  const labels: Readonly<Record<string, string | undefined>> = PROVIDER_LABELS;
  return labels[provider];
}

export function isOAuthOnlyUsageProvider(provider: UsageProviderId): boolean {
  return provider === "openai";
}

export function resolveUsageProviderId(
  provider?: string | null,
  options?: { credentialType?: string | null },
): UsageProviderId | undefined {
  if (!provider) {
    return undefined;
  }
  const normalized = normalizeProviderId(provider);
  if (normalized === "openai") {
    return options?.credentialType === "oauth" || options?.credentialType === "token"
      ? normalized
      : undefined;
  }
  if (normalized === "claude-cli") {
    return "anthropic";
  }
  if (
    normalized === "minimax-portal" ||
    normalized === "minimax-cn" ||
    normalized === "minimax-portal-cn"
  ) {
    return "minimax";
  }
  return normalized || undefined;
}

export const ignoredErrors = new Set([
  "No credentials",
  "No token",
  "No API key",
  "Not logged in",
  "No auth",
]);

export const clampPercent = (value: number) =>
  Math.max(0, Math.min(100, Number.isFinite(value) ? value : 0));

export function findEarliestResetCreditExpiry(
  resetCredits: ProviderUsageResetCredits,
  nowMs: number,
): number | undefined {
  let earliest: number | undefined;
  for (const { expiresAt } of resetCredits.credits ?? []) {
    if (
      expiresAt !== undefined &&
      expiresAt > nowMs &&
      (earliest === undefined || expiresAt < earliest)
    ) {
      earliest = expiresAt;
    }
  }
  return earliest;
}

export const raceUsageTimeout = async <T>(
  work: (signal: AbortSignal) => Promise<T>,
  ms: number,
  getFallback: () => T,
): Promise<T> => {
  let timeout: NodeJS.Timeout | undefined;
  const controller = new AbortController();
  const timeoutMs = resolveTimerTimeoutMs(ms, 1);
  try {
    return await Promise.race([
      new Promise<T>((resolve) => {
        timeout = setTimeout(() => {
          resolve(getFallback());
          controller.abort(new DOMException("Usage collection timed out", "TimeoutError"));
        }, timeoutMs);
      }),
      work(controller.signal),
    ]);
  } finally {
    clearTimeout(timeout);
  }
};
