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
  ProviderAuthFailure,
  type SecretInput,
} from "openclaw/plugin-sdk/provider-auth";
import { upsertAuthProfileWithLockOrThrow } from "openclaw/plugin-sdk/provider-auth-api-key";
import {
  isProviderAuthError,
  removeAuthProfileConfig,
  removeProviderAuthProfilesWithLock,
} from "openclaw/plugin-sdk/provider-auth-runtime";
import {
  type ModelProviderConfig,
  selectPreferredLocalModelId,
} from "openclaw/plugin-sdk/provider-model-shared";
import { applyProviderConnectionConfig } from "openclaw/plugin-sdk/provider-onboard";
import { applyProviderDefaultModel } from "openclaw/plugin-sdk/provider-setup";
import { WizardCancelledError } from "openclaw/plugin-sdk/setup";
import { sanitizeTerminalText } from "openclaw/plugin-sdk/terminal-safe-text";
import { buildLlamaCppAuthProfileRemovalPatch } from "../auth-config.js";
import { hasLlamaServerAuthorizationHeader } from "./auth-policy.js";
import { resolveLlamaServerProviderHeaders, resolveLlamaServerRuntimeApiKey } from "./auth.js";
import { LLAMA_APP_SERVER, LLAMA_CPP_SERVER, type LlamaServerIdentity } from "./defaults.js";
import { discoverLlamaServer, type LlamaServerDiscoveryResult } from "./discovery.js";
import { normalizeLlamaServerProviderConfig, resolveLlamaServerEndpoint } from "./endpoint.js";

function setupChatModels(discovery: Extract<LlamaServerDiscoveryResult, { kind: "success" }>) {
  return discovery.models.filter((model) => model.config.inference?.chat !== false);
}

function selectSetupModelId(discovery: Extract<LlamaServerDiscoveryResult, { kind: "success" }>) {
  const candidates = setupChatModels(discovery).filter(
    (model) => !model.failed && model.config.inference?.chatEvidence !== "unlikely",
  );
  const ready = candidates.filter(
    (model) => model.status === "loaded" || model.status === "sleeping",
  );
  const ids = (ready.length > 0 ? ready : candidates).map((model) => model.config.id);
  return selectPreferredLocalModelId(ids) ?? ids[0];
}

function selectManualSetupModelId(
  discovery: Extract<LlamaServerDiscoveryResult, { kind: "success" }>,
  server: LlamaServerIdentity,
) {
  const modelId = selectSetupModelId(discovery);
  if (!modelId && setupChatModels(discovery).some((model) => model.failed)) {
    const label = server.id === LLAMA_CPP_SERVER.id ? "llama-server" : server.label;
    throw new Error(
      `${label} reported a model load failure at ${discovery.endpoint.origin}. Check the server logs, then retry setup.`,
    );
  }
  return modelId;
}

function describeDiscoveryFailure(
  result: Exclude<LlamaServerDiscoveryResult, { kind: "success" }>,
  server: LlamaServerIdentity,
): string {
  const label = server.id === LLAMA_CPP_SERVER.id ? "llama-server" : server.label;
  const app = server.id === LLAMA_APP_SERVER.id;
  const checkAddress = app ? " Check the Llama server address and try again." : "";
  switch (result.kind) {
    case "unreachable": {
      const hint = app
        ? " Make sure Llama is open and the server address is correct."
        : " Start llama-server or check the URL, then retry setup.";
      return `${label} could not be reached at ${result.endpoint.origin}.${hint}`;
    }
    case "http-error": {
      let hint = checkAddress;
      if (app && (result.status === 401 || result.status === 403)) {
        hint = " Check your API key and access to this server, then retry setup.";
      } else if (app && result.status === 503) {
        hint = " Wait for Llama to be ready, then try again.";
      }
      return `${label} returned HTTP ${result.status} for ${result.path} at ${result.endpoint.origin}.${hint}`;
    }
    case "invalid-response":
      return `${label} returned an invalid response from ${result.path} at ${result.endpoint.origin}.${checkAddress}`;
    default:
      throw new Error("Unexpected llama-server discovery result");
  }
}

