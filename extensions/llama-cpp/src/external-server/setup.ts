import type {
  ProviderAppGuidedSetupContext,
  ProviderAuthContext,
  ProviderAuthMethodNonInteractiveContext,
  ProviderAuthResult,
} from "openclaw/plugin-sdk/plugin-entry";
import {
  applyAuthProfileConfig,
  buildApiKeyCredential,
  ensureApiKeyFromEnvOrPrompt,
  normalizeOptionalSecretInput,
  type OpenClawConfig,
  type SecretInput,
} from "openclaw/plugin-sdk/provider-auth";
import { upsertAuthProfileWithLockOrThrow } from "openclaw/plugin-sdk/provider-auth-api-key";
import {
  removeAuthProfileConfig,
  removeProviderAuthProfilesWithLock,
} from "openclaw/plugin-sdk/provider-auth-runtime";
import {
  type ModelProviderConfig,
  selectPreferredLocalModelId,
} from "openclaw/plugin-sdk/provider-model-shared";
import { applyProviderDefaultModel } from "openclaw/plugin-sdk/provider-setup";
import {
  buildLlamaCppAuthProfileRemovalPatch,
  LLAMA_CPP_DEFAULT_PROFILE_ID as PROFILE_ID,
} from "../auth-config.js";
import { LLAMA_CPP_PROVIDER_ID, LLAMA_CPP_PROVIDER_LABEL } from "../defaults.js";
import { hasLlamaServerAuthorizationHeader } from "./auth-policy.js";
import { resolveLlamaServerProviderHeaders, resolveLlamaServerRuntimeApiKey } from "./auth.js";
import { LLAMA_SERVER_DEFAULT_API_KEY_ENV_VAR, LLAMA_SERVER_DEFAULT_ORIGIN } from "./defaults.js";
import { discoverLlamaServer, type LlamaServerDiscoveryResult } from "./discovery.js";
import { resolveLlamaServerEndpoint } from "./endpoint.js";
import { buildLlamaServerProviderConfig } from "./models.js";

function selectSetupModelId(discovery: Extract<LlamaServerDiscoveryResult, { kind: "success" }>) {
  const candidates = discovery.models.filter(
    ({ config, failed }) =>
      !failed && config.inference?.chat !== false && config.inference?.chatEvidence !== "unlikely",
  );
  const ready = candidates.filter(
    (model) => model.status === "loaded" || model.status === "sleeping",
  );
  const ids = (ready.length > 0 ? ready : candidates).map((model) => model.config.id);
  return selectPreferredLocalModelId(ids) ?? ids[0];
}

function selectManualSetupModelId(
  discovery: Extract<LlamaServerDiscoveryResult, { kind: "success" }>,
) {
  const modelId = selectSetupModelId(discovery);
  if (
    !modelId &&
    discovery.models.some(({ config, failed }) => failed && config.inference?.chat !== false)
  ) {
    throw new Error(
      `llama-server reported a model load failure at ${discovery.endpoint.origin}. Check the server logs, then retry setup.`,
    );
  }
  return modelId;
}

function describeDiscoveryFailure(
  result: Exclude<LlamaServerDiscoveryResult, { kind: "success" }>,
): string {
  switch (result.kind) {
    case "unreachable":
      return `llama-server could not be reached at ${result.endpoint.origin}.`;
    case "http-error":
      return `llama-server returned HTTP ${result.status} for ${result.path} at ${result.endpoint.origin}.`;
    case "invalid-response":
      return `llama-server returned an invalid response from ${result.path} at ${result.endpoint.origin}.`;
    default:
      throw new Error("Unexpected llama-server discovery result");
  }
}

function stripAuthOverrides(
  provider: ModelProviderConfig | undefined,
  removeAuthorization: boolean,
): ModelProviderConfig | undefined {
  if (!provider) {
    return provider;
  }
  const headers = removeAuthorization
    ? stripAuthorizationHeader(provider.headers)
    : provider.headers;
  return {
    ...provider,
    auth: undefined,
    apiKey: undefined,
    ...(removeAuthorization ? { headers } : {}),
  };
}

