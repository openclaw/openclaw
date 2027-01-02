import { resolveAgentDir, tryResolveDefaultAgentId } from "openclaw/plugin-sdk/agent-scope-runtime";
import type {
  OpenClawPluginApi,
  ProviderAppGuidedSetup,
  ProviderAppGuidedSetupContext,
} from "openclaw/plugin-sdk/plugin-entry";
import {
  buildApiKeyCredential,
  ensureApiKeyFromEnvOrPrompt,
  type OpenClawConfig,
  type SecretInput,
  type SecretInputMode,
} from "openclaw/plugin-sdk/provider-auth";
import { resolveApiKeyForProvider } from "openclaw/plugin-sdk/provider-auth-runtime";
import {
  buildOpenAICompatibleLiveModels,
  readLiveModelCatalogPositiveSafeIntegerField as readLimit,
  readLiveModelContextWindow,
} from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import { resolveMergedModelProviderConfig } from "openclaw/plugin-sdk/provider-catalog-shared";
import {
  selectPreferredLocalModelId,
  type ModelDefinitionConfig,
} from "openclaw/plugin-sdk/provider-model-shared";
import {
  discoverOpenAICompatibleLocalModels,
  type ProviderAuthContext,
  type ProviderAuthResult,
} from "openclaw/plugin-sdk/provider-setup";
import {
  LLMMAN_API_KEY_ENV_VAR,
  LLMMAN_DEFAULT_BASE_URL,
  LLMMAN_LOCAL_API_KEY,
  LLMMAN_PROVIDER_ID,
} from "./defaults.js";

const PREFERRED_CONTEXT_TOKENS = 16_384;
const PROVIDER_PICKER_TIMEOUT_MS = 30_000;

type SetupContext = Omit<ProviderAppGuidedSetupContext, "env"> & {
  env?: NodeJS.ProcessEnv;
  agentDir?: string;
};
type ModelPolicyContext = Pick<ProviderAppGuidedSetupContext, "config" | "agentId"> & {
  modelConfig: OpenClawPluginApi["runtime"]["modelConfig"];
};

export function formatLlmmanModelName(id: string): string {
  return id.replace(/^docker\.io\/(?:ai\/(?=.))?(?=.)/s, "").replace(/(?<=.):latest$/s, "");
}

function configuredLlmman(config: OpenClawConfig) {
  return resolveMergedModelProviderConfig(config, LLMMAN_PROVIDER_ID);
}

export async function listLlmmanModels(params: {
  config: OpenClawConfig;
  baseUrl?: string;
  apiKey?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}) {
  const baseUrl = (params.baseUrl?.trim() || LLMMAN_DEFAULT_BASE_URL).replace(/\/+$/, "");
  const configured = configuredLlmman(params.config);
  const config: OpenClawConfig = configured
    ? {
        ...params.config,
        models: {
          ...params.config.models,
          providers: { ...params.config.models?.providers, [LLMMAN_PROVIDER_ID]: configured },
        },
      }
    : params.config;
  const result = await discoverOpenAICompatibleLocalModels({
    baseUrl,
    apiKey: params.apiKey,
    configuredProvider: { config, id: LLMMAN_PROVIDER_ID },
    env: params.env,
    signal: params.signal,
    timeoutMs: configured?.timeoutSeconds && configured.timeoutSeconds * 1_000,
    label: LLMMAN_PROVIDER_ID,
    discoverRuntimeContext: false,
    rawResult: true,
    captureServingLimits: true,
    onDiscoveryResult(listing) {
      if (listing.kind !== "success") {
        return;
      }
      for (const row of listing.catalogRows) {
        for (const model of row.peers ?? [row.model]) {
          const served =
            readLimit(model, "max_model_len") ??
            readLimit(model.meta, "n_ctx") ??
            readLimit(model, "context_length");
          if (served !== undefined) {
            row.servingTokens = Math.min(row.servingTokens ?? served, served);
          }
        }
        const trained = readLimit(row.model.meta, "n_ctx_train");
        if (trained !== undefined && readLiveModelContextWindow(row.model) === undefined) {
          row.model = { ...row.model, context_window: trained };
        }
      }
    },
  });
  if (result.kind !== "success") {
    return result;
  }
  const models = buildOpenAICompatibleLiveModels(
    result.catalogRows.map(({ model }) => model),
    { baseUrl, api: "openai-completions", models: [] },
  );
  for (const model of models) {
    if (model.name === model.id) {
      model.name = formatLlmmanModelName(model.id);
    }
  }
  return {
    kind: "success" as const,
    baseUrl,
    models,
    servingTokens: new Map(result.catalogRows.map((row) => [row.id, row.servingTokens])),
  };
}

