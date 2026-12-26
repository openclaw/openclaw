import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import { CODEX_APP_SERVER_AUTH_MARKER } from "../agents/model-auth-markers.js";
import type { ProviderAuth } from "../infra/provider-usage.auth.js";
import type {
  ProviderUsageBilling,
  ProviderUsageSnapshot,
  UsageSummary,
} from "../infra/provider-usage.types.js";

const CODEX_SYNTHETIC_USAGE_PROVIDER = "openai";
const CODEX_SYNTHETIC_USAGE_HOOK_PROVIDER = "codex";
const RESET_CREDITS_OBSERVED_AT_MS = Symbol.for("openclaw.providerUsage.resetCreditsObservedAtMs");

function readResetCreditsObservedAtMs(snapshot: ProviderUsageSnapshot): number | undefined {
  const value = (snapshot as Record<symbol, unknown>)[RESET_CREDITS_OBSERVED_AT_MS];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function resolveUsageCredentialType(
  authLabel?: string,
): "oauth" | "token" | "api_key" | undefined {
  const auth = normalizeOptionalLowercaseString(authLabel);
  if (!auth) {
    return undefined;
  }
  if (auth.startsWith("oauth")) {
    return "oauth";
  }
  if (auth.startsWith("token")) {
    return "token";
  }
  if (auth.startsWith("api-key") || auth.startsWith("api key")) {
    return "api_key";
  }
  return undefined;
}

export function buildCodexSyntheticUsageAuth(
  params: {
    authProfileId?: string;
  } = {},
): ProviderAuth {
  return {
    provider: CODEX_SYNTHETIC_USAGE_PROVIDER,
    token: CODEX_APP_SERVER_AUTH_MARKER,
    ...(params.authProfileId ? { authProfileId: params.authProfileId } : {}),
    hookProvider: CODEX_SYNTHETIC_USAGE_HOOK_PROVIDER,
  };
}

export function shouldUseCodexSyntheticUsageForRuntime(params: {
  provider?: string;
  effectiveHarness?: string;
  sessionHarnessId?: string;
}): boolean {
  const harness = normalizeOptionalLowercaseString(params.effectiveHarness);
  const sessionHarness = normalizeOptionalLowercaseString(params.sessionHarnessId);
  const provider = normalizeOptionalLowercaseString(params.provider);
  return (
    (harness === CODEX_SYNTHETIC_USAGE_HOOK_PROVIDER ||
      sessionHarness === CODEX_SYNTHETIC_USAGE_HOOK_PROVIDER) &&
    (provider === CODEX_SYNTHETIC_USAGE_PROVIDER || provider === "codex")
  );
}

function usageSnapshotRank(snapshot: ProviderUsageSnapshot): number {
  if (snapshot.windows.length > 0) {
    return 3;
  }
  if (
    Boolean(snapshot.billing?.length) ||
    (snapshot.resetCredits?.availableCount ?? 0) > 0 ||
    Boolean(snapshot.summary?.trim())
  ) {
    return 2;
  }
  return snapshot.error ? 0 : 1;
}

function billingEntryKey(entry: ProviderUsageBilling): string {
  const period = "period" in entry ? (entry.period ?? "") : "";
  return [entry.type, entry.label ?? "", entry.unit, period].join("\0");
}

function hasVerifiedSameProfile(
  left: ProviderUsageSnapshot,
  right: ProviderUsageSnapshot,
): boolean {
  const leftProfile = left.authProfileId?.trim();
  const rightProfile = right.authProfileId?.trim();
  const leftEmail = normalizeOptionalLowercaseString(left.accountEmail);
  const rightEmail = normalizeOptionalLowercaseString(right.accountEmail);
  return Boolean(
    leftProfile &&
    rightProfile &&
    leftProfile === rightProfile &&
    !(leftEmail && rightEmail && leftEmail !== rightEmail),
  );
}

function canCombineAccountScopedFields(
  left: ProviderUsageSnapshot,
  right: ProviderUsageSnapshot,
): boolean {
  const leftProfile = left.authProfileId?.trim();
  const rightProfile = right.authProfileId?.trim();
  const leftEmail = normalizeOptionalLowercaseString(left.accountEmail);
  const rightEmail = normalizeOptionalLowercaseString(right.accountEmail);
  if (!leftProfile && !rightProfile && !leftEmail && !rightEmail) {
    return true;
  }
  return hasVerifiedSameProfile(left, right);
}

function mergeUsageSnapshots(
  candidate: ProviderUsageSnapshot,
  existing: ProviderUsageSnapshot,
  candidateObservedAtMs: number,
  existingObservedAtMs: number,
): ProviderUsageSnapshot {
  const candidateRank = usageSnapshotRank(candidate);
  const existingRank = usageSnapshotRank(existing);
  const preferCandidate =
    candidateRank >= existingRank && !(candidateRank === 0 && existingRank === 0);
  const preferred = preferCandidate ? candidate : existing;
  const secondary = preferCandidate ? existing : candidate;
  if (!canCombineAccountScopedFields(preferred, secondary)) {
    return {
      ...preferred,
      ...(!preferred.error ? { error: undefined } : {}),
    };
  }
  const entries = new Map<string, ProviderUsageBilling>();
  for (const entry of secondary.billing ?? []) {
    entries.set(billingEntryKey(entry), entry);
  }
  for (const entry of preferred.billing ?? []) {
    entries.set(billingEntryKey(entry), entry);
  }
  const billing = entries.size > 0 ? [...entries.values()] : undefined;
  const { resetCredits: _resetCredits, ...secondaryWithoutResetCredits } = secondary;
  const preferCandidateResetCredits = candidateObservedAtMs >= existingObservedAtMs;
  const resetCredits = hasVerifiedSameProfile(preferred, secondary)
    ? preferCandidateResetCredits
      ? (candidate.resetCredits ?? existing.resetCredits)
      : (existing.resetCredits ?? candidate.resetCredits)
    : preferred.resetCredits;
  return {
    ...secondaryWithoutResetCredits,
    ...preferred,
    ...(resetCredits ? { resetCredits } : {}),
    ...(billing ? { billing } : {}),
    ...(preferred.summary?.trim()
      ? { summary: preferred.summary }
      : secondary.summary?.trim()
        ? { summary: secondary.summary }
        : {}),
    ...(preferred.plan?.trim()
      ? { plan: preferred.plan }
      : secondary.plan?.trim()
        ? { plan: secondary.plan }
        : {}),
    ...(!preferred.error ? { error: undefined } : {}),
  };
}

function isOrganizationUsageSnapshot(snapshot: ProviderUsageSnapshot): boolean {
  return (
    !snapshot.authProfileId?.trim() &&
    !snapshot.accountEmail?.trim() &&
    snapshot.windows.length === 0 &&
    Boolean(snapshot.costHistory)
  );
}

export function mergeUsageSummaries(
  base: UsageSummary,
  extra: UsageSummary | undefined,
): UsageSummary {
  if (!extra || extra.providers.length === 0) {
    return base;
  }
  const providers = [...base.providers];
  for (const provider of extra.providers) {
    const existingIndex = providers.findIndex((entry) => entry.provider === provider.provider);
    if (existingIndex === -1) {
      providers.push(provider);
      continue;
    }
    const existing = providers[existingIndex]!;
    if (isOrganizationUsageSnapshot(existing) && !isOrganizationUsageSnapshot(provider)) {
      if (usageSnapshotRank(provider) >= 2) {
        providers.push(provider);
      }
      continue;
    }
    providers[existingIndex] = mergeUsageSnapshots(
      provider,
      existing,
      readResetCreditsObservedAtMs(provider) ?? extra.updatedAt,
      readResetCreditsObservedAtMs(existing) ?? base.updatedAt,
    );
  }
  return {
    updatedAt: base.updatedAt,
    providers,
  };
}
