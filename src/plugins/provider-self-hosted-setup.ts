import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { normalizeStringifiedOptionalString } from "@openclaw/normalization-core/string-coerce";
import { normalizeTrimmedStringList } from "@openclaw/normalization-core/string-normalization";
import type { AuthProfileCredential } from "../agents/auth-profiles/types.js";
import { upsertAuthProfileWithLockOrThrow } from "../agents/auth-profiles/upsert-with-lock.js";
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
import type { ModelDefinitionConfig, ModelProviderConfig } from "../config/types.models.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { buildOpenAICompatibleLiveModels } from "../plugin-sdk/provider-catalog-live-runtime.js";
import { normalizeOptionalSecretInput } from "../utils/normalize-secret-input.js";
import { t } from "../wizard/i18n/index.js";
import type { WizardPrompter } from "../wizard/prompts.js";
import { listOpenClawPluginManifestMetadata } from "./manifest-metadata-scan.js";
import { applyAuthProfileConfig } from "./provider-auth-helpers.js";
import type { ProviderNonInteractiveApiKeyResult } from "./provider-auth-types.js";
import {
  discoverOpenAICompatibleLocalModels,
  isSelfHostedReasoningModelId,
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

function buildOpenAICompatibleSelfHostedProviderConfig(
  params: OpenAICompatibleSelfHostedProviderOptions & {
    cfg: OpenClawConfig;
    providerId: string;
    baseUrl: string;
    providerApiKey: string;
    /**
     * Interactive setup redeclares the endpoint's auth: true writes keyless `auth: "none"`,
     * false clears a previous keyless mode. Undefined keeps any authored mode.
     */
    noAuth?: boolean;
    modelId: string;
  },
): { config: OpenClawConfig; modelRef: string; profileId: string } {
  const provider = resolveMergedModelProviderConfig(params.cfg, params.providerId);
  const model = findConfiguredProviderModel(provider, params.providerId, params.modelId);
  // Settings belong to the endpoint for which they were authored.
  const savedProvider =
    normalizeBaseUrl(provider?.baseUrl) === params.baseUrl ? provider : undefined;
  const savedModel =
    normalizeBaseUrl(model?.baseUrl, provider?.baseUrl) === params.baseUrl ? model : undefined;
  const contextWindow =
    params.contextWindow ?? savedModel?.contextWindow ?? SELF_HOSTED_DEFAULT_CONTEXT_WINDOW;
  const configuredModel: ModelDefinitionConfig = {
    ...savedModel,
    id: params.modelId,
    name: savedModel?.name ?? params.modelId,
    reasoning:
      params.reasoning ?? savedModel?.reasoning ?? isSelfHostedReasoningModelId(params.modelId),
    input: params.input ?? savedModel?.input ?? ["text"],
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
            // Undefined deletes the field when the Gateway merges this patch into its config.
            ...(params.noAuth
              ? { apiKey: undefined, auth: "none" as const }
              : {
                  apiKey: params.providerApiKey,
                  ...(params.noAuth === false ? { auth: undefined } : {}),
                }),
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
  prompter: WizardPrompter;
  providerId: string;
  providerLabel: string;
  defaultBaseUrl: string;
  defaultApiKeyEnvVar: string;
  modelPlaceholder: string;
};

/**
 * Likely-chat model IDs the endpoint lists at GET <baseUrl>/models; undefined when none
 * could be listed.
 */
async function discoverSelfHostedModelIds(params: {
  baseUrl: string;
  apiKey: string;
  label: string;
  /**
   * Saved provider whose base URL matches the entered endpoint; capability verdicts
   * belong to the endpoint that authored them.
   */
  savedProvider: ModelProviderConfig | undefined;
}): Promise<string[] | undefined> {
  try {
    const result = await discoverOpenAICompatibleLocalModels({
      baseUrl: params.baseUrl,
      apiKey: params.apiKey || undefined,
      label: params.label,
      rawResult: true,
      discoverRuntimeContext: false,
    });
    if (result.kind !== "success") {
      return undefined;
    }
    // The shared projection decides chat support from each row's own evidence; setup offers
    // likely chat only. Non-chat rows and manual entry stay reachable for other model kinds.
    const models = buildOpenAICompatibleLiveModels(
      result.rows.map(({ model }) => model),
      {
        ...params.savedProvider,
        baseUrl: params.baseUrl,
        models: params.savedProvider?.models ?? [],
      },
    ).filter(
      (model) => model.inference?.chat !== false && model.inference?.chatEvidence !== "unlikely",
    );
    const ids = [...new Set(models.map(({ id }) => id))];
    return ids.length > 0 ? ids : undefined;
  } catch {
    return undefined;
  }
}

export async function promptAndConfigureOpenAICompatibleSelfHostedProviderAuth(
  params: OpenAICompatibleSelfHostedProviderSetupParams,
): Promise<ProviderAuthResult> {
  const savedProvider = resolveMergedModelProviderConfig(params.cfg, params.providerId);
  const configuredBaseUrl = savedProvider?.baseUrl?.trim() ?? "";
  const baseUrlRaw = await params.prompter.text({
    message: `${params.providerLabel} base URL`,
    // Prefilling the default makes typed input append to it. Hint it instead, and
    // prefill only a stored URL the operator may want to edit.
    initialValue: configuredBaseUrl || undefined,
    placeholder: params.defaultBaseUrl,
  });
  const apiKeyRaw = await params.prompter.text({
    message: `${params.providerLabel} API key`,
    placeholder: "Leave blank if the server does not require a key",
    sensitive: true,
  });
  const baseUrl = normalizeBaseUrl(baseUrlRaw, configuredBaseUrl || params.defaultBaseUrl);
  const apiKey = normalizeStringifiedOptionalString(apiKeyRaw) ?? "";
  const discoveredModelIds = await discoverSelfHostedModelIds({
    baseUrl,
    apiKey,
    label: params.providerLabel,
    savedProvider: normalizeBaseUrl(savedProvider?.baseUrl) === baseUrl ? savedProvider : undefined,
  });
  let modelId = "";
  if (discoveredModelIds) {
    const selected = await params.prompter.select({
      message: `${params.providerLabel} model`,
      options: [
        ...discoveredModelIds.map((id) => ({ value: id, label: id })),
        { value: "", label: t("wizard.customProvider.modelIdManual") },
      ],
    });
    modelId = normalizeStringifiedOptionalString(selected) ?? "";
  }
  if (!modelId) {
    const modelIdRaw = await params.prompter.text({
      message: `${params.providerLabel} model`,
      placeholder: params.modelPlaceholder,
      validate: (value) => (value?.trim() ? undefined : "Required"),
    });
    modelId = normalizeStringifiedOptionalString(modelIdRaw) ?? "";
  }
  const configured = buildOpenAICompatibleSelfHostedProviderConfig({
    ...params,
    baseUrl,
    providerApiKey: params.defaultApiKeyEnvVar,
    noAuth: !apiKey,
    modelId,
  });
  if (!apiKey) {
    // A keyless server has no credential to store; auth: "none" is the Gateway's keyless contract.
    return { profiles: [], configPatch: configured.config, defaultModel: configured.modelRef };
  }
  const credential: AuthProfileCredential = {
    type: "api_key",
    provider: params.providerId,
    key: apiKey,
  };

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
  // A marker is only a keyless capability when its provider's own plugin declares it.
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
  const configured = buildOpenAICompatibleSelfHostedProviderConfig({
    ...params,
    cfg: params.ctx.config,
    baseUrl,
    providerApiKey: params.defaultApiKeyEnvVar,
    modelId,
  });
  // Existing profiles own their credentials; recognized synthetic markers are
  // keyless capabilities. Neither should be serialized into a new auth profile.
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