async function resolveSavedKey(ctx: SetupContext): Promise<string | undefined> {
  try {
    const { apiKey } = await resolveApiKeyForProvider({
      provider: LLMMAN_PROVIDER_ID,
      cfg: ctx.config,
      agentDir: ctx.agentDir ?? (ctx.agentId && resolveAgentDir(ctx.config, ctx.agentId, ctx.env)),
      workspaceDir: ctx.workspaceDir,
      signal: ctx.signal,
    });
    return apiKey;
  } catch {
    ctx.signal?.throwIfAborted();
    return undefined;
  }
}

function usesOnlyDeclaredModels(config: OpenClawConfig): boolean {
  return config.models?.mode === "replace" && Boolean(configuredLlmman(config)?.models?.length);
}

async function listChatModels(ctx: SetupContext, apiKey: string | undefined) {
  const provider = configuredLlmman(ctx.config);
  const listing = await listLlmmanModels({
    config: ctx.config,
    baseUrl: provider?.baseUrl,
    apiKey,
    env: ctx.env,
    signal: ctx.signal,
  });
  ctx.signal?.throwIfAborted();
  if (listing.kind !== "success") {
    return listing;
  }
  const declared = new Map(
    provider?.models?.map((model) => [formatLlmmanModelName(model.id), model]),
  );
  const onlyDeclared = usesOnlyDeclaredModels(ctx.config);
  const chatModels: ModelDefinitionConfig[] = [];
  for (const model of listing.models) {
    const row = declared.get(formatLlmmanModelName(model.id));
    if (
      row?.inference?.chat === false ||
      model.inference?.chat === false ||
      model.inference?.chatEvidence === "unlikely" ||
      (onlyDeclared && !row)
    ) {
      continue;
    }
    const served = listing.servingTokens.get(model.id);
    if (served !== undefined && served < (model.contextWindow ?? Infinity)) {
      model.contextTokens = served;
    }
    chatModels.push(onlyDeclared && row ? { ...model, id: row.id } : model);
  }
  return { kind: "success" as const, baseUrl: listing.baseUrl, apiKey, chatModels };
}

async function readSetupListing(ctx: SetupContext) {
  return await listChatModels(ctx, await resolveSavedKey(ctx));
}

type SetupListing = Awaited<ReturnType<typeof listChatModels>>;
type ReadyListing = Extract<SetupListing, { kind: "success" }>;

function deniesAccess(listing: SetupListing): boolean {
  return listing.kind === "http-error" && (listing.status === 401 || listing.status === 403);
}

function isAllowedModel(ctx: ModelPolicyContext, modelId: string): boolean {
  const defaults = ctx.config.agents?.defaults;
  const result = ctx.modelConfig.resolveAllowedModelRef({
    cfg: {
      ...ctx.config,
      agents: {
        ...ctx.config.agents,
        defaults: { ...defaults, modelPolicy: defaults?.modelPolicy ?? {} },
      },
    },
    catalog: [],
    raw: `${LLMMAN_PROVIDER_ID}/${modelId}`,
    defaultProvider: LLMMAN_PROVIDER_ID,
    agentId: ctx.agentId ?? tryResolveDefaultAgentId(ctx.config),
  });
  return !("error" in result);
}

