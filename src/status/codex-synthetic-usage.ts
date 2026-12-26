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
    Boolean(snapshot.resetCredits && snapshot.resetCredits.availableCount > 0) ||
    Boolean(snapshot.summary?.trim())
  ) {
    return 2;
  }
  return snapshot.error ? 0 : 1;
}

function hasMatchingUsageAccountIdentity(
  left: ProviderUsageSnapshot,
  right: ProviderUsageSnapshot,
): boolean {
  const leftProfileId = left.authProfileId?.trim();
  const rightProfileId = right.authProfileId?.trim();
  const leftEmail = normalizeOptionalLowercaseString(left.accountEmail);
  const rightEmail = normalizeOptionalLowercaseString(right.accountEmail);
  if (leftProfileId && rightProfileId && leftProfileId !== rightProfileId) {
    return false;
  }
  if (leftEmail && rightEmail && leftEmail !== rightEmail) {
    return false;
  }
  return Boolean(
    (leftProfileId && leftProfileId === rightProfileId) || (leftEmail && leftEmail === rightEmail),
  );
}

function billingEntryKey(entry: ProviderUsageBilling): string {
  const period = "period" in entry ? (entry.period ?? "") : "";
  return [entry.type, entry.label ?? "", entry.unit, period].join("\0");
}

function mergeUsageSnapshots(
  candidate: ProviderUsageSnapshot,
  existing: ProviderUsageSnapshot,
): ProviderUsageSnapshot {
  const candidateRank = usageSnapshotRank(candidate);
  const existingRank = usageSnapshotRank(existing);
  const sameAccount = hasMatchingUsageAccountIdentity(candidate, existing);
  const candidateCanBorrowWindows =
    candidate.windows.length === 0 &&
    existing.windows.length > 0 &&
    sameAccount &&
    (candidate.resetCredits?.availableCount ?? 0) > 0;
  const preferCandidate =
    candidateCanBorrowWindows ||
    (candidateRank >= existingRank && !(candidateRank === 0 && existingRank === 0));
  const preferred = preferCandidate ? candidate : existing;
  const secondary = preferCandidate ? existing : candidate;
  const entries = new Map<string, ProviderUsageBilling>();
  for (const entry of secondary.billing ?? []) {
    entries.set(billingEntryKey(entry), entry);
  }
  for (const entry of preferred.billing ?? []) {
    entries.set(billingEntryKey(entry), entry);
  }
  const billing = entries.size > 0 ? [...entries.values()] : undefined;
  const { resetCredits: _resetCredits, ...secondaryWithoutResetCredits } = secondary;
  const { resetCredits: preferredResetCredits, ...preferredWithoutResetCredits } = preferred;
  const borrowsWindows = preferred.windows.length === 0 && secondary.windows.length > 0;
  const resetCredits =
    borrowsWindows && !sameAccount ? secondary.resetCredits : preferredResetCredits;
  return {
    ...secondaryWithoutResetCredits,
    ...preferredWithoutResetCredits,
    ...(resetCredits === undefined ? {} : { resetCredits }),
    windows: borrowsWindows ? secondary.windows : preferred.windows,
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

export function mergeUsageSummaries(
  base: UsageSummary,
  extra: UsageSummary | undefined,
): UsageSummary {
  if (!extra || extra.providers.length === 0) {
    return base;
  }
  const providersById = new Map(base.providers.map((provider) => [provider.provider, provider]));
  for (const provider of extra.providers) {
    const existing = providersById.get(provider.provider);
    if (!existing) {
      providersById.set(provider.provider, provider);
      continue;
    }
    providersById.set(provider.provider, mergeUsageSnapshots(provider, existing));
  }
  return {
    updatedAt: base.updatedAt,
    providers: [...providersById.values()],
  };
}
