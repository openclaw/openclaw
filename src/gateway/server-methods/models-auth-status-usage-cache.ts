import type { AuthProfileStore } from "../../agents/auth-profiles.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { loadProviderUsageSummary } from "../../infra/provider-usage.load.js";
import { PROVIDER_USAGE_TIMEOUT_MS } from "../../infra/provider-usage.shared.js";
import type {
  ProviderUsageSnapshot,
  UsageProviderId,
  UsageSummary,
} from "../../infra/provider-usage.types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { trackAsyncWork } from "../../shared/async-work-scope.js";
import { formatForLog } from "../ws-log.js";
import {
  clearProviderUsageRuntimeSnapshot,
  getProviderUsageRuntimeSnapshot,
  publicUsageError,
} from "./provider-usage-runtime.js";

const log = createSubsystemLogger("provider-usage-cache");
const DEFAULT_USAGE_CACHE_TTL_MS = 60_000;

export type ProviderUsageStatus = Pick<
  ProviderUsageSnapshot,
  | "windows"
  | "summary"
  | "plan"
  | "billing"
  | "accountEmail"
  | "authProfileId"
  | "usageSource"
  | "updatedAt"
>;

type ProviderUsageCacheIdentity = {
  agentDir: string;
  configRef: OpenClawConfig;
  credentialKey: string;
  providerKey: string;
};

type ProviderUsageCacheEntry = ProviderUsageCacheIdentity & {
  refreshedAt: number;
  summary: UsageSummary;
  usageByProvider: Map<string, ProviderUsageStatus>;
};

type ProviderUsageRefresh = ProviderUsageCacheIdentity & {
  promise: Promise<UsageSummary>;
};

const usageCacheByAgentId = new Map<string, Map<string, ProviderUsageCacheEntry>>();
const usageRefreshByAgentId = new Map<string, Map<string, ProviderUsageRefresh>>();

function agentEntries<T>(byAgentId: Map<string, Map<string, T>>, agentId: string) {
  let entries = byAgentId.get(agentId);
  if (!entries) {
    entries = new Map();
    byAgentId.set(agentId, entries);
  }
  return entries;
}

export function clearModelAuthStatusUsageCache(): void {
  usageCacheByAgentId.clear();
  usageRefreshByAgentId.clear();
  clearProviderUsageRuntimeSnapshot();
}

function scopeProviderUsageCredentialKey(
  credentialKey: string,
  providerIds: readonly UsageProviderId[],
): string {
  // SAFETY: fingerprintProviderUsageCredentials always serializes this shape.
  const parsed = JSON.parse(credentialKey) as {
    direct: Array<[string, string | null]>;
    [key: string]: unknown;
  };
  const providers = new Set(providerIds);
  return JSON.stringify({
    ...parsed,
    direct: parsed.direct.filter(
      ([provider, fingerprint]) => providers.has(provider) && fingerprint !== null,
    ),
  });
}

function mapProviderUsage(usage: UsageSummary, previous?: Map<string, ProviderUsageStatus>) {
  const usageByProvider = new Map<string, ProviderUsageStatus>();
  for (const snap of usage.providers) {
    const retained = snap.error ? previous?.get(snap.provider) : undefined;
    if (retained) {
      usageByProvider.set(snap.provider, retained);
      continue;
    }
    const usageSource = snap.authProfileId ? "profile" : snap.usageSource;
    usageByProvider.set(snap.provider, {
      ...(snap.updatedAt ? { updatedAt: snap.updatedAt } : {}),
      windows: snap.windows,
      ...(snap.summary ? { summary: snap.summary } : {}),
      ...(snap.plan ? { plan: snap.plan } : {}),
      ...(snap.billing?.length ? { billing: snap.billing } : {}),
      ...(snap.accountEmail ? { accountEmail: snap.accountEmail } : {}),
      ...(snap.authProfileId ? { authProfileId: snap.authProfileId } : {}),
      ...(usageSource ? { usageSource } : {}),
    });
  }
  return usageByProvider;
}

