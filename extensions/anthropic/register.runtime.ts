import {
  createLazyRuntimeMethod,
  createLazyRuntimeModule,
  createLazyRuntimeSurface,
} from "openclaw/plugin-sdk/lazy-runtime";
import type {
  OpenClawPluginApi,
  ProviderAuthContext,
  ProviderResolveDynamicModelContext,
  ProviderNormalizeResolvedModelContext,
  ProviderRuntimeModel,
} from "openclaw/plugin-sdk/plugin-entry";
import {
  buildManifestModelProviderConfig,
  type ProviderCatalogResult,
} from "openclaw/plugin-sdk/provider-catalog-shared";
import { createProviderApiKeyAuthMethod } from "openclaw/plugin-sdk/provider-entry";
import {
  isReleasedAdaptiveClaudeGeneration,
  buildProviderReplayFamilyHooks,
  cloneFirstTemplateModel,
  modelCostsEqual,
  type ProviderPlugin,
  requiresClaudeMandatoryAdaptiveThinking,
  resolveClaudeFable5ModelIdentity,
  resolveClaudeHaiku55ModelIdentity,
  resolveClaudeModelIdentity,
  resolveClaudeMythos5ModelIdentity,
  resolveClaudeOpus5ModelIdentity,
  resolveClaudeSonnet55ModelIdentity,
  resolveClaudeSonnet5ModelIdentity,
  supportsClaude1MContext,
  supportsClaudeNativeMaxEffort,
  supportsClaudeNativeXhighEffort,
} from "openclaw/plugin-sdk/provider-model-shared";
import { normalizeLowercaseStringOrEmpty } from "openclaw/plugin-sdk/string-coerce-runtime";
import { createClaudeCodeVersionRequirement } from "./claude-code-version-requirement.js";
import { buildAnthropicCliBackend } from "./cli-backend.js";
import {
  CLAUDE_CLI_BACKEND_ID,
  CLAUDE_CLI_CANONICAL_DEFAULT_MODEL_REF,
  CLAUDE_CLI_PROFILE_ID,
  CLAUDE_MODEL_ID_ALIASES,
} from "./cli-constants.js";
import { createClaudeCodeVersionProbe } from "./cli-version.js";
import {
  applyAnthropicConfigDefaults,
  normalizeAnthropicProviderConfigForProvider,
} from "./config-defaults.js";
import { resolveFastModeSupport, setLearnedFastModeUnsupported } from "./fast-mode-policy.js";
import { createFastModeUnsupportedModels } from "./fast-mode-unsupported.js";
import { resolveModelProfileClasses } from "./model-profile-policy.js";
import manifest from "./openclaw.plugin.json" with { type: "json" };
import { createAnthropicAuthMethods, createAnthropicProvider } from "./provider-contract-api.js";
import anthropicProviderDiscovery from "./provider-discovery.js";
import { resolveThinkingProfile } from "./provider-policy-api.js";
import {
  createClaudeSessionNodeInvokePolicies,
  registerClaudeSessionDiscovery,
} from "./session-catalog-registration.js";
import { fetchAnthropicUsage, resolveAnthropicUsageAuth } from "./usage.js";

// Registration needs descriptors, not auth persistence or external credential discovery.
const loadAuthRuntime = createLazyRuntimeModule(() => import("./auth.runtime.js"));
const loadStreamRuntime = createLazyRuntimeModule(() => import("./stream-wrappers.js"));
// Static registration must not initialize live catalog transport and policy.
const buildOpenAICompatibleProviderCatalog = createLazyRuntimeMethod(
  createLazyRuntimeModule(() => import("openclaw/plugin-sdk/provider-catalog-live-runtime")),
  (runtime) => runtime.buildOpenAICompatibleProviderCatalog,
);

const PROVIDER_ID = "anthropic";

