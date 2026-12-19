import type { ProviderAppGuidedSetupContext } from "openclaw/plugin-sdk/plugin-entry";
import {
  applyProviderAuthConfigPatch,
  buildApiKeyCredential,
  ensureApiKeyFromEnvOrPrompt,
  normalizeOptionalSecretInput,
  type OpenClawConfig,
  type SecretInput,
  type SecretInputMode,
} from "openclaw/plugin-sdk/provider-auth";
import {
  buildOpenAICompatibleLiveModels,
  LiveModelCatalogHttpError,
  runLiveProviderCatalog,
} from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import {
  selectPreferredLocalModelId,
  type ModelDefinitionConfig,
  type ModelProviderConfig,
} from "openclaw/plugin-sdk/provider-model-shared";
import { applyProviderConnectionConfig } from "openclaw/plugin-sdk/provider-onboard";
import {
  configureOpenAICompatibleSelfHostedProviderNonInteractive,
  discoverOpenAICompatibleLocalModels,
  type ProviderAuthContext,
  type ProviderAuthMethodNonInteractiveContext,
  type ProviderAuthResult,
  type ProviderCatalogContext,
} from "openclaw/plugin-sdk/provider-setup";
import {
  asBoolean,
  asOptionalRecord,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveOmlxHeaders, resolveOmlxSecret, withoutOmlxAuthentication } from "./connection.js";
import { buildOmlxDecisionCapabilities } from "./decision-metadata.js";
import {
  OMLX_API_KEY_ENV_VAR,
  OMLX_DEFAULT_BASE_URL,
  OMLX_LOCAL_API_KEY,
  OMLX_PROVIDER_ID,
} from "./defaults.js";
type Listing = Extract<Awaited<ReturnType<typeof listOmlxModels>>, { kind: "success" }>;

const OMLX_VLM_MODEL_TYPES = new Set(["vlm", "image-text-to-text"]);
const OMLX_DECISION_MODEL_TYPES = new Set(["decision", "decisions"]);
const OMLX_DECISION_ENDPOINT_RE = /^(?:(?:\/?v1)?\/)?decisions?$/i;

function readOmlxStringList(
  records: ReadonlyArray<Record<string, unknown> | undefined>,
  keys: readonly string[],
): string[] {
  const values: string[] = [];
  for (const record of records) {
    if (!record) {
      continue;
    }
    for (const key of keys) {
      const candidate = record[key];
      if (!Array.isArray(candidate)) {
        continue;
      }
      for (const item of candidate) {
        const normalized = normalizeOptionalString(item)?.toLowerCase();
        if (normalized) {
          values.push(normalized);
        }
      }
    }
  }
  return values;
}

function readOmlxModelType(record: Record<string, unknown>): string | undefined {
  return (
    normalizeOptionalString(record.model_type)?.toLowerCase() ??
    normalizeOptionalString(record.modelType)?.toLowerCase()
  );
}

function readExplicitOmlxImageSupport(record: Record<string, unknown>): boolean | undefined {
  const capabilities = asOptionalRecord(record.capabilities);
  const architecture = asOptionalRecord(record.architecture);
  const modelInfo = asOptionalRecord(record.model_info);
  const modalities = readOmlxStringList(
    [record, architecture, capabilities, modelInfo],
    ["input_modalities", "inputModalities", "input"],
  );
  if (modalities.length > 0) {
    return modalities.includes("image");
  }
  const imageInput = asOptionalRecord(capabilities?.image_input);
  const explicit =
    asBoolean(imageInput?.supported) ?? asBoolean(capabilities?.vision) ?? asBoolean(record.vision);
  if (explicit !== undefined) {
    return explicit;
  }
  const capabilityTags = readOmlxStringList(
    [record, capabilities, modelInfo],
    ["capabilities", "features"],
  );
  if (capabilityTags.some((tag) => tag === "vision" || tag === "image")) {
    return true;
  }
  return undefined;
}

function isOmlxVlmModel(record: Record<string, unknown>): boolean {
  const explicit = readExplicitOmlxImageSupport(record);
  if (explicit !== undefined) {
    return explicit;
  }
  const modelType = readOmlxModelType(record);
  return modelType !== undefined && OMLX_VLM_MODEL_TYPES.has(modelType);
}

