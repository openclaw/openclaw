import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { resolveUsageProviderId } from "../../../src/infra/provider-usage.shared.js";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import type {
  ModelAuthStatusProfile,
  ModelAuthStatusProvider,
  ModelAuthStatusResult,
} from "../api/types.ts";
import { hasOperatorReadAccess } from "../app/operator-access.ts";
import { authReads, modelAuthChanges, type ModelAuthRequest } from "./model-auth-request-state.ts";
import { subscribeToSharedRequest } from "./shared-request-subscription.ts";

export function isOAuthRefreshPending(profile: ModelAuthStatusProfile): boolean {
  return (
    profile.type === "oauth" &&
    profile.reasonCode === "expired" &&
    (profile.refreshExpiresAt === undefined || profile.refreshExpiresAt > Date.now())
  );
}

export function needsAccountReconnect(profile: ModelAuthStatusProfile): boolean {
  return (
    !profile.externallyManaged &&
    profile.source !== "external" &&
    (profile.reconnectRequired || (profile.status === "expired" && !isOAuthRefreshPending(profile)))
  );
}

export function hasDirectAccountRecovery(profile: ModelAuthStatusProfile): boolean {
  return (
    profile.type === "oauth" || (profile.type === "api_key" && profile.logoutSupported === true)
  );
}

export function hasRoutineOAuthExpiry(
  status: "expired" | "expiring",
  profiles: readonly ModelAuthStatusProfile[],
): boolean {
  const expiring = profiles.filter((profile) => profile.status === status);
  return (
    expiring.length > 0 &&
    !profiles.some(
      (profile) => profile.status === "missing" && profile.reasonCode !== "setup_inactive",
    ) &&
    expiring.every(isOAuthRefreshPending)
  );
}

const EMPTY_AUTH_STATUS: ModelAuthStatusResult = { ts: 0, providers: [] };
const authRefreshDeadlines = new WeakMap<ModelAuthStatusResult, number | undefined>();
export function canonicalModelAuthProviderId(provider: string): string {
  const normalized = normalizeProviderId(provider);
  return resolveUsageProviderId(normalized) ?? normalized;
}

export function isMonitoredAuthProvider(p: ModelAuthStatusProvider): boolean {
  return (
    p.status === "missing" ||
    p.profiles.some((prof) => prof.type === "oauth" || prof.type === "token")
  );
}

export function providerUsageForAccount(
  provider: Pick<ModelAuthStatusProvider, "usage">,
  authProfileId: string | undefined,
): ModelAuthStatusProvider["usage"] {
  if (!authProfileId || provider.usage?.authProfileId !== authProfileId) {
    return undefined;
  }
  return provider.usage;
}

const AUTH_STATUS_PRIORITY = ["expired", "missing", "expiring", "ok", "static"] as const;

export function listEffectiveModelAuthProviders(
  providers: readonly ModelAuthStatusProvider[],
  providerKey: (provider: string) => string = canonicalModelAuthProviderId,
): ModelAuthStatusProvider[] {
  const groups = new Map<string, ModelAuthStatusProvider[]>();
  for (const provider of providers) {
    const id = providerKey(provider.provider);
    const group = groups.get(id) ?? [];
    group.push(provider);
    groups.set(id, group);
  }
  return [...groups].map(([id, group]) => {
    const selected = group.reduce((worst, candidate) =>
      AUTH_STATUS_PRIORITY.indexOf(candidate.status) < AUTH_STATUS_PRIORITY.indexOf(worst.status)
        ? candidate
        : worst,
    );
    const apiKey = group.find((provider) => provider.apiKey)?.apiKey;
    const merged = Object.assign({}, selected, {
      provider: id,
      profiles: group.flatMap((provider) => provider.profiles),
      ...(apiKey ? { apiKey } : {}),
    });
    if (selected.provider !== id) {
      delete merged.nativeAuth;
    }
    return merged;
  });
}