// Anthropic-native error descriptors stay with the Anthropic provider hook.
function classifyAnthropicFailoverDescriptor(value: string | undefined) {
  switch (value?.trim().toUpperCase()) {
    case "RATE_LIMIT_ERROR":
      return "rate_limit" as const;
    case "API_ERROR":
      return "server_error" as const;
    default:
      return undefined;
  }
}
const ANTHROPIC_1M_CONTEXT_TOKENS = 1_000_000;
const ANTHROPIC_MODERN_MAX_OUTPUT_TOKENS = 128_000;
const ANTHROPIC_4X_TEMPLATE_REPLACEMENTS = Object.entries({
  "claude-opus-4-8": "claude-opus-4-7",
  "claude-opus-4.8": "claude-opus-4.7",
  "claude-opus-4-7": "claude-opus-4-6",
  "claude-opus-4.7": "claude-opus-4.6",
  "claude-opus-4-6": "claude-opus-4-7",
  "claude-opus-4.6": "claude-opus-4-6",
  "claude-sonnet-4-6": "claude-sonnet-4-6",
  "claude-sonnet-4.6": "claude-sonnet-4-6",
});
function buildAnthropicCatalogProvider() {
  return buildManifestModelProviderConfig({
    providerId: PROVIDER_ID,
    catalog: manifest.modelCatalog.providers.anthropic,
  });
}

/**
 * Live discovery replaces the seed catalog with whatever `/v1/models` returns.
 * Anthropic does not publish every model it serves, so replacement alone would
 * hide shipped entries that have no live row. Re-add the manifest models the
 * live response omitted; discovered rows still win on shared ids.
 */
function restoreUnpublishedAnthropicModels(result: ProviderCatalogResult): ProviderCatalogResult {
  if (!result || !("provider" in result)) {
    return result;
  }
  const discovered = result.provider.models ?? [];
  if (discovered.length === 0) {
    return result;
  }
  const discoveredIds = new Set(discovered.map((model) => model.id));
  const unpublished = (buildAnthropicCatalogProvider().models ?? []).filter(
    (model) => !discoveredIds.has(model.id),
  );
  if (unpublished.length === 0) {
    return result;
  }
  // Discovered rows arrive id-sorted; keep the appended tail sorted too so the
  // catalog stays byte-stable for prompt caching.
  return {
    ...result,
    provider: {
      ...result.provider,
      models: [...discovered, ...unpublished.toSorted((a, b) => a.id.localeCompare(b.id))],
    },
  };
}

function resolveAnthropicModelCost(modelId: string) {
  // Snapshots share their dateless model's price; unlisted deployments retain
  // their discovered cost instead of inheriting a different version's pricing.
  const normalized = resolveClaudeModelIdentity({ id: modelId }).replace(/-\d{8}$/, "");
  const id = CLAUDE_MODEL_ID_ALIASES.get(normalized) ?? normalized;
  return manifest.modelCatalog.providers.anthropic.models.find((model) => model.id === id)?.cost
    ? resolveAnthropicManifestModel(id)?.cost
    : undefined;
}

function resolveAnthropic4xForwardCompatModel(
  ctx: ProviderResolveDynamicModelContext,
): ProviderRuntimeModel | undefined {
  const trimmedModelId = ctx.modelId.trim();
  const lower = normalizeLowercaseStringOrEmpty(trimmedModelId);
  if (trimmedModelId !== lower) {
    return undefined;
  }
  const replacement = ANTHROPIC_4X_TEMPLATE_REPLACEMENTS.find(
    ([modelId]) => lower === modelId || lower.startsWith(`${modelId}-`),
  );
  if (!replacement) {
    return undefined;
  }
  const [modelId, templateId] = replacement;
  const family = modelId.startsWith("claude-sonnet-") ? "sonnet" : "opus";
  return cloneFirstTemplateModel({
    providerId: PROVIDER_ID,
    modelId: trimmedModelId,
    templateIds: [
      lower.replace(modelId, templateId),
      `claude-${family}-4-6`,
      `claude-${family}-4.6`,
    ],
    ctx,
    patch:
      normalizeLowercaseStringOrEmpty(ctx.provider) === CLAUDE_CLI_BACKEND_ID
        ? { provider: CLAUDE_CLI_BACKEND_ID }
        : undefined,
  });
}

function resolveAnthropicSnapshotModel(
  ctx: ProviderResolveDynamicModelContext,
): ProviderRuntimeModel | undefined {
  const modelId = ctx.modelId.trim();
  const normalizedModelId = normalizeLowercaseStringOrEmpty(modelId);
  const match = /^(claude-[a-z0-9]+(?:-[a-z0-9]+)*)-\d{8}$/.exec(normalizedModelId);
  if (
    modelId !== normalizedModelId ||
    normalizeLowercaseStringOrEmpty(ctx.provider) !== PROVIDER_ID ||
    !match
  ) {
    return undefined;
  }
  const templateId = match[1]!;
  const captured = cloneFirstTemplateModel({
    providerId: PROVIDER_ID,
    modelId,
    templateIds: [templateId],
    ctx,
  });
  if (captured) {
    return captured;
  }
  const template = resolveAnthropicManifestModel(templateId);
  return template ? { ...template, id: modelId, name: modelId } : undefined;
}