function interactiveDiscoveryError(
  result: Exclude<LlamaServerDiscoveryResult, { kind: "success" }>,
  server: LlamaServerIdentity,
): Error {
  const providerDetail = describeDiscoveryFailure(result, server);
  if (server.id === LLAMA_APP_SERVER.id) {
    if (result.kind === "http-error" && (result.status === 401 || result.status === 403)) {
      return new ProviderAuthFailure("grant_rejected", { providerDetail });
    }
    if (result.kind === "unreachable") {
      return new ProviderAuthFailure("network", { providerDetail });
    }
  }
  return new Error(providerDetail);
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

function hasEndpointChanged(
  provider: ModelProviderConfig | undefined,
  baseUrl: string,
  server: LlamaServerIdentity,
): boolean {
  if (!provider) {
    return false;
  }
  const configuredBaseUrl = provider.baseUrl ?? server.defaultOrigin;
  return (
    resolveLlamaServerEndpoint(configuredBaseUrl, server).inferenceBaseUrl !==
    resolveLlamaServerEndpoint(baseUrl, server).inferenceBaseUrl
  );
}

function stripLlamaServerEndpointAuth(
  config: OpenClawConfig,
  server: LlamaServerIdentity,
): OpenClawConfig {
  const withoutProfile = removeAuthProfileConfig(config, `${server.id}:default`);
  const provider = withoutProfile.models?.providers?.[server.id];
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
        [server.id]: endpointSafeProvider,
      },
    },
  };
}

type AuthPersistence<T> =
  | { kind: "preserve"; keyless?: boolean }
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

function buildExistingProviderConfig(
  params: {
    config: OpenClawConfig;
    discovery: Extract<LlamaServerDiscoveryResult, { kind: "success" }>;
    modelId: string;
    resetEndpoint: boolean;
    persistence: AuthPersistence<unknown>;
  },
  server: LlamaServerIdentity,
): ModelProviderConfig {
  const configured = params.config.models?.providers?.[server.id];
  const endpointSafe = params.resetEndpoint ? stripEndpointCredentials(configured) : configured;
  const existing =
    params.persistence.kind === "preserve"
      ? endpointSafe
      : stripAuthOverrides(endpointSafe, params.persistence.kind === "upsert");
  const keyless =
    params.persistence.kind === "remove"
      ? !hasLlamaServerAuthorizationHeader(existing?.headers)
      : params.persistence.kind === "preserve" &&
        params.persistence.keyless &&
        !existing?.auth &&
        !existing?.apiKey;
  const baseUrl = params.discovery.endpoint.inferenceBaseUrl;
  const connection = applyProviderConnectionConfig(
    {
      models: {
        mode: params.config.models?.mode,
        providers: { [server.id]: { ...existing, baseUrl, models: existing?.models ?? [] } },
      },
    },
    {
      providerId: server.id,
      api: "openai-completions",
      baseUrl,
      catalogModels: setupChatModels(params.discovery).flatMap(({ config }) => {
        if (config.inference?.chatEvidence !== "unlikely") {
          return [config];
        }
        // A manual choice can opt into an uncertain row without enrolling siblings.
        const { inference: _inference, ...selected } = config;
        return config.id === params.modelId ? [selected] : [];
      }),
    },
  );
  return normalizeLlamaServerProviderConfig(
    {
      ...existing,
      ...(keyless ? { auth: "none" as const } : {}),
      baseUrl,
      models: connection.models?.providers?.[server.id]?.models ?? [],
    },
    server,
  );
}

function buildSetupResult(
  params: {
    config: OpenClawConfig;
    discovery: Extract<LlamaServerDiscoveryResult, { kind: "success" }>;
    modelId: string;
    resetEndpoint: boolean;
    persistence: AuthPersistence<SecretInput>;
  },
  server: LlamaServerIdentity,
): ProviderAuthResult {
  return {
    profiles:
      params.persistence.kind === "upsert"
        ? [
            {
              profileId: `${server.id}:default`,
              credential: buildApiKeyCredential(
                server.id,
                params.persistence.credential,
                undefined,
                { config: params.config },
              ),
            },
          ]
        : [],
    defaultModel: `${server.id}/${params.modelId}`,
    configPatch: {
      ...(params.persistence.kind === "remove"
        ? buildLlamaCppAuthProfileRemovalPatch(params.config, `${server.id}:default`)
        : {}),
      models: {
        mode: params.config.models?.mode ?? "merge",
        providers: {
          [server.id]: buildExistingProviderConfig(params, server),
        },
      },
    },
  };
}

