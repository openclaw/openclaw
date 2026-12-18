import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveProviderAuthScope } from "../plugins/provider-auth-scope.js";
import type { ProviderSyntheticAuthResult } from "../plugins/provider-external-auth.types.js";
import {
  prepareProviderSyntheticAuthWithPlugin,
  resolveProviderSyntheticAuthWithPlugin,
} from "../plugins/provider-runtime.js";
import { resolveRuntimeSyntheticAuthProviderRefs } from "../plugins/synthetic-auth.runtime.js";
import {
  resolveAgentCredentialMapFromStore,
  type AgentCredentialMap,
} from "./agent-auth-credentials.js";
import { isAmbientCredentialAllowedByProviderAuthPin } from "./auth-profiles/ambient-auth.js";
import type { ExternalCliAuthDiscovery } from "./auth-profiles/external-cli-discovery.js";
import {
  ensureAuthProfileStoreAsync,
  ensureAuthProfileStoreWithoutExternalProfilesAsync,
} from "./auth-profiles/store-runtime.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import {
  listProviderEnvAuthLookupKeys,
  resolveProviderEnvAuthLookupMaps,
} from "./model-auth-env-vars.js";
import { resolveEnvApiKey } from "./model-auth-env.js";
import { runProviderIsolated, runProviderIsolatedSync } from "./provider-failure-isolation.js";

type AgentDiscoveryAuthLookupOptions = {
  config?: OpenClawConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
};

/** Options for discovering credentials without prompting for secret material. */
export type DiscoverAuthStorageOptions = {
  ambientCredentials?: Readonly<AgentCredentialMap>;
  externalCli?: ExternalCliAuthDiscovery;
  inheritedAuthDir?: string;
  preparedStore?: AuthProfileStore;
  readOnly?: boolean;
  skipExternalAuthProfiles?: boolean;
  skipCredentials?: boolean;
  syntheticAuthProviderRefs?: Iterable<string>;
} & AgentDiscoveryAuthLookupOptions;

type SyntheticAuth =
  | {
      apiKey?: string;
      nativeAuth?: ProviderSyntheticAuthResult["nativeAuth"];
    }
  | undefined;
type AmbientAgentCredentialOptions = AgentDiscoveryAuthLookupOptions & {
  authoritativeSyntheticAuthProviderRefs?: Iterable<string>;
  resolveSyntheticAuth?: (provider: string) => SyntheticAuth;
  syntheticAuthProviderRefs?: Iterable<string>;
};

function resolveAmbientCredentialInputs(
  options: Omit<AmbientAgentCredentialOptions, "resolveSyntheticAuth">,
) {
  const credentials: AgentCredentialMap = {};
  const env = options.env ?? process.env;
  const {
    aliasMap,
    envCandidateMap: candidateMap,
    authEvidenceMap,
  } = resolveProviderEnvAuthLookupMaps({
    config: options.config,
    workspaceDir: options.workspaceDir,
    env,
  });
  // Mirror env-backed provider auth so discovery sees the providers runtime auth can use.
  for (const provider of listProviderEnvAuthLookupKeys({
    envCandidateMap: candidateMap,
    authEvidenceMap,
  })) {
    if (credentials[provider]) {
      continue;
    }
    const resolved = resolveEnvApiKey(provider, env, {
      config: options.config,
      workspaceDir: options.workspaceDir,
      aliasMap,
      candidateMap,
      authEvidenceMap,
    });
    if (resolved?.apiKey) {
      credentials[provider] = { type: "api_key", key: resolved.apiKey };
    }
  }
  const syntheticAuthProviderRefs =
    options.syntheticAuthProviderRefs ?? resolveRuntimeSyntheticAuthProviderRefs();
  const authoritativeSyntheticAuthProviderRefs = new Set(
    [...(options.authoritativeSyntheticAuthProviderRefs ?? [])]
      .map(normalizeProviderId)
      .filter(Boolean),
  );
  // CLI-runtime authentication is a separate authority. Aliased provider
  // credentials must not suppress or replace native account checks.
  for (const provider of authoritativeSyntheticAuthProviderRefs) {
    delete credentials[provider];
  }
  const providers: string[] = [];
  for (const provider of syntheticAuthProviderRefs) {
    const normalizedProvider = normalizeProviderId(provider);
    if (!authoritativeSyntheticAuthProviderRefs.has(normalizedProvider) && credentials[provider]) {
      continue;
    }
    if (
      !isAmbientCredentialAllowedByProviderAuthPin({
        config: options.config,
        authAliasLookupParams: {
          ...(options.env ? { env: options.env } : {}),
          ...(options.workspaceDir ? { workspaceDir: options.workspaceDir } : {}),
        },
        provider,
        type: "api_key",
      })
    ) {
      continue;
    }
    providers.push(provider);
  }
  return { credentials, providers };
}

function syntheticAuthParams(options: AgentDiscoveryAuthLookupOptions, provider: string) {
  return {
    config: options.config,
    workspaceDir: options.workspaceDir,
    env: options.env,
    provider,
    context: {
      config: options.config,
      provider,
      providerConfig: options.config?.models?.providers?.[provider],
    },
  };
}