/**
 * Claude ids from a generation newer than anything this plugin encodes. Request
 * shaping is selected by version predicates in `@openclaw/llm-core`, so such an
 * id would otherwise fall through to pre-4.6 shaping — manual `budget_tokens`
 * plus caller sampling params — which current models reject outright.
 */
function isAnthropicUnreleasedGenerationModel(modelId: string): boolean {
  if (matchesAnthropicModernModel(modelId)) {
    return false;
  }
  // Accept either Claude id order; two-digit minors exclude trailing snapshot dates.
  const match =
    /claude-[a-z]+-(\d{1,2})(?:-(\d{1,2}))?(?![0-9])/.exec(modelId) ??
    /claude-(\d{1,2})(?:-(\d{1,2}))?(?![0-9])/.exec(modelId);
  if (!match) {
    return false;
  }
  const major = Number(match[1]);
  // Claude 5.0 is the newest generation whose request contract this plugin encodes.
  return major > 5 || (major === 5 && Number(match[2] ?? 0) > 0);
}

/**
 * Route an unreleased id onto the newest contract we encode, matching family
 * when we recognize it. Stamping `canonicalModelId` is the same seam Bedrock and
 * Mantle use to map a provider-native id onto a canonical Claude contract, so
 * shaping follows without teaching the shared contracts about unknown ids.
 */
function resolveAnthropicUnreleasedCanonicalModelId(modelId: string): string {
  return /(?:^|-)claude-sonnet-/.test(modelId) ? "claude-sonnet-5-5" : "claude-opus-5-5";
}

// Dynamic rows use the manifest as the provider-owned offline contract when a lifecycle registry
// has no template yet. Keeping one normalized index avoids reparsing catalog metadata per run.
let anthropicManifestModelIndex: Map<string, ProviderRuntimeModel> | undefined;

function resolveAnthropicManifestModel(modelId: string): ProviderRuntimeModel | undefined {
  if (!anthropicManifestModelIndex) {
    anthropicManifestModelIndex = new Map();
    const catalog = buildAnthropicCatalogProvider();
    for (const model of catalog.models ?? []) {
      const api = model.api ?? catalog.api;
      const baseUrl = model.baseUrl ?? catalog.baseUrl;
      if (api && baseUrl) {
        anthropicManifestModelIndex.set(model.id, {
          ...model,
          input: model.input.filter(
            (item): item is "text" | "image" => item === "text" || item === "image",
          ),
          provider: PROVIDER_ID,
          api,
          baseUrl,
        });
      }
    }
  }
  return anthropicManifestModelIndex.get(modelId);
}

function buildAnthropicForwardCompatModel(
  ctx: ProviderResolveDynamicModelContext,
): ProviderRuntimeModel | undefined {
  const trimmedModelId = ctx.modelId.trim();
  const lower = normalizeLowercaseStringOrEmpty(trimmedModelId);
  const normalizedProvider = normalizeLowercaseStringOrEmpty(ctx.provider);
  const unreleasedGeneration = isAnthropicUnreleasedGenerationModel(lower);
  if (trimmedModelId !== lower || !(matchesAnthropicModernModel(lower) || unreleasedGeneration)) {
    return undefined;
  }
  if (isAnthropicMandatoryClaude5Model(lower) && normalizedProvider !== PROVIDER_ID) {
    return undefined;
  }
  const provider =
    normalizedProvider === CLAUDE_CLI_BACKEND_ID ? CLAUDE_CLI_BACKEND_ID : PROVIDER_ID;
  // Plugin-resolved Anthropic rows retain manifest capabilities and context-window choices.
  // Registry compat overrides the manifest default.
  const catalogModel = ctx.modelRegistry.find(provider, trimmedModelId);
  const manifestModel =
    provider === PROVIDER_ID ? resolveAnthropicManifestModel(trimmedModelId) : undefined;
  const compat = catalogModel?.compat ?? manifestModel?.compat;
  return {
    id: trimmedModelId,
    name: trimmedModelId,
    provider,
    // These rows are created by the native owner, whose catalog declares one developer.
    family: manifest.modelCatalog.providers.anthropic.family,
    ...(compat ? { compat } : {}),
    ...(manifestModel?.contextWindows
      ? {
          contextWindows: manifestModel.contextWindows,
          contextWindowDefault: manifestModel.contextWindowDefault,
        }
      : {}),
    api: "anthropic-messages",
    baseUrl: "https://api.anthropic.com",
    reasoning: true,
    input: ["text", "image"],
    cost: (provider === PROVIDER_ID ? resolveAnthropicModelCost(trimmedModelId) : undefined) ?? {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    },
    contextWindow: resolveAnthropicFixedContextWindow(provider, trimmedModelId) ?? 200_000,
    maxTokens: isAnthropic128kOutputModel(trimmedModelId)
      ? ANTHROPIC_MODERN_MAX_OUTPUT_TOKENS
      : 64_000,
    ...(unreleasedGeneration
      ? { params: { canonicalModelId: resolveAnthropicUnreleasedCanonicalModelId(lower) } }
      : {}),
  };
}

