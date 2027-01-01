import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { resolveConfigSecretRef } from "../config/resolution-facts.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { parseSecretRef } from "../config/types.secrets.js";
import { resolveNonEnvSecretRefApiKeyMarker } from "../secrets/provider-credential-values.js";
import { appendConfigPathSegment } from "../shared/dot-path.js";
import { listProfilesForProvider } from "./auth-profiles/profile-list.js";
import type { AuthProfileCredential, AuthProfileStore } from "./auth-profiles/types.js";
import { resolveEnvApiKey, type EnvApiKeyLookupOptions } from "./model-auth-env.js";
import {
  isNonSecretApiKeyMarker,
  resolveEnvSecretRefHeaderValueMarker,
} from "./model-auth-markers.js";
import { resolveAwsSdkEnvVarName } from "./model-auth-runtime-shared.js";

type ModelsConfig = NonNullable<OpenClawConfig["models"]>;
export type ProviderConfig = NonNullable<ModelsConfig["providers"]>[string];

export type SecretDefaults = NonNullable<NonNullable<OpenClawConfig["secrets"]>["defaults"]>;

type ProfileApiKeyResolution = {
  apiKey: string;
  source: "plaintext" | "env-ref" | "non-env-ref";
  discoveryApiKey?: string;
};

export type ProviderApiKeyResolver = (provider: string) => {
  apiKey: string | undefined;
  discoveryApiKey?: string;
  mode?: "api_key" | "oauth" | "token";
  profileId?: string;
};

export type { ProviderAuthResolver } from "./provider-auth-resolver.types.js";

const ENV_VAR_NAME_RE = /^[A-Z_][A-Z0-9_]*$/;

export function normalizeApiKeyConfig(value: string): string {
  const trimmed = value.trim();
  const match = /^\$\{([A-Z0-9_]+)\}$/.exec(trimmed);
  return match?.[1] ?? trimmed;
}

export function toDiscoveryApiKey(value: string | undefined): string | undefined {
  const trimmed = normalizeOptionalString(value);
  if (!trimmed || isNonSecretApiKeyMarker(trimmed)) {
    return undefined;
  }
  return trimmed;
}

export function resolveEnvApiKeyVarName(
  provider: string,
  env: NodeJS.ProcessEnv = process.env,
  options: EnvApiKeyLookupOptions = {},
): string | undefined {
  const resolved = resolveEnvApiKey(provider, env, options);
  if (!resolved) {
    return undefined;
  }
  const match = /^(?:env: |shell env: )([A-Z0-9_]+)$/.exec(resolved.source);
  return match ? match[1] : undefined;
}

function resolveEnvAuthEvidenceApiKeyMarker(
  provider: string,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const resolved = resolveEnvApiKey(provider, env);
  const apiKey = resolved?.apiKey?.trim();
  if (!apiKey || !isNonSecretApiKeyMarker(apiKey, { includeEnvVarName: false })) {
    return undefined;
  }
  return apiKey;
}

export function normalizeHeaderValues(params: {
  headers: ProviderConfig["headers"] | undefined;
  secretDefaults: SecretDefaults | undefined;
  source?: { config: OpenClawConfig; providerKey: string };
}): { headers: ProviderConfig["headers"] | undefined; mutated: boolean } {
  const { headers } = params;
  if (!headers) {
    return { headers, mutated: false };
  }
  const source = params.source;
  const sourceHeaders = source
    ? source.config.models?.providers?.[source.providerKey]?.headers
    : undefined;
  let mutated = false;
  const nextHeaders: Record<string, NonNullable<ProviderConfig["headers"]>[string]> = {};
  for (const [headerName, headerValue] of Object.entries(headers)) {
    const sourceValue = sourceHeaders?.[headerName];
    const input =
      source && sourceValue !== undefined
        ? {
            config: source.config,
            path: appendConfigPathSegment(
              `${appendConfigPathSegment("models.providers", source.providerKey)}.headers`,
              headerName,
            ),
            value: sourceValue,
            defaults: source.config.secrets?.defaults,
          }
        : undefined;
    const resolvedRef = input
      ? resolveConfigSecretRef(input)
      : parseSecretRef(headerValue, params.secretDefaults);
    if (!resolvedRef || !resolvedRef.id.trim()) {
      nextHeaders[headerName] = headerValue;
      continue;
    }
    mutated = true;
    nextHeaders[headerName] =
      resolvedRef.source === "env"
        ? resolveEnvSecretRefHeaderValueMarker(resolvedRef.id)
        : resolveNonEnvSecretRefApiKeyMarker(resolvedRef.source);
  }
  if (!mutated) {
    return { headers, mutated: false };
  }
  return { headers: nextHeaders, mutated: true };
}

export function resolveApiKeyFromCredential(
  cred: AuthProfileStore["profiles"][string] | undefined,
  env: NodeJS.ProcessEnv = process.env,
): ProfileApiKeyResolution | undefined {
  if (!cred || (cred.type !== "api_key" && cred.type !== "token")) {
    return undefined;
  }
  const ref = parseSecretRef(cred.type === "api_key" ? cred.keyRef : cred.tokenRef);
  const value = cred.type === "api_key" ? cred.key : cred.token;
  if (ref && ref.id.trim()) {
    if (ref.source === "env") {
      const envVar = ref.id.trim();
      return {
        apiKey: envVar,
        source: "env-ref",
        discoveryApiKey: toDiscoveryApiKey(env[envVar]),
      };
    }
    return {
      apiKey: resolveNonEnvSecretRefApiKeyMarker(ref.source),
      source: "non-env-ref",
      discoveryApiKey: toDiscoveryApiKey(value),
    };
  }
  return value?.trim()
    ? { apiKey: value, source: "plaintext", discoveryApiKey: toDiscoveryApiKey(value) }
    : undefined;
}