function isOmlxDecisionModel(record: Record<string, unknown>): boolean {
  const modelType = readOmlxModelType(record);
  if (modelType !== undefined && OMLX_DECISION_MODEL_TYPES.has(modelType)) {
    return true;
  }
  const capabilities = asOptionalRecord(record.capabilities);
  const modelInfo = asOptionalRecord(record.model_info);
  const declared = readOmlxStringList(
    [record, capabilities, modelInfo],
    ["capabilities", "features", "endpoints", "supported_endpoints"],
  );
  return declared.some((entry) => OMLX_DECISION_ENDPOINT_RE.test(entry));
}

function matchesOmlxListingRoute(
  baseUrl: string,
  configured: ModelDefinitionConfig | undefined,
): boolean {
  if (!configured) {
    return true;
  }
  if (configured.api && configured.api !== "openai-completions") {
    return false;
  }
  if (configured.baseUrl && configured.baseUrl.trim().replace(/\/+$/, "") !== baseUrl) {
    return false;
  }
  return true;
}

function enrichOmlxDiscoveredModels(params: {
  models: ModelDefinitionConfig[];
  catalogRows: ReadonlyArray<{ id: string; model: Record<string, unknown> }>;
  configuredModels: readonly ModelDefinitionConfig[];
  baseUrl: string;
}): ModelDefinitionConfig[] {
  const rawById = new Map(params.catalogRows.map(({ id, model }) => [id, model]));
  const configuredById = new Map(params.configuredModels.map((model) => [model.id, model]));
  return params.models.map((model) => {
    const raw = rawById.get(model.id);
    if (!raw) {
      return model;
    }
    const configured = configuredById.get(model.id);
    if (!matchesOmlxListingRoute(params.baseUrl, configured)) {
      return model;
    }
    const vlm = isOmlxVlmModel(raw);
    const decision = isOmlxDecisionModel(raw);
    if (!vlm && !decision) {
      return model;
    }
    let nextInput = model.input;
    if (configured?.input === undefined && vlm && !nextInput.includes("image")) {
      nextInput = ["text", "image"];
    }
    if (!decision) {
      return nextInput === model.input ? model : { ...model, input: nextInput };
    }
    const modelType = readOmlxModelType(raw);
    const dedicatedDecision = modelType !== undefined && OMLX_DECISION_MODEL_TYPES.has(modelType);
    const chat = dedicatedDecision ? false : (model.inference?.chat ?? true);
    const explicitImage = readExplicitOmlxImageSupport(raw);
    const supportsImage =
      configured?.input !== undefined
        ? configured.input.includes("image")
        : explicitImage !== undefined
          ? explicitImage
          : dedicatedDecision
            ? true
            : nextInput.includes("image");
    if (configured?.input === undefined && dedicatedDecision) {
      nextInput = supportsImage ? ["text", "image"] : ["text"];
    }
    return {
      ...model,
      input: nextInput,
      inference: {
        ...model.inference,
        chat,
        decision:
          configured?.inference?.decision ?? buildOmlxDecisionCapabilities({ supportsImage }),
      },
    };
  });
}

function automaticModels(listing: Listing) {
  const ids = new Set(
    listing.catalogRows.flatMap(({ id, model, servingTokens }) =>
      model.id === id && servingTokens !== undefined && servingTokens >= 16_384 ? [id] : [],
    ),
  );
  return listing.chatModels.filter(
    (model) =>
      ids.has(model.id) &&
      Math.min(model.contextWindow ?? Infinity, model.contextTokens ?? Infinity) >= 16_384,
  );
}

function headerPatch(
  previous: ModelProviderConfig["headers"],
  next: ModelProviderConfig["headers"],
): Partial<NonNullable<ModelProviderConfig["headers"]>> | undefined {
  return previous
    ? { ...Object.fromEntries(Object.keys(previous).map((name) => [name, undefined])), ...next }
    : next;
}