function isAnthropicMandatoryClaude5Model(modelId: string): boolean {
  return (
    resolveClaudeFable5ModelIdentity({ id: modelId }) !== undefined ||
    resolveClaudeMythos5ModelIdentity({ id: modelId }) !== undefined
  );
}

// Claude 5 models ship 1M context as the model default (no [1m] CLI opt-in).
function isAnthropicExact1MClaude5Model(modelId: string): boolean {
  return (
    isAnthropicMandatoryClaude5Model(modelId) ||
    resolveClaudeHaiku55ModelIdentity({ id: modelId }) !== undefined ||
    resolveClaudeSonnet5ModelIdentity({ id: modelId }) !== undefined ||
    resolveClaudeOpus5ModelIdentity({ id: modelId }) !== undefined
  );
}

function resolveAnthropicFixedContextWindow(provider: string, modelId: string): number | undefined {
  return isAnthropicExact1MClaude5Model(modelId) ||
    (supportsClaude1MContext({ id: modelId }) &&
      (normalizeLowercaseStringOrEmpty(provider) !== CLAUDE_CLI_BACKEND_ID ||
        normalizeLowercaseStringOrEmpty(modelId).endsWith("[1m]")))
    ? ANTHROPIC_1M_CONTEXT_TOKENS
    : undefined;
}

function isAnthropic128kOutputModel(modelId: string): boolean {
  return isAnthropicExact1MClaude5Model(modelId) || supportsClaude1MContext({ id: modelId });
}

function isAnthropicMythosPreviewModel(modelId: string): boolean {
  return /(?:^|-)claude-mythos-preview(?=$|[^a-z0-9])/.test(
    resolveClaudeModelIdentity({ id: modelId }),
  );
}

function supportsAnthropicNativeMaxEffort(modelId: string): boolean {
  return supportsClaudeNativeMaxEffort({ id: modelId }) || isAnthropicMythosPreviewModel(modelId);
}

function hasConfiguredModelOverride(
  config: ProviderNormalizeResolvedModelContext["config"],
  provider: string,
  modelId: string,
  override: "context" | "cost",
): boolean {
  const providers = config?.models?.providers;
  if (!providers) {
    return false;
  }
  const normalizedProvider = normalizeLowercaseStringOrEmpty(provider);
  const normalizedModelId = normalizeLowercaseStringOrEmpty(modelId);
  return Object.entries(providers).some(
    ([providerId, providerConfig]) =>
      normalizeLowercaseStringOrEmpty(providerId) === normalizedProvider &&
      providerConfig.models?.some(
        (model) =>
          normalizeLowercaseStringOrEmpty(model?.id) === normalizedModelId &&
          (override === "cost"
            ? model?.cost !== undefined
            : (model.contextTokens ?? 0) > 0 || (model.contextWindow ?? 0) > 0),
      ),
  );
}

function matchesAnthropicModernModel(modelId: string): boolean {
  return (
    isReleasedAdaptiveClaudeGeneration({ id: modelId }) || isAnthropicMythosPreviewModel(modelId)
  );
}