/**
 * Plugin-owned credentials are instance-bound: they resolve only inside the owning plugin's
 * request scope and must never become transferable discovery facts. Catalog availability
 * resolves them per model in that scope.
 */
function isPluginOwnedProvider(options: AgentDiscoveryAuthLookupOptions, provider: string) {
  return (
    resolveProviderAuthScope({
      provider,
      config: options.config,
      env: options.env,
      workspaceDir: options.workspaceDir,
    }) === "plugin"
  );
}

function addSyntheticCredential(
  credentials: AgentCredentialMap,
  provider: string,
  resolved: SyntheticAuth,
) {
  const apiKey = resolved?.apiKey?.trim();
  if (apiKey) {
    credentials[normalizeProviderId(provider) || provider] = {
      type: "api_key",
      key: apiKey,
      ...(resolved?.nativeAuth ? { nativeAuth: resolved.nativeAuth } : {}),
    };
  }
}

/** Reads prepared workspace/config/env credentials independently of agent-local profiles. */
export function resolveAmbientAgentCredentialsForDiscovery(
  options: AmbientAgentCredentialOptions = {},
): AgentCredentialMap {
  const { credentials, providers } = resolveAmbientCredentialInputs(options);
  for (const provider of providers) {
    const resolved = runProviderIsolatedSync(
      { providerIds: [provider], stage: "synthetic auth" },
      () =>
        isPluginOwnedProvider(options, provider)
          ? undefined
          : options.resolveSyntheticAuth
            ? options.resolveSyntheticAuth(provider)
            : resolveProviderSyntheticAuthWithPlugin(syntheticAuthParams(options, provider)),
    );
    addSyntheticCredential(credentials, provider, resolved);
  }
  return credentials;
}

/** Prepares external availability before publishing a generation's synchronous auth facts. */
export async function prepareAmbientAgentCredentialsForDiscovery(
  options: Omit<AmbientAgentCredentialOptions, "resolveSyntheticAuth"> & {
    resolveSyntheticAuth?: (provider: string) => Promise<SyntheticAuth>;
    signal?: AbortSignal;
    preparationOwner?: object;
  } = {},
): Promise<AgentCredentialMap> {
  const { credentials, providers } = resolveAmbientCredentialInputs(options);
  for (const provider of providers) {
    options.signal?.throwIfAborted();
    const resolved = await runProviderIsolated(
      { providerIds: [provider], stage: "synthetic auth", signal: options.signal },
      async () =>
        isPluginOwnedProvider(options, provider)
          ? undefined
          : options.resolveSyntheticAuth
            ? await options.resolveSyntheticAuth(provider)
            : await prepareProviderSyntheticAuthWithPlugin({
                ...syntheticAuthParams(options, provider),
                signal: options.signal,
                preparationOwner: options.preparationOwner,
              }),
    );
    options.signal?.throwIfAborted();
    addSyntheticCredential(credentials, provider, resolved);
  }
  return credentials;
}

export async function resolveAgentDiscoveryAuthFacts(
  agentDir: string,
  options?: DiscoverAuthStorageOptions,
): Promise<{
  store: AuthProfileStore;
  credentials: AgentCredentialMap;
  selectedProfileIds: ReadonlyMap<string, string>;
}> {
  const storeOptions = {
    allowKeychainPrompt: false,
    ...(options?.config ? { config: options.config } : {}),
    ...(options?.externalCli ? { externalCli: options.externalCli } : {}),
    ...(options?.inheritedAuthDir ? { inheritedAuthDir: options.inheritedAuthDir } : {}),
  };
  const store = options?.preparedStore
    ? options.preparedStore
    : options?.skipExternalAuthProfiles === true
      ? await ensureAuthProfileStoreWithoutExternalProfilesAsync(agentDir, {
          allowKeychainPrompt: false,
          ...(options?.inheritedAuthDir ? { inheritedAuthDir: options.inheritedAuthDir } : {}),
          ...(options?.readOnly === true ? { readOnly: true } : {}),
        })
      : await ensureAuthProfileStoreAsync(agentDir, {
          ...storeOptions,
          ...(options?.readOnly === true ? { readOnly: true } : {}),
        });
  const selectedProfileIds = new Map<string, string>();
  const credentials = resolveAgentCredentialMapFromStore(store, {
    selectedProfileIds,
    includeSecretRefPlaceholders: options?.readOnly === true,
    config: options?.config,
  });
  const ambientCredentials =
    options?.ambientCredentials ??
    resolveAmbientAgentCredentialsForDiscovery({
      config: options?.config,
      workspaceDir: options?.workspaceDir,
      env: options?.env,
      syntheticAuthProviderRefs: options?.syntheticAuthProviderRefs,
    });
  for (const [provider, credential] of Object.entries(ambientCredentials)) {
    if (credentials[provider]) {
      continue;
    }
    // Ambient auth is a lifecycle-owned fallback. Agent-local profiles remain authoritative.
    credentials[provider] = credential;
  }
  return { store, credentials, selectedProfileIds };
}