function setupResult(
  listing: Listing,
  modelId: string,
  config: OpenClawConfig,
): ProviderAuthResult {
  const { provider } = listing;
  const configured = config.models?.providers?.omlx;
  const previous =
    configured?.baseUrl.trim().replace(/\/+$/, "") === provider.baseUrl ? configured : undefined;
  return {
    profiles: [],
    defaultModel: `${OMLX_PROVIDER_ID}/${modelId}`,
    configPatch: {
      models: {
        providers: {
          [OMLX_PROVIDER_ID]: {
            ...provider,
            models: listing.setupModels(),
            auth: provider.auth,
            authHeader: provider.authHeader,
            headers: headerPatch(previous?.headers, provider.headers),
            request: provider.request
              ? {
                  ...provider.request,
                  auth: provider.request.auth,
                  headers: headerPatch(previous?.request?.headers, provider.request.headers),
                  proxy: provider.request.proxy,
                  tls: provider.request.tls,
                }
              : undefined,
          },
        },
      },
    },
  };
}

export async function detectOmlxAvailability(ctx: ProviderAppGuidedSetupContext) {
  return (await listOmlxModels(ctx)).kind === "success";
}

export async function detectOmlx(ctx: ProviderAppGuidedSetupContext) {
  const listing = await listOmlxModels(ctx);
  const modelId =
    listing.kind === "success" &&
    selectPreferredLocalModelId(automaticModels(listing).map((m) => m.id));
  return modelId ? { modelRef: `${OMLX_PROVIDER_ID}/${modelId}`, detail: modelId } : null;
}

export async function prepareOmlx(
  ctx: ProviderAppGuidedSetupContext & { modelRef: string },
): Promise<ProviderAuthResult | null> {
  const listing = await listOmlxModels(ctx);
  if (listing.kind !== "success") {
    return null;
  }
  const model = automaticModels(listing).find(
    (m) => `${OMLX_PROVIDER_ID}/${m.id}` === ctx.modelRef,
  );
  return model ? setupResult(listing, model.id, ctx.config) : null;
}

async function listOmlxSetupModels(
  params: Parameters<typeof listOmlxModels>[0],
  modelId?: string,
): Promise<Listing | string> {
  const listing = await listOmlxModels(params);
  switch (listing.kind) {
    case "unreachable":
      return "OpenClaw could not reach oMLX. Start oMLX and check the base URL.";
    case "http-error":
      return listing.status === 401 || listing.status === 403
        ? `Access to the oMLX model list was denied (HTTP ${listing.status}). Check or supply the oMLX API key.`
        : `oMLX returned HTTP ${listing.status}. Check that the base URL ends in /v1 and check server health.`;
    case "invalid-response":
      return "oMLX returned an invalid model list. Check that the base URL ends in /v1 and GET /v1/models returns a model list.";
    case "setup-error":
      return "OpenClaw could not read the oMLX model list. Check the provider configuration and credentials.";
    case "success":
      break;
  }
  const noChatModels = "oMLX responded but listed no chat models. Load a chat model in oMLX.";
  if (
    modelId &&
    !listing.chatModels.some((model) => model.id === modelId) &&
    (listing.chatModels.length || listing.provider.models.some((model) => model.id === modelId))
  ) {
    const mismatch =
      "The requested --custom-model-id does not match an available chat model. Select a chat model ID from GET /v1/models.";
    return listing.chatModels.length ? mismatch : `${noChatModels} ${mismatch}`;
  }
  return listing.chatModels.length ? listing : noChatModels;
}