async function removeDefaultAuthProfile(
  config: OpenClawConfig,
  agentDir: string | undefined,
  server: LlamaServerIdentity,
): Promise<void> {
  const updated = await removeProviderAuthProfilesWithLock({
    cfg: config,
    agentDir,
    provider: server.id,
    profileIds: [`${server.id}:default`],
  });
  if (!updated) {
    throw new Error(
      "Failed to remove the previous llama-server auth profile; wait a moment and retry.",
    );
  }
}

async function discoverForSetup(
  ctx: ProviderAppGuidedSetupContext,
  server: LlamaServerIdentity,
  availabilityOnly = false,
) {
  const provider = ctx.config.models?.providers?.[server.id];
  if (provider?.localService) {
    return null;
  }
  try {
    const headers = await resolveLlamaServerProviderHeaders({
      server,
      config: ctx.config,
      env: ctx.env,
      headers: provider?.headers,
    });
    const apiKey = !hasLlamaServerAuthorizationHeader(headers)
      ? await resolveLlamaServerRuntimeApiKey({
          server,
          config: ctx.config,
        }).catch((error: unknown) => {
          if (
            !provider?.apiKey &&
            !provider?.auth &&
            !Object.values(ctx.config.auth?.profiles ?? {}).some(
              (profile) => profile.provider === server.id,
            ) &&
            isProviderAuthError(error, "missing-provider-auth")
          ) {
            return undefined;
          }
          throw error;
        })
      : undefined;
    const discovery = await discoverLlamaServer({
      server,
      baseUrl: provider?.baseUrl ?? server.defaultOrigin,
      requireAppListener: server.id === LLAMA_APP_SERVER.id && (!provider || availabilityOnly),
      availabilityOnly,
      apiKey,
      headers,
      allowPrivateNetwork: provider?.request?.allowPrivateNetwork,
      signal: ctx.signal,
      useRuntimeDefaults: false,
    });
    return discovery.kind === "success"
      ? { ...discovery, keyless: !apiKey && !hasLlamaServerAuthorizationHeader(headers) }
      : null;
  } catch {
    return null;
  }
}

export async function detectLlamaAppAvailability(
  ctx: ProviderAppGuidedSetupContext,
): Promise<boolean> {
  return (await discoverForSetup(ctx, LLAMA_APP_SERVER, true)) !== null;
}

export async function detectLlamaServerSetup(
  ctx: ProviderAppGuidedSetupContext,
  server: LlamaServerIdentity = LLAMA_CPP_SERVER,
): Promise<{ modelRef: string; detail?: string } | null> {
  const discovery = await discoverForSetup(ctx, server);
  if (!discovery) {
    return null;
  }
  const modelId = selectSetupModelId(discovery);
  if (!modelId) {
    return null;
  }
  return {
    modelRef: `${server.id}/${modelId}`,
    detail: `${modelId} at ${discovery.endpoint.origin}`,
  };
}

export async function prepareLlamaServerSetup(
  ctx: ProviderAppGuidedSetupContext & { modelRef: string },
  server: LlamaServerIdentity = LLAMA_CPP_SERVER,
): Promise<ProviderAuthResult | null> {
  const discovery = await discoverForSetup(ctx, server);
  if (!discovery) {
    return null;
  }
  const prefix = `${server.id}/`;
  const modelId = ctx.modelRef.startsWith(prefix) ? ctx.modelRef.slice(prefix.length) : "";
  if (!modelId || !setupChatModels(discovery).some((model) => model.config.id === modelId)) {
    return null;
  }
  return buildSetupResult(
    {
      config: ctx.config,
      discovery,
      modelId,
      resetEndpoint: false,
      persistence: { kind: "preserve", keyless: discovery.keyless },
    },
    server,
  );
}