function selectChatModel(ctx: ModelPolicyContext, listing: ReadyListing): string | undefined {
  const chatModels = listing.chatModels.filter(({ id }) => isAllowedModel(ctx, id));
  const declaredLimits = new Map(
    configuredLlmman(ctx.config)?.models?.map((model) => [
      model.id,
      model.contextTokens ?? model.contextWindow,
    ]),
  );
  const roomy = chatModels.filter(
    (model) =>
      Math.min(
        model.contextTokens ?? model.contextWindow ?? Infinity,
        declaredLimits.get(model.id) ?? Infinity,
      ) >= PREFERRED_CONTEXT_TOKENS,
  );
  return selectPreferredLocalModelId(
    (roomy.length > 0 ? roomy : chatModels).map((model) => model.id),
  );
}

function setupResult(
  config: OpenClawConfig,
  listing: ReadyListing,
  modelId: string,
  credential?: ReturnType<typeof buildApiKeyCredential>,
): ProviderAuthResult {
  const existing = configuredLlmman(config);
  const ownsCatalog = config.models?.mode === "replace";
  const defaultModel = `${LLMMAN_PROVIDER_ID}/${modelId}`;
  const toProfiles = (saved?: typeof credential) =>
    saved ? [{ profileId: `${LLMMAN_PROVIDER_ID}:default`, credential: saved }] : [];
  if (!existing && !ownsCatalog) {
    const marker = listing.apiKey
      ? undefined
      : buildApiKeyCredential(LLMMAN_PROVIDER_ID, LLMMAN_LOCAL_API_KEY);
    return { profiles: toProfiles(credential ?? marker), defaultModel };
  }
  const needsMarker = !listing.apiKey && !existing?.headers && !existing?.request;
  return {
    profiles: toProfiles(credential),
    defaultModel,
    configPatch: {
      models: {
        providers: {
          [LLMMAN_PROVIDER_ID]: {
            baseUrl: listing.baseUrl,
            api: existing?.api ?? "openai-completions",
            ...(needsMarker ? { apiKey: LLMMAN_LOCAL_API_KEY } : {}),
            ...(credential ? { apiKey: undefined } : {}),
            ...(credential && existing?.auth === "none" ? { auth: undefined } : {}),
            ...(ownsCatalog && !existing?.models?.length ? { models: listing.chatModels } : {}),
          },
        },
      },
    },
  };
}

export async function detectLlmmanAvailability(
  ctx: ProviderAppGuidedSetupContext,
): Promise<boolean> {
  const signal = ctx.signal ?? AbortSignal.timeout(PROVIDER_PICKER_TIMEOUT_MS);
  return (await readSetupListing({ ...ctx, signal })).kind === "success";
}

export async function detectLlmman(ctx: ProviderAppGuidedSetupContext & ModelPolicyContext) {
  const listing = await readSetupListing(ctx);
  if (listing.kind !== "success") {
    return null;
  }
  const modelId = selectChatModel(ctx, listing);
  return modelId
    ? {
        modelRef: `${LLMMAN_PROVIDER_ID}/${modelId}`,
        detail: `${modelId} at ${listing.baseUrl}`,
      }
    : null;
}

export async function prepareLlmman(
  ctx: Parameters<ProviderAppGuidedSetup["prepare"]>[0] & ModelPolicyContext,
): Promise<ProviderAuthResult | null> {
  const listing = await readSetupListing(ctx);
  if (listing.kind !== "success") {
    return null;
  }
  const model = listing.chatModels.find(
    ({ id }) => `${LLMMAN_PROVIDER_ID}/${id}` === ctx.modelRef && isAllowedModel(ctx, id),
  );
  return model ? setupResult(ctx.config, listing, model.id) : null;
}