export function resolveApiKeyFromProfiles(params: {
  provider: string;
  store: AuthProfileStore;
  env?: NodeJS.ProcessEnv;
  profileIds?: readonly string[];
}):
  | (ProfileApiKeyResolution & { profileId: string; mode: AuthProfileCredential["type"] })
  | undefined {
  const ids = params.profileIds ?? listProfilesForProvider(params.store, params.provider);
  for (const id of ids) {
    const credential = params.store.profiles[id];
    if (!credential || (params.profileIds && credential.type === "api_key" && credential.setup)) {
      continue;
    }
    const resolved = resolveApiKeyFromCredential(credential, params.env);
    if (resolved) {
      return { ...resolved, profileId: id, mode: credential.type };
    }
  }
  return undefined;
}

export function normalizeConfiguredProviderApiKey(params: {
  providerKey: string;
  provider: ProviderConfig;
  sourceInput?: Parameters<typeof resolveConfigSecretRef>[0];
  secretDefaults: SecretDefaults | undefined;
  secretRefManagedProviders?: Set<string>;
}): ProviderConfig {
  const configuredApiKey = params.sourceInput?.value ?? params.provider.apiKey;
  const configuredApiKeyRef = params.sourceInput
    ? resolveConfigSecretRef(params.sourceInput)
    : parseSecretRef(configuredApiKey, params.secretDefaults);

  let apiKey: string;
  if (configuredApiKeyRef && configuredApiKeyRef.id.trim()) {
    apiKey =
      configuredApiKeyRef.source === "env"
        ? configuredApiKeyRef.id.trim()
        : resolveNonEnvSecretRefApiKeyMarker(configuredApiKeyRef.source);
    params.secretRefManagedProviders?.add(params.providerKey);
  } else {
    if (typeof configuredApiKey !== "string") {
      return params.provider;
    }
    apiKey = configuredApiKey.trim();
    if (isNonSecretApiKeyMarker(apiKey)) {
      params.secretRefManagedProviders?.add(params.providerKey);
    }
  }
  return apiKey === params.provider.apiKey ? params.provider : { ...params.provider, apiKey };
}

export function normalizeResolvedEnvApiKey(params: {
  providerKey: string;
  provider: ProviderConfig;
  env: NodeJS.ProcessEnv;
  secretRefManagedProviders?: Set<string>;
}): ProviderConfig {
  const currentApiKey = params.provider.apiKey;
  if (
    typeof currentApiKey !== "string" ||
    !currentApiKey.trim() ||
    ENV_VAR_NAME_RE.test(currentApiKey.trim())
  ) {
    return params.provider;
  }

  const envVarName = resolveEnvApiKeyVarName(params.providerKey, params.env);
  if (!envVarName || params.env[envVarName] !== currentApiKey) {
    return params.provider;
  }
  params.secretRefManagedProviders?.add(params.providerKey);
  return {
    ...params.provider,
    apiKey: envVarName,
  };
}

export function resolveMissingProviderApiKey(params: {
  providerKey: string;
  provider: ProviderConfig;
  env: NodeJS.ProcessEnv;
  profileApiKey: ProfileApiKeyResolution | undefined;
  secretRefManagedProviders?: Set<string>;
  providerApiKeyResolver?: (env: NodeJS.ProcessEnv) => string | undefined;
}): ProviderConfig {
  const hasModels = Boolean(params.provider.models?.length);
  if (!hasModels || params.provider.apiKey) {
    return params.provider;
  }

  const authMode = params.provider.auth;
  if (params.providerApiKeyResolver && (!authMode || authMode === "aws-sdk")) {
    const resolvedApiKey = params.providerApiKeyResolver(params.env);
    if (resolvedApiKey) {
      return {
        ...params.provider,
        apiKey: resolvedApiKey,
      };
    }
  }
  if (authMode === "aws-sdk") {
    const awsEnvVar = resolveAwsSdkEnvVarName(params.env);
    if (!awsEnvVar) {
      return params.provider;
    }
    return {
      ...params.provider,
      apiKey: awsEnvVar,
    };
  }

  const fromEnv = resolveEnvApiKeyVarName(params.providerKey, params.env);
  const fromAuthEvidence = fromEnv
    ? undefined
    : resolveEnvAuthEvidenceApiKeyMarker(params.providerKey, params.env);
  const apiKey = fromEnv ?? fromAuthEvidence ?? params.profileApiKey?.apiKey;
  if (!apiKey?.trim()) {
    return params.provider;
  }
  if (fromAuthEvidence || (params.profileApiKey && params.profileApiKey.source !== "plaintext")) {
    params.secretRefManagedProviders?.add(params.providerKey);
  }
  return {
    ...params.provider,
    apiKey,
  };
}