function normalizeAnthropicResolvedModel(
  ctx: ProviderNormalizeResolvedModelContext,
): ProviderRuntimeModel | undefined {
  const model = ctx.model;
  const contractModelId = resolveClaudeModelIdentity({ id: ctx.modelId, params: model.params });
  const provider = normalizeLowercaseStringOrEmpty(ctx.provider);
  if (isAnthropicMandatoryClaude5Model(contractModelId) && provider !== PROVIDER_ID) {
    return undefined;
  }
  const patch: Partial<ProviderRuntimeModel> = {};
  const exactContextWindow = isAnthropicExact1MClaude5Model(contractModelId);
  if (exactContextWindow && !model.reasoning) {
    patch.reasoning = true;
  }
  const imageRefs = [contractModelId, model.name];
  if (imageRefs.some(matchesAnthropicModernModel)) {
    if (!model.input.includes("image")) {
      patch.input = ["text", "image"];
    }
    const sidePx = imageRefs.some((id) => supportsClaudeNativeXhighEffort({ id })) ? 2576 : 1568;
    patch.mediaInput = {
      ...model.mediaInput,
      image: {
        maxSidePx: sidePx,
        preferredSidePx: sidePx,
        tokenMode: "provider" as const,
        ...model.mediaInput?.image,
      },
    };
  }
  // Catalog defaults must not raise an operator-configured output cap.
  if (
    model.maxTokensSource !== "configured" &&
    isAnthropic128kOutputModel(contractModelId) &&
    !(model.maxTokens >= ANTHROPIC_MODERN_MAX_OUTPUT_TOKENS)
  ) {
    patch.maxTokens = ANTHROPIC_MODERN_MAX_OUTPUT_TOKENS;
  }
  if (supportsAnthropicNativeMaxEffort(contractModelId)) {
    const current = model.thinkingLevelMap;
    const preview = isAnthropicMythosPreviewModel(contractModelId);
    const mandatory = requiresClaudeMandatoryAdaptiveThinking({ id: contractModelId });
    const remapsMinimal =
      mandatory ||
      resolveClaudeSonnet55ModelIdentity({ id: contractModelId }) !== undefined ||
      resolveClaudeHaiku55ModelIdentity({ id: contractModelId }) !== undefined;
    if (
      current?.max === undefined ||
      (!preview &&
        (current?.xhigh === undefined || (remapsMinimal && current?.minimal === undefined)))
    ) {
      patch.thinkingLevelMap = {
        ...(preview
          ? { max: "max" as const }
          : {
              ...(remapsMinimal ? { minimal: "low" as const } : {}),
              xhigh:
                mandatory || supportsClaudeNativeXhighEffort({ id: contractModelId })
                  ? ("xhigh" as const)
                  : null,
              max: "max" as const,
            }),
        ...current,
      };
    }
  }
  const fixedContextWindow = resolveAnthropicFixedContextWindow(ctx.provider, contractModelId);
  if (
    fixedContextWindow !== undefined &&
    !hasConfiguredModelOverride(ctx.config, ctx.provider, ctx.modelId, "context")
  ) {
    const contextWindow = exactContextWindow
      ? fixedContextWindow
      : Math.max(model.contextWindow ?? 0, fixedContextWindow);
    const contextTokens = exactContextWindow
      ? fixedContextWindow
      : Math.max(model.contextTokens ?? fixedContextWindow, fixedContextWindow);
    if (contextWindow !== model.contextWindow || contextTokens !== model.contextTokens) {
      patch.contextWindow = contextWindow;
      patch.contextTokens = contextTokens;
    }
  }
  // Provider catalog defaults must not replace explicit operator pricing.
  const cost = resolveAnthropicModelCost(contractModelId);
  if (
    provider === PROVIDER_ID &&
    !hasConfiguredModelOverride(ctx.config, ctx.provider, ctx.modelId, "cost") &&
    cost &&
    !modelCostsEqual(model.cost, cost)
  ) {
    patch.cost = cost;
  }
  return Object.keys(patch).length > 0 ? { ...model, ...patch } : undefined;
}