export async function configureOmlxInteractive(
  ctx: ProviderAuthContext,
): Promise<ProviderAuthResult> {
  const baseUrl = await ctx.prompter.text({
    message: "oMLX base URL",
    initialValue: ctx.config.models?.providers?.omlx?.baseUrl,
    placeholder: OMLX_DEFAULT_BASE_URL,
    validate: (value) => {
      if (!value.trim()) {
        return undefined;
      }
      try {
        const url = new URL(value);
        return ["http:", "https:"].includes(url.protocol) ? undefined : "Use an HTTP or HTTPS URL";
      } catch {
        return "Enter the oMLX OpenAI-compatible base URL, including /v1";
      }
    },
  });
  let credentialInput: SecretInput = "";
  let credentialMode: SecretInputMode | undefined;
  const apiKey = await ensureApiKeyFromEnvOrPrompt({
    config: ctx.config,
    env: ctx.env,
    workspaceDir: ctx.workspaceDir,
    provider: OMLX_PROVIDER_ID,
    envLabel: OMLX_API_KEY_ENV_VAR,
    promptMessage: "oMLX API key (leave blank if authentication is disabled)",
    normalize: (value) => value.trim(),
    validate: () => undefined,
    prompter: ctx.prompter,
    secretInputMode:
      ctx.secretInputMode ?? (ctx.allowSecretRefPrompt === false ? "plaintext" : undefined),
    setCredential: async (value, mode) => {
      credentialInput = value;
      credentialMode = mode;
    },
  });
  const listing = await listOmlxSetupModels({
    ...ctx,
    env: ctx.env ?? process.env,
    baseUrl: baseUrl.trim() || undefined,
    apiKey,
    replaceAuth: true,
  });
  if (typeof listing === "string") {
    throw new Error(listing);
  }
  const modelId = await ctx.prompter.select({
    message: "oMLX chat model",
    initialValue: selectPreferredLocalModelId(listing.chatModels.map((m) => m.id)),
    options: listing.chatModels.map((model) => ({ value: model.id, label: model.name })),
  });
  ctx.signal?.throwIfAborted();
  const credential = apiKey
    ? buildApiKeyCredential(OMLX_PROVIDER_ID, credentialInput, undefined, {
        secretInputMode: credentialMode,
      })
    : undefined;
  listing.provider.apiKey = credential?.keyRef ?? (apiKey ? "omlx:default" : OMLX_LOCAL_API_KEY);
  listing.provider.auth = credential?.keyRef ? "api-key" : listing.provider.auth;
  const result = setupResult(listing, modelId, ctx.config);
  if (credential) {
    result.profiles = [
      {
        profileId: "omlx:default",
        credential,
      },
    ];
  }
  return result;
}

type NonInteractiveContext = Omit<ProviderAuthMethodNonInteractiveContext, "toApiKeyCredential">;

async function prepareNonInteractive(ctx: NonInteractiveContext) {
  const modelId = normalizeOptionalSecretInput(ctx.opts.customModelId);
  const baseUrl = normalizeOptionalSecretInput(ctx.opts.customBaseUrl);
  const apiKey = normalizeOptionalSecretInput(ctx.opts.customApiKey);
  const replaceAuth = ctx.opts.customApiKey !== undefined;
  const configured = ctx.config.models?.providers?.omlx;
  const sameEndpoint =
    !baseUrl ||
    baseUrl.replace(/\/+$/, "") ===
      (configured?.baseUrl ?? OMLX_DEFAULT_BASE_URL).trim().replace(/\/+$/, "");
  const auth = configured?.request?.auth;
  const hasSavedAuth =
    sameEndpoint &&
    (configured?.apiKey !== undefined ||
      (auth !== undefined && auth.mode !== "provider-default") ||
      [configured?.headers, configured?.request?.headers].some((headers) =>
        Object.entries(headers ?? {}).some(
          ([name, value]) =>
            name.trim().toLowerCase() === "authorization" &&
            Boolean(typeof value === "string" ? value.trim() : value),
        ),
      ));
  if (!modelId) {
    ctx.runtime.error(
      "oMLX setup requires --custom-model-id. List model IDs at the server's /v1/models endpoint.",
    );
    return null;
  }
  const resolved =
    (!replaceAuth && hasSavedAuth) || (replaceAuth && !apiKey)
      ? null
      : await ctx.resolveApiKey({
          provider: OMLX_PROVIDER_ID,
          flagValue: apiKey,
          flagName: "--custom-api-key",
          envVar: OMLX_API_KEY_ENV_VAR,
          allowProfile: sameEndpoint,
          required: false,
        });
  const listing = await listOmlxSetupModels(
    {
      config: ctx.config,
      env: process.env,
      agentDir: ctx.agentDir,
      baseUrl,
      apiKey: resolved?.key ?? (replaceAuth ? "" : undefined),
      replaceAuth,
    },
    modelId,
  );
  if (typeof listing === "string") {
    ctx.runtime.error(listing);
    return null;
  }
  return { listing, modelId, resolved };
}

export async function validateOmlxNonInteractive(ctx: NonInteractiveContext): Promise<boolean> {
  return (await prepareNonInteractive(ctx)) !== null;
}