function stripEndpointCredentials(
  provider: ModelProviderConfig | undefined,
): ModelProviderConfig | undefined {
  if (!provider) {
    return undefined;
  }
  const { localService: _localService, ...external } = provider;
  if (!provider.localService) {
    return { ...external, auth: undefined, apiKey: undefined, headers: undefined };
  }
  const {
    auth: _auth,
    apiKey: _apiKey,
    headers: _headers,
    localService: _managedService,
    models: _managedModels,
    params: managedParams,
    timeoutSeconds: _managedTimeout,
    ...externalProvider
  } = provider;
  const { modelCacheDir: _modelCacheDir, ...params } = managedParams ?? {};
  return {
    ...externalProvider,
    models: [],
    params: Object.keys(params).length > 0 ? params : undefined,
  };
}

function hasEndpointChanged(provider: ModelProviderConfig | undefined, baseUrl: string): boolean {
  if (!provider) {
    return false;
  }
  const configuredBaseUrl = provider.baseUrl ?? LLAMA_SERVER_DEFAULT_ORIGIN;
  return (
    resolveLlamaServerEndpoint(configuredBaseUrl).inferenceBaseUrl !==
    resolveLlamaServerEndpoint(baseUrl).inferenceBaseUrl
  );
}

function stripLlamaServerEndpointAuth(config: OpenClawConfig): OpenClawConfig {
  const withoutProfile = removeAuthProfileConfig(config, PROFILE_ID);
  const provider = withoutProfile.models?.providers?.[LLAMA_CPP_PROVIDER_ID];
  const endpointSafeProvider = stripEndpointCredentials(provider);
  if (!endpointSafeProvider) {
    return withoutProfile;
  }
  return {
    ...withoutProfile,
    models: {
      ...withoutProfile.models,
      providers: {
        ...withoutProfile.models?.providers,
        [LLAMA_CPP_PROVIDER_ID]: endpointSafeProvider,
      },
    },
  };
}

type AuthPersistence<T> =
  | { kind: "preserve" }
  | { kind: "upsert"; credential: T }
  | { kind: "remove" };

function stripAuthorizationHeader<T>(
  headers: Record<string, T> | undefined,
): Record<string, T> | undefined {
  const filtered = Object.fromEntries(
    Object.entries(headers ?? {}).filter(([name]) => name.toLowerCase() !== "authorization"),
  );
  return Object.keys(filtered).length > 0 ? filtered : undefined;
}

function buildExistingProviderConfig(params: {
  modelId: string;
  config: OpenClawConfig;
  discovery: Extract<LlamaServerDiscoveryResult, { kind: "success" }>;
  resetEndpoint: boolean;
  persistence: AuthPersistence<unknown>;
}): ModelProviderConfig {
  const configured = params.config.models?.providers?.[LLAMA_CPP_PROVIDER_ID];
  const endpointSafe = params.resetEndpoint ? stripEndpointCredentials(configured) : configured;
  const existing =
    params.persistence.kind === "preserve"
      ? endpointSafe
      : stripAuthOverrides(endpointSafe, params.persistence.kind === "upsert");
  return buildLlamaServerProviderConfig({
    configured: {
      ...existing,
      baseUrl: params.discovery.endpoint.inferenceBaseUrl,
      models: existing?.models ?? [],
    },
    discoveredModels: params.discovery.models.flatMap((entry) => {
      const { inference, family: _family, parameterCount: _count, ...config } = entry.config;
      if (
        inference?.chat === false ||
        (inference?.chatEvidence === "unlikely" && config.id !== params.modelId)
      ) {
        return [];
      }
      return [{ ...entry, config }];
    }),
  });
}

function buildSetupResult(params: {
  config: OpenClawConfig;
  discovery: Extract<LlamaServerDiscoveryResult, { kind: "success" }>;
  modelId: string;
  resetEndpoint: boolean;
  persistence: AuthPersistence<SecretInput>;
}): ProviderAuthResult {
  return {
    profiles:
      params.persistence.kind === "upsert"
        ? [
            {
              profileId: PROFILE_ID,
              credential: buildApiKeyCredential(
                LLAMA_CPP_PROVIDER_ID,
                params.persistence.credential,
                undefined,
                { config: params.config },
              ),
            },
          ]
        : [],
    defaultModel: `${LLAMA_CPP_PROVIDER_ID}/${params.modelId}`,
    configPatch: {
      ...(params.persistence.kind === "remove"
        ? buildLlamaCppAuthProfileRemovalPatch(params.config)
        : {}),
      models: {
        mode: params.config.models?.mode ?? "merge",
        providers: {
          [LLAMA_CPP_PROVIDER_ID]: buildExistingProviderConfig(params),
        },
      },
    },
  };
}