function retainLastGoodOnTimeout(
  summary: UsageSummary,
  lastGood: UsageSummary | undefined,
): UsageSummary {
  if (!lastGood) {
    return summary;
  }
  const lastGoodByProvider = new Map(
    lastGood.providers
      .filter((provider) => provider.error === undefined)
      .map((provider) => [provider.provider, provider]),
  );
  const retainedLastGood = summary.providers.some(
    (provider) => provider.error === "Timeout" && lastGoodByProvider.has(provider.provider),
  );
  return {
    ...summary,
    updatedAt: retainedLastGood ? lastGood.updatedAt : summary.updatedAt,
    providers: summary.providers.map((provider) =>
      provider.error === "Timeout"
        ? (lastGoodByProvider.get(provider.provider) ?? provider)
        : provider,
    ),
  };
}

function scheduleProviderUsageRefresh(
  params: ProviderUsageCacheIdentity & {
    agentId: string;
    authStore?: AuthProfileStore;
    providerIds: UsageProviderId[];
    requiredAuthProfileId?: string;
    retainLastGood?: boolean;
    previous?: ProviderUsageCacheEntry;
  },
): Promise<UsageSummary> {
  const isCurrent = () =>
    usageRefreshByAgentId.get(params.agentId)?.get(params.providerKey) === refresh;
  const active = usageRefreshByAgentId.get(params.agentId)?.get(params.providerKey);
  if (
    active?.agentDir === params.agentDir &&
    active.configRef === params.configRef &&
    active.credentialKey === params.credentialKey &&
    active.providerKey === params.providerKey
  ) {
    return active.promise;
  }
  const promise = trackAsyncWork(() =>
    loadProviderUsageSummary({
      providers: params.providerIds,
      agentDir: params.agentDir,
      authStore: params.authStore,
      config: params.configRef,
      ...(params.requiredAuthProfileId
        ? { requiredAuthProfileId: params.requiredAuthProfileId }
        : {}),
      timeoutMs: PROVIDER_USAGE_TIMEOUT_MS,
    })
      .then((freshUsage) => {
        const previous = params.retainLastGood === false ? undefined : params.previous;
        const usage = retainLastGoodOnTimeout(freshUsage, previous?.summary);
        if (isCurrent()) {
          agentEntries(usageCacheByAgentId, params.agentId).set(params.providerKey, {
            agentDir: params.agentDir,
            configRef: params.configRef,
            credentialKey: params.credentialKey,
            providerKey: params.providerKey,
            refreshedAt: Date.now(),
            summary: usage,
            usageByProvider: mapProviderUsage(usage, previous?.usageByProvider),
          });
        }
        return usage;
      })
      .catch((err: unknown) => {
        log.debug(
          `usage refresh failed: providers=${params.providerIds.join(",")} error=${formatForLog(err)}`,
        );
        throw err;
      })
      .finally(() => {
        if (isCurrent()) {
          usageRefreshByAgentId.get(params.agentId)?.delete(params.providerKey);
        }
      }),
  );
  const refresh: ProviderUsageRefresh = {
    agentDir: params.agentDir,
    configRef: params.configRef,
    credentialKey: params.credentialKey,
    providerKey: params.providerKey,
    promise,
  };
  agentEntries(usageRefreshByAgentId, params.agentId).set(params.providerKey, refresh);
  return promise;
}

type ProviderUsageCacheParams = {
  agentId: string;
  agentDir: string;
  authStore?: AuthProfileStore;
  configRef: OpenClawConfig;
  credentialKey: string;
  coldRead?: "refresh-marker";
  forceRefresh?: boolean;
  providerIds: UsageProviderId[];
  requiredAuthProfileId?: string;
  retainLastGood?: boolean;
  now: number;
};