export function buildAnthropicProvider(): ProviderPlugin {
  const providerId = "anthropic";
  const defaultAnthropicModel = CLAUDE_CLI_CANONICAL_DEFAULT_MODEL_REF;
  const { cli, setupToken, apiKey: apiKeyMethod } = createAnthropicAuthMethods();
  const apiKeyAuth = createProviderApiKeyAuthMethod({
    providerId,
    methodId: apiKeyMethod.id,
    label: apiKeyMethod.label,
    hint: apiKeyMethod.hint,
    optionKey: "anthropicApiKey",
    flagName: "--anthropic-api-key",
    envVar: "ANTHROPIC_API_KEY",
    promptMessage: "Enter Anthropic API key",
    defaultModel: defaultAnthropicModel,
    expectedProviders: ["anthropic"],
    wizard: apiKeyMethod.wizard,
  });
  return {
    ...createAnthropicProvider(),
    deprecatedProfileIds: [CLAUDE_CLI_PROFILE_ID],
    oauthProfileIdRepairs: [
      {
        legacyProfileId: "anthropic:default",
        promptLabel: "Anthropic",
      },
    ],
    auth: [
      {
        ...cli,
        wizard: {
          ...cli.wizard,
          assistantPriority: -20,
          modelAllowlist: {
            allowedKeys: [CLAUDE_CLI_CANONICAL_DEFAULT_MODEL_REF],
            initialSelections: [CLAUDE_CLI_CANONICAL_DEFAULT_MODEL_REF],
            message: "Claude CLI models",
          },
        },
        run: async (ctx: ProviderAuthContext) =>
          (await loadAuthRuntime()).runAnthropicCliMigration(ctx),
        runNonInteractive: async (ctx) =>
          (await loadAuthRuntime()).runAnthropicCliMigrationNonInteractive({
            config: ctx.config,
            runtime: ctx.runtime,
            agentDir: ctx.agentDir,
          }),
      },
      {
        ...setupToken,
        wizard: { ...setupToken.wizard, assistantPriority: 40 },
        run: async (ctx: ProviderAuthContext) =>
          (await loadAuthRuntime()).runAnthropicSetupTokenAuth(ctx, defaultAnthropicModel),
        validateNonInteractive: async (ctx) =>
          Boolean((await loadAuthRuntime()).validateAnthropicSetupTokenNonInteractive(ctx)),
        runNonInteractive: async (ctx) =>
          (await loadAuthRuntime()).runAnthropicSetupTokenNonInteractive(
            ctx,
            defaultAnthropicModel,
          ),
      },
      {
        ...apiKeyAuth,
        run: async (ctx) => (await loadAuthRuntime()).runAnthropicApiKeyAuth(ctx, apiKeyAuth.run),
      },
    ],
    // A single-provider result is republished under every hook alias, which would
    // list these API rows as `claude-cli/*` too. Claude CLI membership comes
    // from its native initialize menu, not from the Anthropic API catalog.
    catalog: {
      order: "simple",
      run: async (ctx) => {
        const [{ projectAnthropicLiveModels }, { isAnthropicOAuthApiKey }] = await Promise.all([
          import("./live-model-projection.js"),
          import("openclaw/plugin-sdk/provider-stream-shared"),
        ]);
        // OAuth and API-key discovery require mutually exclusive auth headers.
        const buildAuthHeaders = (key: string | undefined): Record<string, string> =>
          !key
            ? {}
            : isAnthropicOAuthApiKey(key)
              ? { authorization: `Bearer ${key}` }
              : { "x-api-key": key };
        const result = restoreUnpublishedAnthropicModels(
          await buildOpenAICompatibleProviderCatalog({
            discoveryMode: "strict",
            ctx,
            providerId,
            buildProvider: buildAnthropicCatalogProvider,
            modelDiscovery: {
              endpointPath: "v1/models",
              buildRequestHeaders: ({ apiKey, discoveryApiKey }) => ({
                "anthropic-version": "2023-06-01",
                ...buildAuthHeaders(discoveryApiKey ?? apiKey),
              }),
              projectRows: projectAnthropicLiveModels,
            },
          }),
        );
        // Keep the discovery outcomes: retention after a later transient failure
        // matches on the profile that last published successfully.
        return result && "provider" in result
          ? {
              providers: { [providerId]: result.provider },
              ...(result.outcomes ? { outcomes: result.outcomes } : {}),
            }
          : result;
      },
    },
    staticCatalog: {
      order: "simple",
      run: async () => ({ providers: { [providerId]: buildAnthropicCatalogProvider() } }),
    },
    normalizeConfig: ({ provider, providerConfig }) =>
      normalizeAnthropicProviderConfigForProvider({ provider, providerConfig }),
    applyConfigDefaults: ({ config, env }) => applyAnthropicConfigDefaults({ config, env }),
    resolveDynamicModel: (ctx) => {
      const model =
        resolveAnthropicSnapshotModel(ctx) ??
        resolveAnthropic4xForwardCompatModel(ctx) ??
        buildAnthropicForwardCompatModel(ctx);
      if (!model) {
        return undefined;
      }
      return (
        normalizeAnthropicResolvedModel({
          config: ctx.config,
          provider: ctx.provider,
          modelId: ctx.modelId,
          model,
        }) ?? model
      );
    },
    normalizeResolvedModel: normalizeAnthropicResolvedModel,
    prepareSyntheticAuth: anthropicProviderDiscovery.prepareSyntheticAuth,
    ...buildProviderReplayFamilyHooks({ family: "native-anthropic-by-model" }),
    isModernModelRef: ({ provider, modelId }) =>
      matchesAnthropicModernModel(modelId) &&
      (!isAnthropicMandatoryClaude5Model(modelId) ||
        normalizeLowercaseStringOrEmpty(provider) === PROVIDER_ID),
    resolveReasoningOutputMode: () => "native",
    // Funding refusals arrive as HTTP 429 rate_limit_error; only error.details.error_code tells them apart.
    classifyFailoverReason: ({ code, errorType, errorMessage }) =>
      /"error_code"\s*:\s*"credits_required"/.test(errorMessage)
        ? "billing"
        : (classifyAnthropicFailoverDescriptor(errorType) ??
          classifyAnthropicFailoverDescriptor(code)),
    resolveThinkingProfile,
    resolveModelProfileClasses,
    wrapStreamFn: (ctx) => {
      const loadStream = createLazyRuntimeSurface(loadStreamRuntime, (runtime) =>
        runtime.wrapAnthropicProviderStream(ctx),
      );
      return async (...args) => (await loadStream())(...args);
    },
    resolveFastModeSupport,
    resolveUsageAuth: resolveAnthropicUsageAuth,
    fetchUsageSnapshot: fetchAnthropicUsage,
    isCacheTtlEligible: () => true,
    buildAuthDoctorHint: async (ctx) =>
      (await loadAuthRuntime()).buildAnthropicAuthDoctorHint({
        config: ctx.config,
        store: ctx.store,
        profileId: ctx.profileId,
      }),
  };
}