async function removeDefaultAuthProfile(config: OpenClawConfig, agentDir?: string): Promise<void> {
  const updated = await removeProviderAuthProfilesWithLock({
    cfg: config,
    agentDir,
    provider: LLAMA_CPP_PROVIDER_ID,
    profileIds: [PROFILE_ID],
  });
  if (!updated) {
    throw new Error(
      "Failed to remove the previous llama-server auth profile; wait a moment and retry.",
    );
  }
}

async function discoverForSetup(
  ctx: ProviderAppGuidedSetupContext,
): Promise<Extract<LlamaServerDiscoveryResult, { kind: "success" }> | null> {
  const provider = ctx.config.models?.providers?.[LLAMA_CPP_PROVIDER_ID];
  if (provider?.localService) {
    return null;
  }
  try {
    const headers = await resolveLlamaServerProviderHeaders({
      config: ctx.config,
      env: ctx.env,
      headers: provider?.headers,
    });
    const apiKey = !hasLlamaServerAuthorizationHeader(headers)
      ? await resolveLlamaServerRuntimeApiKey({ config: ctx.config })
      : undefined;
    const discovery = await discoverLlamaServer({
      baseUrl: provider?.baseUrl ?? LLAMA_SERVER_DEFAULT_ORIGIN,
      apiKey,
      headers,
      allowPrivateNetwork: provider?.request?.allowPrivateNetwork,
      signal: ctx.signal,
      useRuntimeDefaults: false,
    });
    return discovery.kind === "success" ? discovery : null;
  } catch {
    return null;
  }
}

/** Read-only discovery for the guided local-provider setup ladder. */
export async function detectLlamaServerSetup(
  ctx: ProviderAppGuidedSetupContext,
): Promise<{ modelRef: string; detail?: string } | null> {
  const discovery = await discoverForSetup(ctx);
  if (!discovery) {
    return null;
  }
  const modelId = selectSetupModelId(discovery);
  if (!modelId) {
    return null;
  }
  return {
    modelRef: `${LLAMA_CPP_PROVIDER_ID}/${modelId}`,
    detail: `${modelId} at ${discovery.endpoint.origin}`,
  };
}

/** Rechecks one guided candidate and returns the config needed for a live probe. */
export async function prepareLlamaServerSetup(
  ctx: ProviderAppGuidedSetupContext & { modelRef: string },
): Promise<ProviderAuthResult | null> {
  const discovery = await discoverForSetup(ctx);
  if (!discovery) {
    return null;
  }
  const prefix = `${LLAMA_CPP_PROVIDER_ID}/`;
  const modelId = ctx.modelRef.startsWith(prefix) ? ctx.modelRef.slice(prefix.length) : "";
  if (
    !modelId ||
    !discovery.models.some(
      (model) => model.config.id === modelId && model.config.inference?.chat !== false,
    )
  ) {
    return null;
  }
  return buildSetupResult({
    config: ctx.config,
    discovery,
    modelId,
    resetEndpoint: false,
    persistence: { kind: "preserve" },
  });
}

