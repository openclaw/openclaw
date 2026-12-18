import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { normalizeStringifiedOptionalString } from "@openclaw/normalization-core/string-coerce";
import { normalizeTrimmedStringList } from "@openclaw/normalization-core/string-normalization";
import type { AuthProfileCredential } from "../agents/auth-profiles/types.js";
import { upsertAuthProfileWithLockOrThrow } from "../agents/auth-profiles/upsert-with-lock.js";
import { resolveOpenAICompatibleModelDefaults } from "../agents/bundled-model-identity-facts.js";
import { resolveDefaultModelMaxTokens } from "../agents/defaults.js";
import { CUSTOM_LOCAL_AUTH_MARKER, isNonSecretApiKeyMarker } from "../agents/model-auth-markers.js";
import { normalizeBaseUrl } from "../agents/provider-request-config.js";
import {
  SELF_HOSTED_DEFAULT_CONTEXT_WINDOW,
  SELF_HOSTED_DEFAULT_COST,
} from "../agents/self-hosted-provider-defaults.js";
import {
  findConfiguredProviderModel,
  resolveMergedModelProviderConfig,
} from "../config/model-provider-config.js";
import type { ModelDefinitionConfig } from "../config/types.models.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveListedModelDefaults } from "../plugin-sdk/provider-catalog-live-normalize.internal.js";
import { normalizeOptionalSecretInput } from "../utils/normalize-secret-input.js";
import type { WizardPrompter } from "../wizard/prompts.js";
import { listOpenClawPluginManifestMetadata } from "./manifest-metadata-scan.js";
import { applyAuthProfileConfig } from "./provider-auth-helpers.js";
import type { ProviderNonInteractiveApiKeyResult } from "./provider-auth-types.js";
import {
  discoverOpenAICompatibleLocalModels,
  readOpenAICompatibleContextWindow,
  resolveSelfHostedModelReasoning,
} from "./provider-self-hosted-discovery.js";
import type { ProviderAuthMethodNonInteractiveContext, ProviderAuthResult } from "./types.js";

export {
  SELF_HOSTED_DEFAULT_CONTEXT_WINDOW,
  SELF_HOSTED_DEFAULT_COST,
  SELF_HOSTED_DEFAULT_MAX_TOKENS,
} from "../agents/self-hosted-provider-defaults.js";

export function applyProviderDefaultModel(cfg: OpenClawConfig, modelRef: string): OpenClawConfig {
  const existingModel = cfg.agents?.defaults?.model;
  const fallbacks = typeof existingModel === "object" ? existingModel?.fallbacks : undefined;

  return {
    ...cfg,
    agents: {
      ...cfg.agents,
      defaults: {
        ...cfg.agents?.defaults,
        model: {
          ...(fallbacks ? { fallbacks } : undefined),
          primary: modelRef,
        },
      },
    },
  };
}

type OpenAICompatibleSelfHostedProviderOptions = {
  input?: Array<"text" | "image">;
  reasoning?: boolean;
  contextWindow?: number;
  maxTokens?: number;
};