function llamaModelGuidance(app: LlamaServerDiscoveryResult) {
  const wait = (message: string) => ({ message, retry: "retry" });
  if (app.kind === "unreachable") {
    return wait(
      "OpenClaw lost its connection to Llama. Reopen Llama on the Gateway computer, then check for models.",
    );
  }
  if (app.kind !== "success") {
    if (app.kind === "http-error" && app.status === 503) {
      return wait(
        "Llama is temporarily unavailable. Wait for it to be ready, then check for models.",
      );
    }
    throw interactiveDiscoveryError(app, LLAMA_APP_SERVER);
  }
  if (app.appLoading) {
    return wait("Llama is starting. Wait for it to finish, then check for models.");
  }
  if (!app.readyApp) {
    throw new Error("Llama is not ready. Check its server address, then retry setup.");
  }
  if (app.download === "downloading") {
    return wait(
      "Llama is downloading a model. Wait for the download to finish on the Gateway computer, then check for models.",
    );
  }
  if (app.download === "incomplete") {
    return wait(
      "A model download is incomplete. Finish it in Llama on the Gateway computer, then check for models.",
    );
  }
  if (setupChatModels(app).some((model) => model.failed)) {
    return wait(
      "Llama couldn't load a chat model. Check the error in Llama on the Gateway computer or choose another model, then check for models.",
    );
  }
  const message = [
    app.models.length
      ? "None of the available models can be used for chat."
      : "Llama needs a chat model.",
    process.platform === "win32"
      ? "Open Llama on the Gateway computer. Check the size before you choose a chat model to download."
      : "On the Gateway computer, open Llama from the menu bar. Check the size under Recommended for your Mac or Browse models. Choosing a recommendation starts the download.",
    "When the download finishes, check for models.",
  ].join(" ");
  return { message, retry: "retry-empty" };
}

async function confirmLlamaModel(ctx: ProviderAuthContext, modelId: string, name?: string) {
  const id = sanitizeTerminalText(modelId);
  const displayName = sanitizeTerminalText(name ?? "").trim();
  // Router IDs often include a repository and quantization. Keep the full ID in the prompt.
  const repoModel = /^[^/]+\/([^/]+)-GGUF(?::[^/]+)?$/iu.exec(id)?.[1];
  const label =
    displayName && displayName !== id ? displayName : (repoModel?.replaceAll("-", " ") ?? id);
  const choice = await ctx.prompter.select({
    message: `Use ${id} for chat in OpenClaw?`,
    options: [
      { value: "use", label: `Use ${label}` },
      { value: "cancel", label: "Cancel" },
    ],
    initialValue: "cancel",
  });
  if (choice !== "use") {
    throw new WizardCancelledError();
  }
  ctx.signal?.throwIfAborted();
}

async function guideLlamaAppSetup(
  ctx: ProviderAuthContext,
  discoverApp: () => Promise<LlamaServerDiscoveryResult>,
) {
  let app = await discoverApp();
  if (app.kind === "unreachable" || (app.kind === "success" && !app.readyApp && !app.appLoading)) {
    // An empty compatible server alone does not establish a local Llama installation.
    return undefined;
  }
  while (true) {
    ctx.signal?.throwIfAborted();
    if (app.kind === "success" && app.readyApp) {
      const modelId = selectSetupModelId(app);
      if (modelId) {
        const model = app.models.find(({ config }) => config.id === modelId);
        await confirmLlamaModel(ctx, modelId, model?.config.name);
        return { discovery: app, modelId };
      }
    }
    const { message, retry } = llamaModelGuidance(app);
    const choice = await ctx.prompter.select({
      message,
      options: [
        { value: retry, label: "Check for models" },
        { value: "cancel", label: "Cancel" },
      ],
      initialValue: retry,
    });
    if (choice !== retry) {
      throw new WizardCancelledError();
    }
    ctx.signal?.throwIfAborted();
    app = await discoverApp();
  }
}