export function nextModelAuthStatusRefreshAt(result: ModelAuthStatusResult): number | undefined {
  return authRefreshDeadlines.get(result);
}

export function peekModelAuthStatus(client: GatewayBrowserClient, agentId: string) {
  const entry = authReads.get(client)?.entries.get(JSON.stringify([agentId, false]));
  return hasOperatorReadAccess(client.auth) && (entry?.refreshAt ?? Infinity) > Date.now()
    ? entry?.result
    : undefined;
}

export async function loadModelAuthStatus(
  client: GatewayBrowserClient,
  opts: { agentId: string; refresh?: boolean; refreshUsage?: boolean; signal?: AbortSignal },
): Promise<ModelAuthStatusResult> {
  opts.signal?.throwIfAborted();
  if (!hasOperatorReadAccess(client.auth)) {
    return EMPTY_AUTH_STATUS;
  }
  const params = {
    ...(opts.refresh ? { refresh: true } : {}),
    ...(opts.refreshUsage ? { refreshUsage: true } : {}),
    agentId: opts.agentId,
  };
  const request = async (signal?: AbortSignal) => {
    const requestedAt = Date.now();
    const result = signal
      ? await client.request<ModelAuthStatusResult>("models.authStatus", params, { signal })
      : await client.request<ModelAuthStatusResult>("models.authStatus", params);
    const snapshot = result ?? EMPTY_AUTH_STATUS;
    if (Array.isArray(snapshot.providers)) {
      let next =
        snapshot.personalExpiryAt === undefined
          ? undefined
          : requestedAt + (snapshot.personalExpiryAt - snapshot.ts);
      for (const provider of snapshot.providers) {
        for (const credential of [provider, ...provider.profiles]) {
          if (!credential.expiry) {
            continue;
          }
          for (const margin of [24 * 60 * 60_000, 5 * 60_000, 0]) {
            const at = credential.expiry.at - margin;
            if (at > snapshot.ts) {
              const localAt = requestedAt + (at - snapshot.ts);
              if (next === undefined || localAt < next) {
                next = localAt;
              }
            }
          }
        }
      }
      authRefreshDeadlines.set(snapshot, next);
    }
    return snapshot;
  };
  let state = authReads.get(client);
  if (!state) {
    state = { entries: new Map(), refreshes: 0 };
    authReads.set(client, state);
  }
  if (opts.refresh) {
    state.entries.clear();
    modelAuthChanges.publish();
    state.refreshes += 1;
    try {
      return await request(opts.signal);
    } finally {
      state.refreshes -= 1;
    }
  }
  if (state.refreshes > 0) {
    return await request(opts.signal);
  }
  const requests = state.entries;
  const key = JSON.stringify([opts.agentId, Boolean(opts.refreshUsage)]);
  let pending = requests.get(key);
  if (pending?.refreshAt !== undefined && pending.refreshAt <= Date.now()) {
    requests.delete(key);
    pending = undefined;
  }
  if (!pending) {
    const requestedAt = Date.now();
    const shared: ModelAuthRequest = { promise: request(), subscribers: new Set<object>() };
    requests.set(key, shared);
    const finish = () => {
      if (requests.get(key) === shared) {
        requests.delete(key);
      }
    };
    void shared.promise.then((result) => {
      if (result === EMPTY_AUTH_STATUS || result.unavailable || !Array.isArray(result.providers)) {
        finish();
      } else if (requests.get(key) === shared) {
        shared.refreshAt = nextModelAuthStatusRefreshAt(result);
        if (result.usageRefreshAt !== undefined) {
          shared.refreshAt = Math.min(
            shared.refreshAt ?? Infinity,
            requestedAt + (result.usageRefreshAt - result.ts),
          );
        }
        shared.result = result;
        modelAuthChanges.publish();
      }
    }, finish);
    pending = shared;
  }
  return await subscribeToSharedRequest(pending, {}, opts.signal);
}