function findCredentialSetting(config: OpenClawConfig): string | undefined {
  const provider = configuredLlmman(config);
  const auth = provider?.request?.auth;
  if (auth && auth.mode !== "provider-default") {
    return "request.auth";
  }
  const setsAuthorization = (headers: object | undefined) =>
    Object.keys(headers ?? {}).some((name) => name.trim().toLowerCase() === "authorization");
  if (setsAuthorization(provider?.request?.headers)) {
    return "request.headers";
  }
  return setsAuthorization(provider?.headers) ? "headers" : undefined;
}

function describeFailure(
  listing: Exclude<SetupListing, ReadyListing>,
  config: OpenClawConfig,
): string {
  const address = configuredLlmman(config)?.baseUrl
    ? "the address in models.providers.llmman.baseUrl"
    : LLMMAN_DEFAULT_BASE_URL;
  if (deniesAccess(listing)) {
    if (listing.kind === "http-error" && !listing.credentialSent) {
      return `The llmman model list could not be authenticated (HTTP ${listing.status}): the refused request carried no credential. Check whether ${address} redirects to another server.`;
    }
    const setting = findCredentialSetting(config);
    if (setting) {
      return `llmman rejected the credential in models.providers.llmman.${setting}. Change it there and try again.`;
    }
    return "llmman rejected the API key. Try again with one of the keys in the server's LLMMAN_API_KEYS.";
  }
  if (listing.kind === "unreachable") {
    return `OpenClaw could not reach llmman at ${address}. Start it with "llmman serve" and try again. If it runs elsewhere, set models.providers.llmman.baseUrl.`;
  }
  const answer = listing.kind === "http-error" ? `HTTP ${listing.status}` : "an invalid model list";
  return `llmman returned ${answer} at ${address}. Check that the address ends in /v1 and belongs to an llmman server.`;
}

export async function configureLlmmanLocal(
  ctx: ProviderAuthContext & ModelPolicyContext,
): Promise<ProviderAuthResult> {
  let listing = await readSetupListing(ctx);
  let credential: ReturnType<typeof buildApiKeyCredential> | undefined;
  if (deniesAccess(listing) && !findCredentialSetting(ctx.config)) {
    let input: SecretInput = "";
    let mode: SecretInputMode | undefined;
    const enteredKey = await ensureApiKeyFromEnvOrPrompt({
      config: ctx.config,
      env: ctx.env,
      workspaceDir: ctx.workspaceDir,
      provider: LLMMAN_PROVIDER_ID,
      envLabel: LLMMAN_API_KEY_ENV_VAR,
      promptMessage: "This llmman server needs an API key (one of its LLMMAN_API_KEYS)",
      normalize: (value) => value.trim(),
      validate: (value) => (value.trim() ? undefined : "Enter the API key"),
      prompter: ctx.prompter,
      secretInputMode:
        ctx.secretInputMode ?? (ctx.allowSecretRefPrompt === false ? "plaintext" : undefined),
      setCredential: async (value, selectedMode) => {
        input = value;
        mode = selectedMode;
      },
    });
    credential = buildApiKeyCredential(LLMMAN_PROVIDER_ID, input, undefined, {
      secretInputMode: mode,
    });
    listing = await listChatModels(ctx, enteredKey);
  }
  if (listing.kind !== "success") {
    throw new Error(describeFailure(listing, ctx.config));
  }
  const modelId = selectChatModel(ctx, listing);
  if (!modelId) {
    if (listing.chatModels.length === 0 && usesOnlyDeclaredModels(ctx.config)) {
      throw new Error(
        'The llmman server lists none of the chat models in models.providers.llmman.models, and models.mode "replace" allows no others. Pull or add one and try again.',
      );
    }
    const refused = listing.chatModels[0];
    throw new Error(
      refused
        ? `Your model policy allows none of the chat models on this llmman server. Add one, such as "${LLMMAN_PROVIDER_ID}/${refused.id}", to modelPolicy.allow and try again.`
        : 'llmman is running but has no chat model. Get one with "llmman pull qwen3.8" and try again.',
    );
  }
  return setupResult(ctx.config, listing, modelId, credential);
}