export async function runLlamaServerSetup(ctx: ProviderAuthContext): Promise<ProviderAuthResult> {
  const existing = ctx.config.models?.providers?.[LLAMA_CPP_PROVIDER_ID];
  const baseUrl = await ctx.prompter.text({
    message: `${LLAMA_CPP_PROVIDER_LABEL} URL`,
    // Prefill only a saved URL: a prefilled default makes typed input append to it.
    initialValue: existing?.baseUrl
      ? resolveLlamaServerEndpoint(existing.baseUrl).origin
      : undefined,
    placeholder: LLAMA_SERVER_DEFAULT_ORIGIN,
    validate: (value) => {
      if (!value.trim()) {
        return undefined;
      }
      try {
        resolveLlamaServerEndpoint(value);
        return undefined;
      } catch {
        return "Enter a valid HTTP or HTTPS URL without embedded credentials (e.g. http://localhost:9931).";
      }
    },
  });
  const endpoint = resolveLlamaServerEndpoint(baseUrl.trim() || existing?.baseUrl);
  const endpointChanged =
    Boolean(existing?.localService) || hasEndpointChanged(existing, endpoint.inferenceBaseUrl);
  const resolvedHeaders = endpointChanged
    ? undefined
    : await resolveLlamaServerProviderHeaders({
        config: ctx.config,
        env: ctx.env,
        headers: existing?.headers,
      });
  const usesApiKey = await ctx.prompter.confirm({
    message: "Does this llama-server require an API key?",
    initialValue: false,
  });
  let apiKey: string | undefined;
  let headers = resolvedHeaders;
  let persistence: AuthPersistence<SecretInput>;
  if (!usesApiKey) {
    persistence = { kind: "remove" };
  } else {
    const hasConfiguredProfile = Boolean(ctx.config.auth?.profiles?.[PROFILE_ID]);
    const profileApiKey =
      !endpointChanged &&
      !hasLlamaServerAuthorizationHeader(resolvedHeaders) &&
      hasConfiguredProfile
        ? await resolveLlamaServerRuntimeApiKey({
            config: ctx.config,
            agentDir: ctx.agentDir,
            profileId: PROFILE_ID,
          })
        : undefined;
    if (profileApiKey) {
      apiKey = profileApiKey;
      persistence = { kind: "preserve" };
    } else {
      let credentialInput: SecretInput | undefined;
      apiKey = await ensureApiKeyFromEnvOrPrompt({
        config: endpointChanged ? stripLlamaServerEndpointAuth(ctx.config) : ctx.config,
        env: endpointChanged ? {} : ctx.env,
        provider: LLAMA_CPP_PROVIDER_ID,
        envLabel: LLAMA_SERVER_DEFAULT_API_KEY_ENV_VAR,
        promptMessage: "Enter the llama-server API key",
        normalize: (value) => value.trim(),
        validate: (value) => (value.trim() ? undefined : "Required"),
        prompter: ctx.prompter,
        secretInputMode: ctx.secretInputMode,
        setCredential: async (input) => {
          credentialInput = input;
        },
      });
      if (credentialInput === undefined) {
        throw new Error("llama-server API-key setup did not produce a credential");
      }
      headers = stripAuthorizationHeader(resolvedHeaders);
      persistence = { kind: "upsert", credential: credentialInput };
    }
  }

  const discovery = await discoverLlamaServer({
    baseUrl: endpoint.inferenceBaseUrl,
    apiKey,
    headers,
    allowPrivateNetwork: existing?.request?.allowPrivateNetwork,
    signal: ctx.signal,
    useRuntimeDefaults: false,
  });
  if (discovery.kind !== "success") {
    throw new Error(describeDiscoveryFailure(discovery));
  }
  const modelId = selectManualSetupModelId(discovery);
  if (!modelId) {
    throw new Error(`No llama-server text models were found at ${discovery.endpoint.origin}.`);
  }
  if (persistence.kind === "remove") {
    await removeDefaultAuthProfile(ctx.config, ctx.agentDir);
  }
  return buildSetupResult({
    config: ctx.config,
    discovery,
    modelId,
    resetEndpoint: endpointChanged,
    persistence,
  });
}