export async function runLlamaServerSetup(
  ctx: ProviderAuthContext,
  server: LlamaServerIdentity = LLAMA_CPP_SERVER,
): Promise<ProviderAuthResult> {
  const existing = ctx.config.models?.providers?.[server.id];
  const serverName = server.id === LLAMA_CPP_SERVER.id ? "llama-server" : `${server.label} server`;
  const baseUrl = await ctx.prompter.text({
    message: `${server.label} URL`,
    initialValue: existing?.baseUrl
      ? resolveLlamaServerEndpoint(existing.baseUrl, server).origin
      : undefined,
    placeholder: server.defaultOrigin,
    validate: (value) => {
      if (!value.trim()) {
        return undefined;
      }
      try {
        resolveLlamaServerEndpoint(value, server);
        return undefined;
      } catch {
        return "Enter a valid HTTP or HTTPS URL without embedded credentials (e.g. http://localhost:9931).";
      }
    },
  });
  const endpoint = resolveLlamaServerEndpoint(baseUrl.trim() || existing?.baseUrl, server);
  const endpointChanged =
    Boolean(existing?.localService) ||
    hasEndpointChanged(existing, endpoint.inferenceBaseUrl, server);
  const resolvedHeaders = endpointChanged
    ? undefined
    : await resolveLlamaServerProviderHeaders({
        server,
        config: ctx.config,
        env: ctx.env,
        headers: existing?.headers,
      });
  const usesApiKey = await ctx.prompter.confirm({
    message: `Does this ${serverName} require an API key?`,
    initialValue: false,
  });
  let apiKey: string | undefined;
  let headers = resolvedHeaders;
  let persistence: AuthPersistence<SecretInput>;
  if (!usesApiKey) {
    persistence = { kind: "remove" };
  } else {
    const hasConfiguredProfile = Boolean(ctx.config.auth?.profiles?.[`${server.id}:default`]);
    const profileApiKey =
      !endpointChanged &&
      !hasLlamaServerAuthorizationHeader(resolvedHeaders) &&
      hasConfiguredProfile
        ? await resolveLlamaServerRuntimeApiKey({
            server,
            config: ctx.config,
            agentDir: ctx.agentDir,
            profileId: `${server.id}:default`,
          })
        : undefined;
    if (profileApiKey) {
      apiKey = profileApiKey;
      persistence = { kind: "preserve" };
    } else {
      let credentialInput: SecretInput | undefined;
      apiKey = await ensureApiKeyFromEnvOrPrompt({
        config: endpointChanged ? stripLlamaServerEndpointAuth(ctx.config, server) : ctx.config,
        env: endpointChanged ? {} : ctx.env,
        provider: server.id,
        envLabel: server.apiKeyEnvVar,
        promptMessage: `Enter the ${serverName} API key`,
        normalize: (value) => value.trim(),
        validate: (value) => (value.trim() ? undefined : "Required"),
        prompter: ctx.prompter,
        secretInputMode: ctx.secretInputMode,
        setCredential: async (input) => {
          credentialInput = input;
        },
      });
      if (credentialInput === undefined) {
        throw new Error(`${serverName} API-key setup did not produce a credential`);
      }
      headers = stripAuthorizationHeader(resolvedHeaders);
      persistence = { kind: "upsert", credential: credentialInput };
    }
  }

  const discover = (requireAppListener = false) =>
    discoverLlamaServer({
      server,
      baseUrl: endpoint.inferenceBaseUrl,
      apiKey,
      headers,
      allowPrivateNetwork: existing?.request?.allowPrivateNetwork,
      signal: ctx.signal,
      useRuntimeDefaults: false,
      requireAppListener,
    });
  let discovery = await discover();
  if (discovery.kind !== "success") {
    throw interactiveDiscoveryError(discovery, server);
  }
  let modelId = selectSetupModelId(discovery);
  if (!modelId && server.id === LLAMA_APP_SERVER.id) {
    const guided = await guideLlamaAppSetup(ctx, () => discover(true));
    if (guided) {
      ({ discovery, modelId } = guided);
    }
  }
  modelId ??= selectManualSetupModelId(discovery, server);
  if (!modelId) {
    throw new Error(
      `No ${serverName} text models were found at ${discovery.endpoint.origin}.` +
        (server.id === LLAMA_CPP_SERVER.id
          ? ""
          : " Check the server address and available chat models, then retry."),
    );
  }
  if (persistence.kind === "remove") {
    await removeDefaultAuthProfile(ctx.config, ctx.agentDir, server);
  }
  return buildSetupResult(
    {
      config: ctx.config,
      discovery,
      modelId,
      resetEndpoint: endpointChanged,
      persistence,
    },
    server,
  );
}