export async function configureOmlxNonInteractive(
  ctx: ProviderAuthMethodNonInteractiveContext,
): Promise<OpenClawConfig | null> {
  const prepared = await prepareNonInteractive(ctx);
  if (!prepared) {
    ctx.runtime.exit(1);
    return null;
  }
  const { listing, modelId, resolved } = prepared;
  let credential:
    | ReturnType<ProviderAuthMethodNonInteractiveContext["toApiKeyCredential"]>
    | undefined;
  const config = await configureOpenAICompatibleSelfHostedProviderNonInteractive({
    ctx: {
      ...ctx,
      opts: { ...ctx.opts, customApiKey: resolved?.key ?? OMLX_LOCAL_API_KEY },
      resolveApiKey: async () => resolved ?? { key: OMLX_LOCAL_API_KEY, source: "flag" },
      toApiKeyCredential: (params) => {
        credential = ctx.toApiKeyCredential(params);
        return credential;
      },
    },
    providerId: OMLX_PROVIDER_ID,
    providerLabel: "oMLX",
    defaultBaseUrl: listing.provider.baseUrl,
    defaultApiKeyEnvVar: OMLX_API_KEY_ENV_VAR,
    modelPlaceholder: modelId,
  });
  if (!config?.models?.providers?.omlx) {
    return null;
  }
  config.models.providers.omlx = {
    ...listing.provider,
    models: listing.setupModels(),
    auth: credential?.keyRef ? "api-key" : listing.provider.auth,
    apiKey:
      credential?.keyRef ??
      (resolved
        ? resolved.key === OMLX_LOCAL_API_KEY
          ? OMLX_LOCAL_API_KEY
          : resolved.source === "profile"
            ? listing.provider.apiKey
            : "omlx:default"
        : listing.provider.apiKey),
  };
  if (ctx.opts.customImageInput === undefined) {
    return config;
  }
  const selected = config.models.providers.omlx.models.find((model) => model.id === modelId);
  return applyProviderAuthConfigPatch(config, {
    models: {
      providers: {
        [OMLX_PROVIDER_ID]: {
          models: [
            {
              id: modelId,
              name: selected?.name ?? modelId,
              input: ctx.opts.customImageInput ? ["text", "image"] : ["text"],
            },
          ],
        },
      },
    },
  });
}