async function buildOpenAICompatibleSelfHostedProviderConfig(
  params: OpenAICompatibleSelfHostedProviderOptions & {
    cfg: OpenClawConfig;
    providerId: string;
    baseUrl: string;
    providerApiKey: string;
    discoveryApiKey?: string;
    signal?: AbortSignal;
    modelId: string;
  },
): Promise<{ config: OpenClawConfig; modelRef: string; profileId: string }> {
  const provider = resolveMergedModelProviderConfig(params.cfg, params.providerId);
  const model = findConfiguredProviderModel(provider, params.providerId, params.modelId);
  const savedProvider =
    normalizeBaseUrl(provider?.baseUrl) === params.baseUrl ? provider : undefined;
  const savedModel =
    normalizeBaseUrl(model?.baseUrl, provider?.baseUrl) === params.baseUrl ? model : undefined;
  let defaults = resolveOpenAICompatibleModelDefaults(params.modelId);
  let servedWindow: number | undefined;
  if (defaults && !savedModel) {
    const listing = await discoverOpenAICompatibleLocalModels({
      label: params.providerId,
      baseUrl: params.baseUrl,
      rawResult: true,
      discoverRuntimeContext: false,
      apiKey: params.discoveryApiKey,
      signal: params.signal,
      configuredProvider: savedProvider
        ? { config: params.cfg, id: params.providerId, catalogDeclaration: savedProvider }
        : undefined,
    });
    params.signal?.throwIfAborted();
    const row =
      listing.kind === "success"
        ? listing.catalogRows.find((entry) => entry.id === params.modelId)
        : undefined;
    if (row) {
      defaults =
        row.chat === false ? undefined : resolveListedModelDefaults(params.modelId, row.model);
      servedWindow = row.servingTokens ?? readOpenAICompatibleContextWindow(row.model);
    }
  }
  const contextWindow =
    params.contextWindow ??
    savedModel?.contextWindow ??
    servedWindow ??
    SELF_HOSTED_DEFAULT_CONTEXT_WINDOW;
  if ((params.reasoning ?? savedModel?.reasoning) === false) {
    defaults = undefined;
  }
  const configuredModel: ModelDefinitionConfig = {
    ...defaults,
    ...savedModel,
    ...(defaults?.compat && { compat: { ...defaults.compat, ...savedModel?.compat } }),
    ...(defaults?.thinkingLevelMap && {
      thinkingLevelMap: { ...defaults.thinkingLevelMap, ...savedModel?.thinkingLevelMap },
    }),
    id: params.modelId,
    name: savedModel?.name ?? params.modelId,
    reasoning:
      params.reasoning ??
      savedModel?.reasoning ??
      defaults?.reasoning ??
      resolveSelfHostedModelReasoning(params.modelId),
    input: params.input ?? savedModel?.input ?? defaults?.input ?? ["text"],
    cost: savedModel?.cost ?? SELF_HOSTED_DEFAULT_COST,
    contextWindow,
    maxTokens:
      params.maxTokens ?? savedModel?.maxTokens ?? resolveDefaultModelMaxTokens(contextWindow),
  };
  const models = [...(savedProvider?.models ?? [])];
  const modelIndex = models.findIndex((entry) => entry.id === model?.id);
  if (modelIndex === -1) {
    models.push(configuredModel);
  } else {
    models[modelIndex] = configuredModel;
  }
  const modelRef = `${params.providerId}/${params.modelId}`;
  const profileId = `${params.providerId}:default`;
  return {
    config: {
      ...params.cfg,
      models: {
        ...params.cfg.models,
        mode: params.cfg.models?.mode ?? "merge",
        providers: {
          ...params.cfg.models?.providers,
          [params.providerId]: {
            ...savedProvider,
            baseUrl: params.baseUrl,
            api: "openai-completions",
            apiKey: params.providerApiKey,
            models,
          },
        },
      },
    },
    modelRef,
    profileId,
  };
}

type OpenAICompatibleSelfHostedProviderSetupParams = OpenAICompatibleSelfHostedProviderOptions & {
  cfg: OpenClawConfig;
  signal?: AbortSignal;
  prompter: WizardPrompter;
  providerId: string;
  providerLabel: string;
  defaultBaseUrl: string;
  defaultApiKeyEnvVar: string;
  modelPlaceholder: string;
};

export async function promptAndConfigureOpenAICompatibleSelfHostedProviderAuth(
  params: OpenAICompatibleSelfHostedProviderSetupParams,
): Promise<ProviderAuthResult> {
  const configuredBaseUrl =
    resolveMergedModelProviderConfig(params.cfg, params.providerId)?.baseUrl?.trim() ?? "";
  const baseUrlRaw = await params.prompter.text({
    message: `${params.providerLabel} base URL`,
    initialValue: configuredBaseUrl || undefined,
    placeholder: params.defaultBaseUrl,
  });
  const apiKeyRaw = await params.prompter.text({
    message: `${params.providerLabel} API key`,
    placeholder: "sk-... (or any non-empty string)",
    validate: (value) => (value?.trim() ? undefined : "Required"),
    sensitive: true,
  });
  const modelIdRaw = await params.prompter.text({
    message: `${params.providerLabel} model`,
    placeholder: params.modelPlaceholder,
    validate: (value) => (value?.trim() ? undefined : "Required"),
  });

  const baseUrl = normalizeBaseUrl(baseUrlRaw, configuredBaseUrl || params.defaultBaseUrl);
  const apiKey = normalizeStringifiedOptionalString(apiKeyRaw) ?? "";
  const modelId = normalizeStringifiedOptionalString(modelIdRaw) ?? "";
  const credential: AuthProfileCredential = {
    type: "api_key",
    provider: params.providerId,
    key: apiKey,
  };
  const configured = await buildOpenAICompatibleSelfHostedProviderConfig({
    ...params,
    baseUrl,
    discoveryApiKey: apiKey,
    providerApiKey: params.defaultApiKeyEnvVar,
    modelId,
  });

  return {
    profiles: [{ profileId: configured.profileId, credential }],
    configPatch: configured.config,
    defaultModel: configured.modelRef,
  };
}