async function validateNonInteractiveDiscovery(
  ctx: Omit<ProviderAuthMethodNonInteractiveContext, "toApiKeyCredential">,
): Promise<{
  discovery: Extract<LlamaServerDiscoveryResult, { kind: "success" }>;
  modelId: string;
  resetEndpoint: boolean;
  persistence: AuthPersistence<NonNullable<Awaited<ReturnType<typeof ctx.resolveApiKey>>>>;
}> {
  const configuredProvider = ctx.config.models?.providers?.[LLAMA_CPP_PROVIDER_ID];
  const baseUrl =
    normalizeOptionalSecretInput(ctx.opts.customBaseUrl) ??
    configuredProvider?.baseUrl ??
    LLAMA_SERVER_DEFAULT_ORIGIN;
  const endpointChanged =
    Boolean(configuredProvider?.localService) || hasEndpointChanged(configuredProvider, baseUrl);
  const providerApiKey = normalizeOptionalSecretInput(ctx.opts.llamaServerApiKey);
  const customApiKey = normalizeOptionalSecretInput(ctx.opts.customApiKey);
  const authoredApiKey = providerApiKey ?? customApiKey;
  const hasAuthoredApiKey = authoredApiKey !== undefined;
  const resolvedApiKey = await ctx.resolveApiKey({
    provider: LLAMA_CPP_PROVIDER_ID,
    flagValue: authoredApiKey,
    flagName: providerApiKey === undefined ? "--custom-api-key" : "--llama-server-api-key",
    envVar: LLAMA_SERVER_DEFAULT_API_KEY_ENV_VAR,
    envVarName: LLAMA_SERVER_DEFAULT_API_KEY_ENV_VAR,
    required: false,
  });
  const resolvedHeaders = endpointChanged
    ? undefined
    : await resolveLlamaServerProviderHeaders({
        config: ctx.config,
        env: process.env,
        headers: configuredProvider?.headers,
      });
  let apiKey: string | undefined;
  let headers = resolvedHeaders;
  let persistence: AuthPersistence<NonNullable<typeof resolvedApiKey>>;
  if (hasAuthoredApiKey && resolvedApiKey) {
    apiKey = resolvedApiKey.key;
    headers = stripAuthorizationHeader(resolvedHeaders);
    persistence = { kind: "upsert", credential: resolvedApiKey };
  } else if (endpointChanged || hasLlamaServerAuthorizationHeader(resolvedHeaders)) {
    persistence = { kind: "remove" };
  } else if (resolvedApiKey?.source === "profile") {
    apiKey = resolvedApiKey.key;
    persistence = { kind: "preserve" };
  } else if (resolvedApiKey) {
    apiKey = resolvedApiKey.key;
    persistence = { kind: "upsert", credential: resolvedApiKey };
  } else {
    persistence = { kind: "remove" };
  }
  const discovery = await discoverLlamaServer({
    baseUrl,
    apiKey,
    headers,
    allowPrivateNetwork: configuredProvider?.request?.allowPrivateNetwork,
    useRuntimeDefaults: false,
  });
  if (discovery.kind !== "success") {
    throw new Error(describeDiscoveryFailure(discovery));
  }
  const requestedModelId = normalizeOptionalSecretInput(ctx.opts.customModelId);
  const modelId = requestedModelId ?? selectManualSetupModelId(discovery);
  if (
    !modelId ||
    !discovery.models.some(
      (model) => model.config.id === modelId && model.config.inference?.chat !== false,
    )
  ) {
    const available = discovery.models.map((model) => model.config.id).join(", ");
    throw new Error(
      requestedModelId
        ? `llama-server model ${requestedModelId} was not found. Available models: ${available}`
        : `No llama-server text models were found at ${discovery.endpoint.origin}.`,
    );
  }
  return {
    discovery,
    modelId,
    resetEndpoint: endpointChanged,
    persistence,
  };
}

export async function validateLlamaServerNonInteractive(
  ctx: Omit<ProviderAuthMethodNonInteractiveContext, "toApiKeyCredential">,
): Promise<boolean> {
  await validateNonInteractiveDiscovery(ctx);
  return true;
}

/** Non-interactive setup with optional API-key persistence. */
export async function configureLlamaServerNonInteractive(
  ctx: ProviderAuthMethodNonInteractiveContext,
): Promise<OpenClawConfig | null> {
  const validated = await validateNonInteractiveDiscovery(ctx);
  const providerConfig = buildExistingProviderConfig({
    config: ctx.config,
    ...validated,
  });
  let config: OpenClawConfig = {
    ...ctx.config,
    models: {
      ...ctx.config.models,
      mode: ctx.config.models?.mode ?? "merge",
      providers: {
        ...ctx.config.models?.providers,
        [LLAMA_CPP_PROVIDER_ID]: providerConfig,
      },
    },
  };

  if (validated.persistence.kind === "upsert") {
    const credential = ctx.toApiKeyCredential({
      provider: LLAMA_CPP_PROVIDER_ID,
      resolved: validated.persistence.credential,
    });
    if (!credential) {
      return null;
    }
    await upsertAuthProfileWithLockOrThrow({
      profileId: PROFILE_ID,
      credential,
      agentDir: ctx.agentDir,
    });
    config = applyAuthProfileConfig(config, {
      profileId: PROFILE_ID,
      provider: LLAMA_CPP_PROVIDER_ID,
      mode: "api_key",
    });
  } else if (validated.persistence.kind === "remove") {
    await removeDefaultAuthProfile(ctx.config, ctx.agentDir);
    config = removeAuthProfileConfig(config, PROFILE_ID);
  }

  ctx.runtime.log(`Default ${LLAMA_CPP_PROVIDER_LABEL} model: ${validated.modelId}`);
  return applyProviderDefaultModel(config, `${LLAMA_CPP_PROVIDER_ID}/${validated.modelId}`);
}