export function registerAnthropicPlugin(api: OpenClawPluginApi): void {
  const version = createClaudeCodeVersionProbe(api);
  const identity = createClaudeCodeVersionRequirement({
    openStore: () =>
      api.runtime.state.openKeyedStoreV2({ namespace: "claude-code-version", maxEntries: 1 }),
    resolveInstalledVersion: version.resolveVersion,
    warn: (message) => api.logger.warn?.(message),
  });
  api.registerCliBackend(buildAnthropicCliBackend(version));
  const fastModeUnsupported = createFastModeUnsupportedModels({
    openStore: () =>
      api.runtime.state.openKeyedStoreV2({ namespace: "fast-mode-unsupported", maxEntries: 256 }),
    warn: (message) => api.logger.warn?.(message),
  });
  setLearnedFastModeUnsupported(fastModeUnsupported);
  api.registerProvider({
    ...buildAnthropicProvider(),
    wrapStreamFn: (ctx) => {
      const loadStream = createLazyRuntimeSurface(loadStreamRuntime, (runtime) =>
        runtime.createAnthropicClaudeCodeIdentityWrapper(
          runtime.wrapAnthropicProviderStream(ctx),
          identity,
        ),
      );
      // Stored "no fast mode" answers must be loaded before the fast-mode plan runs.
      return async (...args) => {
        const stream = await loadStream();
        if (args[0].provider === PROVIDER_ID) {
          // A later load, such as a prepared model runtime, may have installed its record and
          // been retired since; the registration serving this request reinstalls its own.
          setLearnedFastModeUnsupported(fastModeUnsupported);
          await fastModeUnsupported.ready();
        }
        return stream(...args);
      };
    },
    wrapSimpleCompletionStreamFn: (ctx) => {
      const loadStream = createLazyRuntimeSurface(loadStreamRuntime, (runtime) =>
        runtime.createAnthropicClaudeCodeIdentityWrapper(ctx.streamFn, identity, ctx.sourceApi),
      );
      return async (...args) => (await loadStream())(...args);
    },
  });
  api.registerMediaUnderstandingProvider({
    id: "anthropic",
    capabilities: ["image"],
    defaultModels: { image: "claude-opus-5-5" },
    autoPriority: { image: 20 },
    nativeDocumentInputs: ["pdf"],
    describeImage: undefined,
    describeImages: undefined,
  });
  registerClaudeSessionDiscovery(api);
  for (const policy of createClaudeSessionNodeInvokePolicies()) {
    api.registerNodeInvokePolicy(policy);
  }
}