function resolveProviderUsageCacheRead(params: ProviderUsageCacheParams) {
  const providerIds = params.providerIds.toSorted();
  const providerKey = [params.requiredAuthProfileId ?? "", ...providerIds].join("\0");
  const credentialKey = scopeProviderUsageCredentialKey(params.credentialKey, providerIds);
  const cached = usageCacheByAgentId.get(params.agentId)?.get(providerKey);
  const matching =
    cached?.agentDir === params.agentDir &&
    cached.configRef === params.configRef &&
    cached.credentialKey === credentialKey
      ? cached
      : undefined;
  const needsRefresh =
    params.forceRefresh === true ||
    !matching ||
    params.now - matching.refreshedAt >=
      (params.configRef.models?.usage?.cacheTtlMs ?? DEFAULT_USAGE_CACHE_TTL_MS);
  return {
    matching,
    needsRefresh,
    refreshParams: {
      agentId: params.agentId,
      agentDir: params.agentDir,
      authStore: params.authStore,
      configRef: params.configRef,
      credentialKey,
      providerIds,
      requiredAuthProfileId: params.requiredAuthProfileId,
      retainLastGood: params.retainLastGood,
      providerKey,
      previous: matching,
    },
  };
}

export async function readProviderUsage(
  params: ProviderUsageCacheParams & { awaitRefresh?: boolean },
): Promise<{ usageByProvider: Map<string, ProviderUsageStatus>; refreshAt?: number }> {
  if (params.providerIds.length === 0) {
    usageCacheByAgentId.delete(params.agentId);
    return { usageByProvider: new Map() };
  }
  const { matching, needsRefresh, refreshParams } = resolveProviderUsageCacheRead(params);
  let published = needsRefresh && params.retainLastGood === false ? undefined : matching;
  if (needsRefresh) {
    const refresh = scheduleProviderUsageRefresh(refreshParams);
    if (params.awaitRefresh) {
      const usage = await refresh;
      const failed = usage.providers.find((provider) => provider.error);
      if (failed) {
        throw new Error(`Provider usage refresh failed for ${failed.provider}. Try again later.`);
      }
      published = resolveProviderUsageCacheRead(params).matching;
    } else {
      void refresh.catch(() => {});
    }
  }
  return {
    usageByProvider: published?.usageByProvider ?? new Map(),
    refreshAt: published
      ? published.refreshedAt +
        (params.configRef.models?.usage?.cacheTtlMs ?? DEFAULT_USAGE_CACHE_TTL_MS)
      : params.now,
  };
}

export async function loadUsageStatusStaleWhileRevalidate(options: {
  config: OpenClawConfig;
  agentId?: string;
  coldRead?: "refresh-marker";
}): Promise<UsageSummary> {
  const snapshot = await getProviderUsageRuntimeSnapshot({
    config: options.config,
    agentId: options.agentId,
  });
  const params: ProviderUsageCacheParams = {
    agentId: snapshot.agentId,
    agentDir: snapshot.agentDir,
    authStore: snapshot.store,
    configRef: snapshot.configRef,
    credentialKey: snapshot.credentialKey,
    providerIds: snapshot.providerIds,
    coldRead: options.coldRead,
    now: Date.now(),
  };
  if (params.providerIds.length === 0) {
    usageCacheByAgentId.delete(params.agentId);
    return { updatedAt: params.now, providers: [] };
  }
  const { matching, needsRefresh, refreshParams } = resolveProviderUsageCacheRead(params);
  let summary = matching?.summary;
  if (!matching || needsRefresh) {
    const refresh = scheduleProviderUsageRefresh(refreshParams);
    if (!matching && params.coldRead !== "refresh-marker") {
      summary = await refresh;
    } else {
      void refresh.catch(() => {});
    }
  }
  if (!summary) {
    return { updatedAt: params.now, providers: [], refreshing: true };
  }
  const providers = summary.providers.map(({ authProfileId, ...usage }) => {
    if (options.agentId) {
      delete usage.accountEmail;
      if (usage.error) {
        usage.error = publicUsageError(usage.error);
      }
    }
    if (authProfileId) {
      usage.usageSource = "profile";
      if (options.agentId) {
        usage.accountUsage = snapshot.accountProviders.get(authProfileId) === usage.provider;
      }
    }
    return usage;
  });
  return { ...summary, providers };
}
