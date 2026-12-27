import { resolveAgentDir } from "../../agents/agent-scope-config.js";
import {
  ensureAuthProfileStoreAsync,
  externalCliDiscoveryForConfigStatus,
  getRuntimeAuthProfileStoreSnapshotRevision,
  resolveAuthProfileOrder,
  type AuthProfileStore,
} from "../../agents/auth-profiles.js";
import {
  fingerprintAuthProfileCredential,
  fingerprintAuthProfileOwnerShape,
  fingerprintResolvedProviderAuth,
} from "../../agents/execution-auth-binding.js";
import { resolveLegacyInheritedAuthAgentId } from "../../agents/legacy-inherited-auth-dir.js";
import { resolveEnvApiKey } from "../../agents/model-auth-env.js";
import { resolveUsableCustomProviderApiKey } from "../../agents/model-auth.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveUsageProviderId } from "../../infra/provider-usage.shared.js";
import type { UsageProviderId } from "../../infra/provider-usage.types.js";
import { listProviderUsagePluginDescriptors } from "../../plugins/provider-runtime.js";
import { getActivePluginRegistryVersion } from "../../plugins/runtime.js";

type ResolvedDirectApiKey = { apiKey: string; source: string };

type ProviderUsageRuntimeSnapshot = {
  agentDir: string;
  agentId: string;
  configRef: OpenClawConfig;
  credentialKey: string;
  providerIds: UsageProviderId[];
  accountProviders: ReadonlyMap<string, UsageProviderId>;
  store: AuthProfileStore;
};

type ProviderUsageRuntimeGeneration = ProviderUsageRuntimeSnapshot & {
  authStoreGeneration: number;
  pluginRegistryGeneration: number;
};

let current: ProviderUsageRuntimeGeneration | undefined;

function sortedRecordEntries<T>(value: Record<string, T> | undefined) {
  return Object.entries(value ?? {}).toSorted(([left], [right]) => left.localeCompare(right));
}

// Hooks may append private diagnostics to a status or wrap it in an exception.
export function publicUsageError(error: string): string {
  switch (error) {
    case "Timeout":
    case "No usage data":
    case "Token expired":
    case "sign-in expired":
    case "not signed in":
      return error;
    default:
      return /(?:^|\()(HTTP [45]\d\d)(?::|\)$|$)/.exec(error)?.[1] ?? "Usage unavailable";
  }
}

export function fingerprintUsageProfile(
  profileId: string,
  credential: AuthProfileStore["profiles"][string],
): string | undefined {
  return (
    fingerprintAuthProfileCredential({ profileId, credential }) ??
    fingerprintAuthProfileOwnerShape({ profileId, credential })
  );
}

function fingerprintProviderUsageCredentials(params: {
  cfg: OpenClawConfig;
  directApiKeys: ReadonlyMap<string, ResolvedDirectApiKey>;
  providerIds: readonly UsageProviderId[];
  store: AuthProfileStore;
}): string {
  const profiles = sortedRecordEntries(params.store.profiles).map(([profileId, credential]) => {
    const fingerprint = fingerprintUsageProfile(profileId, credential);
    return fingerprint ?? `${profileId}:${credential.type}:${credential.provider}`;
  });
  const direct = [...params.directApiKeys]
    .toSorted(([left], [right]) => left.localeCompare(right))
    .map(([provider, resolved]) => [
      provider,
      fingerprintResolvedProviderAuth({ ...resolved, mode: "api-key" }) ?? null,
    ]);
  const selectedProfiles = params.providerIds.map((provider) => [
    provider,
    resolveAuthProfileOrder({ cfg: params.cfg, store: params.store, provider }),
  ]);
  return JSON.stringify({
    profiles,
    direct,
    order: sortedRecordEntries(params.store.order),
    lastGood: sortedRecordEntries(params.store.lastGood),
    selectedProfiles,
  });
}

function resolveDirectApiKeys(
  config: OpenClawConfig,
  providerIds: readonly UsageProviderId[],
): Map<string, ResolvedDirectApiKey> {
  const directApiKeys = new Map<string, ResolvedDirectApiKey>();
  for (const provider of providerIds) {
    const resolved =
      resolveUsableCustomProviderApiKey({ cfg: config, provider, env: process.env }) ??
      resolveEnvApiKey(provider, process.env, { config });
    if (!resolved) {
      continue;
    }
    directApiKeys.set(provider, resolved);
  }
  return directApiKeys;
}

export function clearProviderUsageRuntimeSnapshot(): void {
  current = undefined;
}

export async function getProviderUsageRuntimeSnapshot(params: {
  config: OpenClawConfig;
  agentDir?: string;
  agentId?: string;
  store?: AuthProfileStore;
}): Promise<ProviderUsageRuntimeSnapshot> {
  const agentId = params.agentId ?? resolveLegacyInheritedAuthAgentId(params.config);
  const agentDir = params.agentDir ?? resolveAgentDir(params.config, agentId);
  const configRef = params.config;
  const pluginRegistryGeneration = getActivePluginRegistryVersion();
  const authStoreGeneration = getRuntimeAuthProfileStoreSnapshotRevision(agentDir);
  if (
    current?.configRef === configRef &&
    (params.store === undefined || current.store === params.store) &&
    current.agentDir === agentDir &&
    current.agentId === agentId &&
    current.pluginRegistryGeneration === pluginRegistryGeneration &&
    current.authStoreGeneration === authStoreGeneration
  ) {
    return current;
  }

  const store =
    params.store ??
    (await ensureAuthProfileStoreAsync(agentDir, {
      externalCli: externalCliDiscoveryForConfigStatus({ cfg: configRef }),
    }));
  const descriptors = listProviderUsagePluginDescriptors({ config: configRef, env: process.env });
  const providerIds = descriptors.map((descriptor) => descriptor.provider);
  const accountProviders = new Map<string, UsageProviderId>();
  for (const [profileId, credential] of Object.entries(store.profiles)) {
    if (credential.setup?.replacement) {
      continue;
    }
    const provider = resolveUsageProviderId(credential.provider, {
      credentialType: credential.type,
    });
    const descriptor = descriptors.find((item) => item.provider === provider);
    if (descriptor?.profileTypes?.includes(credential.type)) {
      accountProviders.set(profileId, descriptor.provider);
    }
  }
  const directApiKeys = resolveDirectApiKeys(configRef, providerIds);
  current = {
    agentDir,
    agentId,
    configRef,
    credentialKey: fingerprintProviderUsageCredentials({
      cfg: configRef,
      directApiKeys,
      providerIds,
      store,
    }),
    providerIds,
    accountProviders,
    store,
    authStoreGeneration: getRuntimeAuthProfileStoreSnapshotRevision(agentDir),
    pluginRegistryGeneration,
  };
  return current;
}