async function listOmlxModels(params: {
  config: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  baseUrl?: string;
  apiKey?: string;
  replaceAuth?: boolean;
  agentDir?: string;
  signal?: AbortSignal;
  captureServingLimits?: boolean;
}) {
  params.signal?.throwIfAborted();
  const configured = params.config.models?.providers?.[OMLX_PROVIDER_ID];
  const baseUrl = (params.baseUrl ?? configured?.baseUrl ?? OMLX_DEFAULT_BASE_URL)
    .trim()
    .replace(/\/+$/, "");
  let existing =
    (configured?.baseUrl ?? OMLX_DEFAULT_BASE_URL).trim().replace(/\/+$/, "") === baseUrl
      ? configured
      : undefined;
  if (params.replaceAuth && existing) {
    existing = withoutOmlxAuthentication(existing);
  }
  const request =
    existing?.request ??
    (configured?.request?.allowPrivateNetwork !== undefined
      ? { allowPrivateNetwork: configured.request.allowPrivateNetwork }
      : undefined);
  try {
    const { headers, hasHeaderAuth } = await resolveOmlxHeaders(params, existing);
    const configuredKey =
      params.apiKey === undefined && !hasHeaderAuth
        ? await resolveOmlxSecret(params, existing?.apiKey, "models.providers.omlx.apiKey")
        : undefined;
    const profileKey =
      configuredKey &&
      configuredKey !== OMLX_LOCAL_API_KEY &&
      typeof existing?.apiKey === "string" &&
      (configuredKey !== OMLX_API_KEY_ENV_VAR || !params.env[OMLX_API_KEY_ENV_VAR])
        ? (
            await (
              await import("openclaw/plugin-sdk/provider-auth-runtime")
            ).resolveApiKeyForProvider({
              provider: OMLX_PROVIDER_ID,
              cfg: {
                ...params.config,
                models: {
                  ...params.config.models,
                  providers: {
                    ...params.config.models?.providers,
                    [OMLX_PROVIDER_ID]: {
                      ...existing,
                      baseUrl,
                      auth: "api-key",
                      models: existing?.models ?? [],
                    },
                  },
                },
              },
              agentDir: params.agentDir,
              allowAuthProfileFallback: configuredKey === OMLX_API_KEY_ENV_VAR,
            })
          ).apiKey
        : undefined;
    const apiKey =
      params.apiKey ??
      profileKey ??
      (configuredKey === OMLX_API_KEY_ENV_VAR ? params.env[OMLX_API_KEY_ENV_VAR] : configuredKey) ??
      params.env[OMLX_API_KEY_ENV_VAR];
    const result = await discoverOpenAICompatibleLocalModels({
      baseUrl,
      apiKey: hasHeaderAuth || apiKey === OMLX_LOCAL_API_KEY ? undefined : apiKey,
      headers,
      allowPrivateNetwork: request?.allowPrivateNetwork,
      label: "oMLX",
      discoverRuntimeContext: false,
      rawResult: true,
      captureServingLimits: params.captureServingLimits,
      signal: params.signal,
    });
    params.signal?.throwIfAborted();
    if (result.kind !== "success") {
      return result;
    }
    const inheritedApi = existing?.api;
    const models = existing?.models ?? [];
    const configuredModels =
      inheritedApi && inheritedApi !== "openai-completions"
        ? models.map((row) => (row.api ? row : { ...row, api: inheritedApi }))
        : models;
    const provider: ModelProviderConfig = {
      ...existing,
      baseUrl,
      api: "openai-completions",
      apiKey: existing?.apiKey ?? (apiKey ? OMLX_API_KEY_ENV_VAR : OMLX_LOCAL_API_KEY),
      ...(request ? { request } : {}),
      models: configuredModels,
    };
    provider.models = enrichOmlxDiscoveredModels({
      models: buildOpenAICompatibleLiveModels(
        result.catalogRows.map(({ model }) => model),
        provider,
        undefined,
        undefined,
        "configured",
      ),
      catalogRows: result.catalogRows,
      configuredModels,
      baseUrl,
    });
    const chatModels = provider.models.filter(
      (model) => model.inference?.chat !== false && model.inference?.chatEvidence !== "unlikely",
    );
    return {
      kind: "success" as const,
      provider,
      modelIds: result.modelIds,
      catalogRows: result.catalogRows,
      chatModels,
      setupModels() {
        const connection = applyProviderConnectionConfig(
          {
            models: {
              mode: params.config.models?.mode,
              providers: { [OMLX_PROVIDER_ID]: { baseUrl, models } },
            },
          },
          {
            providerId: OMLX_PROVIDER_ID,
            api: "openai-completions",
            baseUrl,
            catalogModels: chatModels,
          },
        );
        return connection.models?.providers?.omlx?.models ?? [];
      },
    };
  } catch {
    params.signal?.throwIfAborted();
    return { kind: "setup-error" as const };
  }
}

export async function discoverOmlxProvider(ctx: ProviderCatalogContext) {
  if (ctx.providerIds && !ctx.providerIds.includes(OMLX_PROVIDER_ID)) {
    return null;
  }
  if (!ctx.providerIds && !ctx.config.models?.providers?.omlx && !ctx.env[OMLX_API_KEY_ENV_VAR]) {
    return null;
  }
  const configuredKey = ctx.config.models?.providers?.omlx?.apiKey;
  const auth =
    configuredKey === undefined ? ctx.resolveProviderApiKey(OMLX_PROVIDER_ID) : undefined;
  const result = await runLiveProviderCatalog({
    providerId: OMLX_PROVIDER_ID,
    run: async () => {
      const listing = await listOmlxModels({
        ...ctx,
        apiKey: auth?.discoveryApiKey,
        captureServingLimits: true,
      });
      if (listing.kind === "http-error") {
        throw new LiveModelCatalogHttpError(OMLX_PROVIDER_ID, listing.status);
      }
      if (listing.kind !== "success") {
        throw new Error("oMLX model discovery unavailable");
      }
      return {
        provider: {
          ...listing.provider,
          apiKey: configuredKey ?? auth?.apiKey ?? listing.provider.apiKey,
        },
        outcomes: [
          {
            provider: OMLX_PROVIDER_ID,
            status: "ready" as const,
            modelIdCatalog: {
              baseUrl: listing.provider.baseUrl,
              modelIds: listing.modelIds,
            },
          },
        ],
      };
    },
  });
  ctx.signal?.throwIfAborted();
  return result;
}