async function validateNonInteractiveDiscovery(
  ctx: Omit<ProviderAuthMethodNonInteractiveContext, "toApiKeyCredential">,
  server: LlamaServerIdentity = LLAMA_CPP_SERVER,
): Promise<{
  discovery: Extract<LlamaServerDiscoveryResult, { kind: "success" }>;
  modelId: string;
  resetEndpoint: boolean;
  persistence: AuthPersistence<NonNullable<Awaited<ReturnType<typeof ctx.resolveApiKey>>>>;
}> {
  const configuredProvider = ctx.config.models?.providers?.[server.id];
  const baseUrl =
    normalizeOptionalSecretInput(ctx.opts.customBaseUrl) ??
    configuredProvider?.baseUrl ??
    server.defaultOrigin;
  const endpointChanged =
    Boolean(configuredProvider?.localService) ||
    hasEndpointChanged(configuredProvider, baseUrl, server);
  const providerApiKey =
    server.id === LLAMA_CPP_SERVER.id
      ? normalizeOptionalSecretInput(ctx.opts.llamaServerApiKey)
      : undefined;
  const customApiKey = normalizeOptionalSecretInput(ctx.opts.customApiKey);
  const authoredApiKey = providerApiKey ?? customApiKey;
  const hasAuthoredApiKey = authoredApiKey !== undefined;
  const resolvedApiKey = await ctx.resolveApiKey({
    provider: server.id,
    flagValue: authoredApiKey,
    flagName: providerApiKey === undefined ? "--custom-api-key" : "--llama-server-api-key",
    envVar: server.apiKeyEnvVar,
    envVarName: server.apiKeyEnvVar,
    required: false,
  });
  const resolvedHeaders = endpointChanged
    ? undefined
    : await resolveLlamaServerProviderHeaders({
        server,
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
    server,
    baseUrl,
    apiKey,
    headers,
    allowPrivateNetwork: configuredProvider?.request?.allowPrivateNetwork,
    useRuntimeDefaults: false,
  });
  if (discovery.kind !== "success") {
    throw new Error(describeDiscoveryFailure(discovery, server));
  }
  const requestedModelId = normalizeOptionalSecretInput(ctx.opts.customModelId);
  const modelId = requestedModelId ?? selectManualSetupModelId(discovery, server);
  if (!modelId || !setupChatModels(discovery).some((model) => model.config.id === modelId)) {
    const available = setupChatModels(discovery)
      .map((model) => model.config.id)
      .join(", ");
    throw new Error(
      requestedModelId
        ? `${server.id === LLAMA_CPP_SERVER.id ? "llama-server" : server.label} model ${requestedModelId} was not found. Available models: ${available}`
        : `No ${server.id === LLAMA_CPP_SERVER.id ? "llama-server" : server.label} text models were found at ${discovery.endpoint.origin}.` +
            (server.id === LLAMA_CPP_SERVER.id
              ? ""
              : " Check the server address and available chat models, then retry."),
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
  server: LlamaServerIdentity = LLAMA_CPP_SERVER,
): Promise<boolean> {
  await validateNonInteractiveDiscovery(ctx, server);
  return true;
}

export async function configureLlamaServerNonInteractive(
  ctx: ProviderAuthMethodNonInteractiveContext,
  server: LlamaServerIdentity = LLAMA_CPP_SERVER,
): Promise<OpenClawConfig | null> {
  const validated = await validateNonInteractiveDiscovery(ctx, server);
  const providerConfig = buildExistingProviderConfig(
    {
      config: ctx.config,
      ...validated,
    },
    server,
  );
  let config: OpenClawConfig = {
    ...ctx.config,
    models: {
      ...ctx.config.models,
      mode: ctx.config.models?.mode ?? "merge",
      providers: {
        ...ctx.config.models?.providers,
        [server.id]: providerConfig,
      },
    },
  };

  if (validated.persistence.kind === "upsert") {
    const credential = ctx.toApiKeyCredential({
      provider: server.id,
      resolved: validated.persistence.credential,
    });
    if (!credential) {
      return null;
    }
    await upsertAuthProfileWithLockOrThrow({
      profileId: `${server.id}:default`,
      credential,
      agentDir: ctx.agentDir,
    });
    config = applyAuthProfileConfig(config, {
      profileId: `${server.id}:default`,
      provider: server.id,
      mode: "api_key",
    });
  } else if (validated.persistence.kind === "remove") {
    await removeDefaultAuthProfile(ctx.config, ctx.agentDir, server);
    config = removeAuthProfileConfig(config, `${server.id}:default`);
  }

  ctx.runtime.log(`Default ${server.label} model: ${validated.modelId}`);
  return applyProviderDefaultModel(config, `${server.id}/${validated.modelId}`);
}