function isProviderOwnedSyntheticAuthMarker(
  providerId: string,
  resolved: ProviderNonInteractiveApiKeyResult,
): boolean {
  if (
    resolved.source !== "flag" ||
    !isNonSecretApiKeyMarker(resolved.key, { includeEnvVarName: false })
  ) {
    return false;
  }
  const normalizedProvider = normalizeProviderId(providerId);
  const matchesProvider = (provider: string) =>
    normalizeProviderId(provider) === normalizedProvider;
  const normalizedValue = resolved.key.trim();
  return listOpenClawPluginManifestMetadata().some(
    ({ origin, manifest }) =>
      origin === "bundled" &&
      normalizeTrimmedStringList(manifest.providers).some(matchesProvider) &&
      normalizeTrimmedStringList(manifest.syntheticAuthRefs).some(matchesProvider) &&
      (normalizedValue === CUSTOM_LOCAL_AUTH_MARKER ||
        normalizeTrimmedStringList(manifest.nonSecretAuthMarkers).includes(normalizedValue)),
  );
}

export async function configureOpenAICompatibleSelfHostedProviderNonInteractive(
  params: Omit<OpenAICompatibleSelfHostedProviderSetupParams, "cfg" | "prompter"> & {
    ctx: ProviderAuthMethodNonInteractiveContext;
  },
): Promise<OpenClawConfig | null> {
  const baseUrl = normalizeBaseUrl(
    normalizeOptionalSecretInput(params.ctx.opts.customBaseUrl),
    params.defaultBaseUrl,
  );
  const modelId = normalizeOptionalSecretInput(params.ctx.opts.customModelId);
  if (!modelId) {
    params.ctx.runtime.error(
      `Missing --custom-model-id for --auth-choice ${params.ctx.authChoice}.\n` +
        `Pass the ${params.providerLabel} model id to use, for example ${params.modelPlaceholder}.`,
    );
    params.ctx.runtime.exit(1);
    return null;
  }

  const resolved = await params.ctx.resolveApiKey({
    provider: params.providerId,
    flagValue: normalizeOptionalSecretInput(params.ctx.opts.customApiKey),
    flagName: "--custom-api-key",
    envVar: params.defaultApiKeyEnvVar,
    envVarName: params.defaultApiKeyEnvVar,
  });
  if (!resolved) {
    return null;
  }

  const usesSyntheticAuthMarker = isProviderOwnedSyntheticAuthMarker(params.providerId, resolved);
  const storesCredential = !usesSyntheticAuthMarker && resolved.source !== "profile";
  const configured = await buildOpenAICompatibleSelfHostedProviderConfig({
    ...params,
    cfg: params.ctx.config,
    discoveryApiKey:
      resolved.source === "flag" && !usesSyntheticAuthMarker ? resolved.key : undefined,
    baseUrl,
    providerApiKey: params.defaultApiKeyEnvVar,
    modelId,
  });
  if (storesCredential) {
    const credential = params.ctx.toApiKeyCredential({
      provider: params.providerId,
      resolved,
    });
    if (!credential) {
      return null;
    }
    await upsertAuthProfileWithLockOrThrow({
      profileId: configured.profileId,
      credential,
      agentDir: params.ctx.agentDir,
    });
  }

  const withProfile = storesCredential
    ? applyAuthProfileConfig(configured.config, {
        profileId: configured.profileId,
        provider: params.providerId,
        mode: "api_key",
      })
    : configured.config;
  params.ctx.runtime.log(`Default ${params.providerLabel} model: ${modelId}`);
  return applyProviderDefaultModel(withProfile, configured.modelRef);
}
