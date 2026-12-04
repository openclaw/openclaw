import { normalizeModelCostConfig } from "@openclaw/llm-core";
import {
  findNormalizedProviderValue,
  normalizeProviderId,
} from "@openclaw/model-catalog-core/provider-id";
import { normalizeOptionalLowercaseString } from "../../packages/normalization-core/src/string-coerce.js";
import { listProfilesForProvider } from "../agents/auth-profiles/profile-list.js";
import { getPreparedRuntimeAuthProfileStoreSnapshotCore } from "../agents/auth-profiles/runtime-snapshots.js";
import { resolveLegacyInheritedAuthDir } from "../agents/legacy-inherited-auth-dir.js";
import { resolveEnvApiKey } from "../agents/model-auth-env.js";
import { normalizeModelCompat } from "../plugins/provider-model-compat.js";
import {
  buildFamilyForwardCompatModel,
  buildFirstTemplateModel,
} from "../plugins/provider-model-construction.js";
import {
  buildAnthropicReplayPolicyForModel,
  buildGoogleGeminiReplayPolicy,
  buildHybridAnthropicOrOpenAIReplayPolicy,
  buildNativeAnthropicReplayPolicyForModel,
  buildOpenAICompatibleReplayPolicy,
  buildPassthroughGeminiSanitizingReplayPolicy,
  buildStrictAnthropicReplayPolicy,
  resolveTaggedReasoningOutputMode,
  sanitizeGoogleGeminiReplayHistory,
  sanitizeGoogleGeminiReplayHistoryAsync,
} from "../plugins/provider-replay-helpers.js";
import type { ProviderRuntimeModel as ConstructedProviderRuntimeModel } from "../plugins/provider-runtime-model.types.js";
import type { ProviderBuildUnknownModelHintContext, ProviderPlugin } from "../plugins/types.js";
import { definePluginEntry } from "./plugin-entry.js";
import type { ProviderReplayPolicyContext, ProviderRuntimeModel } from "./plugin-entry.js";

/** Native xAI tool wire policy, shared with explicitly selected proxy routes. */
export const XAI_TOOL_MODEL_COMPAT = {
  toolSchemaProfile: "xai",
  unsupportedToolSchemaKeywords: ["minContains", "maxContains"],
  toolCallArgumentsEncoding: "html-entities" as const,
};

export { matchesExactOrPrefix } from "../plugins/provider-model-id-match.js";

// Shared by native Mistral and gateways serving its Chat Completions protocol.
export const MISTRAL_MODEL_TRANSPORT_PATCH = {
  supportsStore: false,
  supportsPromptCacheKey: true,
  supportsLongCacheRetention: false,
  maxTokensField: "max_tokens",
} as const;

// Cold catalog completion consumes these results without runner normalization.
// Keep its constructed-model contract separate from policy-free metadata construction.
export function cloneFirstTemplateModel(
  params: Parameters<typeof buildFirstTemplateModel>[0],
): ConstructedProviderRuntimeModel | undefined {
  return buildFirstTemplateModel(params, normalizeModelCompat);
}

export function resolveFamilyForwardCompatModel(
  params: Parameters<typeof buildFamilyForwardCompatModel>[0],
): ConstructedProviderRuntimeModel | undefined {
  return buildFamilyForwardCompatModel(params, normalizeModelCompat);
}

export { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
export {
  normalizeAntigravityPreviewModelId,
  normalizeGooglePreviewModelId,
} from "@openclaw/model-catalog-core/provider-model-id-normalize";

/** Only blame missing registration auth when the self-hosted provider has no auth/config evidence. */
export function buildSelfHostedProviderAuthHint(
  ctx: ProviderBuildUnknownModelHintContext,
  missingAuthHint: string,
): string | undefined {
  if (
    findNormalizedProviderValue(ctx.config?.models?.providers, ctx.provider) ||
    resolveEnvApiKey(ctx.provider, ctx.env, {
      config: ctx.config,
      workspaceDir: ctx.workspaceDir,
    }) ||
    Object.values(ctx.config?.auth?.profiles ?? {}).some(
      (profile) => normalizeProviderId(profile.provider) === normalizeProviderId(ctx.provider),
    )
  ) {
    return undefined;
  }
  // Model resolution already prepares auth. Do not reopen storage or discover models on a miss.
  const store = getPreparedRuntimeAuthProfileStoreSnapshotCore(
    ctx.agentDir,
    resolveLegacyInheritedAuthDir(ctx.config ?? {}, ctx.env),
    ctx.env,
  );
  return store && listProfilesForProvider(store, ctx.provider).length > 0
    ? undefined
    : missingAuthHint;
}

type SelfHostedOpenAICompatibleProviderOverrides = Partial<
  Omit<ProviderPlugin, "id" | "label" | "docsPath" | "envVars" | "auth" | "catalog" | "wizard">
>;

export type SelfHostedOpenAICompatibleProviderOptions = {
  id: string;
  label: string;
  hint: string;
  groupHint: string;
  defaultBaseUrl: string;
  apiKeyEnvVar: string;
  modelPlaceholder: string;
  overrides?: SelfHostedOpenAICompatibleProviderOverrides;
};

/** Defines the canonical setup, discovery, and wizard flow for one self-hosted OpenAI endpoint. */
export function defineSelfHostedOpenAICompatibleProvider(
  options: SelfHostedOpenAICompatibleProviderOptions,
): ReturnType<typeof definePluginEntry> {
  // Provider entries load during plugin discovery; setup/wizard code stays lazy until used.
  const loadProviderSetup = async () => await import("./provider-setup.js");
  // Catalog discovery runs under a deadline; keep setup and auth-write code out of its import.
  const loadDiscovery = async () => await import("../plugins/provider-self-hosted-discovery.js");
  return definePluginEntry({
    id: options.id,
    name: `${options.label} Provider`,
    description: `Bundled ${options.label} provider plugin`,
    register(api) {
      api.registerProvider({
        ...options.overrides,
        id: options.id,
        label: options.label,
        docsPath: `/providers/${options.id}`,
        envVars: [options.apiKeyEnvVar],
        auth: [
          {
            id: "custom",
            label: options.label,
            hint: options.hint,
            kind: "custom",
            run: async (ctx) => {
              const setup = await loadProviderSetup();
              return await setup.promptAndConfigureOpenAICompatibleSelfHostedProviderAuth({
                cfg: ctx.config,
                prompter: ctx.prompter,
                providerId: options.id,
                providerLabel: options.label,
                defaultBaseUrl: options.defaultBaseUrl,
                defaultApiKeyEnvVar: options.apiKeyEnvVar,
                modelPlaceholder: options.modelPlaceholder,
              });
            },
            runNonInteractive: async (ctx) => {
              const setup = await loadProviderSetup();
              return await setup.configureOpenAICompatibleSelfHostedProviderNonInteractive({
                ctx,
                providerId: options.id,
                providerLabel: options.label,
                defaultBaseUrl: options.defaultBaseUrl,
                defaultApiKeyEnvVar: options.apiKeyEnvVar,
                modelPlaceholder: options.modelPlaceholder,
              });
            },
          },
        ],
        catalog: {
          order: "late",
          run: async (ctx) => {
            const discovery = await loadDiscovery();
            return await discovery.discoverOpenAICompatibleSelfHostedProvider({
              ctx,
              providerId: options.id,
              buildProvider: async (params) => {
                const baseUrl = (params?.baseUrl?.trim() || options.defaultBaseUrl).replace(
                  /\/+$/,
                  "",
                );
                const models = await discovery.discoverOpenAICompatibleLocalModels({
                  baseUrl,
                  apiKey: params?.apiKey,
                  label: options.label,
                  discoverRuntimeContext: false,
                });
                return { baseUrl, api: "openai-completions", models };
              },
            });
          },
        },
        wizard: {
          setup: {
            choiceId: options.id,
            choiceLabel: options.label,
            choiceHint: options.hint,
            groupId: options.id,
            groupLabel: options.label,
            groupHint: options.groupHint,
            methodId: "custom",
          },
          modelPicker: {
            label: `${options.label} (custom)`,
            hint: `Enter ${options.label} URL + API key + model`,
            methodId: "custom",
          },
        },
      });
    },
  });
}

export type {
  ModelApi,
  ModelProviderDeclarationConfig as ModelProviderConfig,
} from "../config/types.models.js";
export {
  bindsClaudeThinkingPrefix,
  isReleasedAdaptiveClaudeGeneration,
  resolveClaudeFable5ModelIdentity,
  resolveClaudeHaiku55ModelIdentity,
  resolveClaudeModelIdentity,
  resolveClaudeMythos5ModelIdentity,
  resolveClaudeNativeThinkingLevelMap,
  resolveClaudeOpus5ModelIdentity,
  resolveClaudeSonnet5ModelIdentity,
  resolveClaudeSonnet55ModelIdentity,
  requiresClaudeDefaultSampling,
  requiresClaudeMandatoryAdaptiveThinking,
  supportsClaude1MContext,
  supportsClaudeAdaptiveThinking,
  supportsClaudeFastMode,
  supportsClaudeNativeMaxEffort,
  supportsClaudeNativeXhighEffort,
} from "@openclaw/llm-core";
export type {
  UnifiedModelCatalogEntry,
  UnifiedModelCatalogKind,
  UnifiedModelCatalogSource,
} from "@openclaw/model-catalog-core/model-catalog-types";
export { isCloudModelRef } from "@openclaw/model-catalog-core/model-catalog-refs";
export { parseModelRef } from "../agents/model-selection-normalize.js";
export type { BedrockDiscoveryConfig, ModelDefinitionConfig } from "../config/types.models.js";
export type { ModelCompatConfig } from "../config/zod-schema.model-compat.js";
export type {
  ProviderEndpointClass,
  ProviderEndpointResolution,
} from "../agents/provider-attribution.js";
export type {
  ProviderPlugin,
  UnifiedModelCatalogProviderContext,
  UnifiedModelCatalogProviderPlugin,
} from "../plugins/types.js";

export {
  DEFAULT_CONTEXT_TOKENS,
  DEFAULT_MODEL_MAX_TOKENS,
  resolveDefaultModelMaxTokens,
} from "../agents/defaults.js";
export {
  GPT5_BEHAVIOR_CONTRACT,
  GPT5_FRIENDLY_CHAT_PROMPT_OVERLAY,
  isGpt5ModelId,
  normalizeGpt5PromptOverlayMode,
  resolveGpt5PromptOverlayMode,
  resolveGpt5SystemPromptContribution,
  type Gpt5PromptOverlayMode,
} from "../agents/gpt5-prompt-overlay.js";
export { resolveProviderEndpoint } from "../agents/provider-attribution.js";
export {
  applyModelCompatPatch,
  hasToolSchemaProfile,
  normalizeModelCompat,
  resolveUnsupportedToolSchemaKeywords,
  resolveToolCallArgumentsEncoding,
} from "../plugins/provider-model-compat.js";
export {
  buildAnthropicReplayPolicyForModel,
  buildGoogleGeminiReplayPolicy,
  buildHybridAnthropicOrOpenAIReplayPolicy,
  buildNativeAnthropicReplayPolicyForModel,
  buildOpenAICompatibleReplayPolicy,
  buildPassthroughGeminiSanitizingReplayPolicy,
  resolveTaggedReasoningOutputMode,
  sanitizeGoogleGeminiReplayHistory,
  sanitizeGoogleGeminiReplayHistoryAsync,
  buildStrictAnthropicReplayPolicy,
};

/** Compare canonical rates and tiers; display-only models may omit cost metadata. */
export function modelCostsEqual(
  current: ProviderRuntimeModel["cost"] | undefined,
  expected: ProviderRuntimeModel["cost"],
): boolean {
  return (
    current !== undefined &&
    JSON.stringify(normalizeModelCostConfig(current)) ===
      JSON.stringify(normalizeModelCostConfig(expected))
  );
}

const LOCAL_MODEL_FAMILY_PREFERENCES = [
  // Gemma 4 leads: live bench of the system-agent contract (planner JSON +
  // openclaw tool calls) scored gemma4:e4b well above qwen3.5:4b on approval
  // follow-through and structured-command accuracy at ~2.5x lower latency.
  /gemma[-_.]?4(?!\d)/,
  /qwen[-_.]?3[._]5(?!\d)/,
  /qwen[-_.]?3(?!\d)/,
  /gpt[-_.]?oss/,
  /gemma[-_.]?3(?!\d)/,
  /llama[-_.]?4(?!\d)/,
  /llama[-_.]?3(?!\d)/,
  /phi[-_.]?4(?!\d)/,
  /mistral/,
  /deepseek/,
] as const;
const LOCAL_MODEL_SPECIALIST_PATTERN = /embed|rerank|whisper|-vl\b|vision|omni|guard/;

/**
 * Setup-assistant preference for agentic tool-calling quality in current BFCL-class results.
 * Heuristic contract; safe to retune as local model families improve.
 */
export function selectPreferredLocalModelId(modelIds: readonly string[]): string | undefined {
  const familyCount = LOCAL_MODEL_FAMILY_PREFERENCES.length;
  let preferred: string | undefined;
  let preferredRank = Number.POSITIVE_INFINITY;

  for (const rawId of modelIds) {
    const id = rawId.trim();
    if (!id) {
      continue;
    }
    const normalized = id.toLowerCase();
    const familyRank = LOCAL_MODEL_FAMILY_PREFERENCES.findIndex((pattern) =>
      pattern.test(normalized),
    );
    // Rank buckets, best to worst: known family (0..N-1), known-family coder
    // (N..2N-1), unknown chat (2N), unknown coder (2N+1), specialist (3N).
    // Strict `<` below keeps the caller's original order within a bucket.
    const rank = LOCAL_MODEL_SPECIALIST_PATTERN.test(normalized)
      ? familyCount * 3
      : familyRank >= 0
        ? familyRank + (normalized.includes("coder") ? familyCount : 0)
        : familyCount * 2 + (normalized.includes("coder") ? 1 : 0);
    if (rank < preferredRank) {
      preferred = id;
      preferredRank = rank;
    }
  }

  return preferred;
}
export {
  createMoonshotThinkingWrapper,
  resolveMoonshotThinkingType,
} from "../llm/providers/stream-wrappers/moonshot-thinking.js";

export {
  isClaudeAdaptiveThinkingDefaultModelId,
  resolveClaudeThinkingProfile,
} from "../plugins/provider-claude-thinking.js";

/** @deprecated Proxy provider-owned model helper; do not use from third-party plugins. */
export function isProxyReasoningUnsupportedModelHint(
  /** Model id that may include a provider prefix such as `x-ai/model`. */
  modelId: string,
): boolean {
  return normalizeOptionalLowercaseString(modelId)?.startsWith("x-ai/") ?? false;
}

/**
 * Shared replay-policy families reused by provider plugins with matching transcript semantics.
 */
export type ProviderReplayFamily =
  | "mistral"
  | "openai-compatible"
  | "anthropic-by-model"
  | "native-anthropic-by-model"
  | "google-gemini"
  | "passthrough-gemini"
  | "hybrid-anthropic-openai";

type ProviderReplayFamilyHooks = Pick<
  ProviderPlugin,
  | "buildReplayPolicy"
  | "sanitizeReplayHistory"
  | "sanitizeReplayHistoryAsync"
  | "resolveReasoningOutputMode"
>;

type BuildProviderReplayFamilyHooksOptions =
  | { family: "mistral" }
  | {
      /** OpenAI-compatible transcript family using OpenAI-style tool calls. */
      family: "openai-compatible";
      /** Whether replay policy should rewrite tool call ids for provider compatibility. */
      sanitizeToolCallIds?: boolean;
      /** Optional output style for repeated tool call ids. */
      duplicateToolCallIdStyle?: "openai";
      /** Whether replay policy should strip reasoning blocks from history. */
      dropReasoningFromHistory?: boolean;
    }
  | {
      /** Anthropic-style transcript policy selected by Claude model id. */
      family: "anthropic-by-model";
    }
  | {
      /** Native Anthropic transcript policy preserving Anthropic ids/signatures. */
      family: "native-anthropic-by-model";
    }
  | {
      /** Google Gemini transcript policy with Gemini replay sanitation hooks. */
      family: "google-gemini";
    }
  | {
      /** OpenAI-compatible transport carrying Gemini-style thought signatures. */
      family: "passthrough-gemini";
    }
  | {
      /** Family that switches between Anthropic and OpenAI-compatible replay by request context. */
      family: "hybrid-anthropic-openai";
      /** Ignored: Anthropic-model replay keeps stored thinking; the API strips what a model does not read. */
      anthropicModelDropThinkingBlocks?: boolean;
    };

/**
 * Builds provider replay hooks for a known transcript/reasoning compatibility family.
 */
export function buildProviderReplayFamilyHooks(
  options: BuildProviderReplayFamilyHooksOptions,
): ProviderReplayFamilyHooks {
  switch (options.family) {
    case "mistral":
      return {
        buildReplayPolicy: () => ({ sanitizeToolCallIds: true, toolCallIdMode: "strict9" }),
      };
    case "openai-compatible": {
      const policyOptions = {
        sanitizeToolCallIds: options.sanitizeToolCallIds,
        duplicateToolCallIdStyle: options.duplicateToolCallIdStyle,
        dropReasoningFromHistory: options.dropReasoningFromHistory,
      };
      return {
        buildReplayPolicy: (ctx: ProviderReplayPolicyContext) =>
          buildOpenAICompatibleReplayPolicy(ctx.modelApi, {
            ...policyOptions,
            modelId: ctx.modelId,
          }),
      };
    }
    case "anthropic-by-model":
    case "native-anthropic-by-model": {
      const buildPolicy =
        options.family === "native-anthropic-by-model"
          ? buildNativeAnthropicReplayPolicyForModel
          : buildAnthropicReplayPolicyForModel;
      return {
        buildReplayPolicy: ({
          modelId,
          model,
          inHistorySystemUpdates,
        }: ProviderReplayPolicyContext) => buildPolicy(modelId, model, inHistorySystemUpdates),
      };
    }
    case "google-gemini":
      return {
        buildReplayPolicy: buildGoogleGeminiReplayPolicy,
        // Retained adapter for third-party callers of the legacy family hook.
        sanitizeReplayHistory: sanitizeGoogleGeminiReplayHistory,
        sanitizeReplayHistoryAsync: sanitizeGoogleGeminiReplayHistoryAsync,
        resolveReasoningOutputMode: resolveTaggedReasoningOutputMode,
      };
    case "passthrough-gemini":
      return {
        buildReplayPolicy: ({ modelId }: ProviderReplayPolicyContext) =>
          buildPassthroughGeminiSanitizingReplayPolicy(modelId),
      };
    case "hybrid-anthropic-openai":
      return {
        buildReplayPolicy: (ctx: ProviderReplayPolicyContext) =>
          buildHybridAnthropicOrOpenAIReplayPolicy(ctx, {
            anthropicModelDropThinkingBlocks: options.anthropicModelDropThinkingBlocks,
          }),
      };
  }
  throw new Error("Unsupported provider replay family");
}

/** @deprecated Anthropic provider-owned replay hook shortcut; use local provider hooks instead. */
export const NATIVE_ANTHROPIC_REPLAY_HOOKS = buildProviderReplayFamilyHooks({
  family: "native-anthropic-by-model",
});

/** @deprecated Google provider-owned replay hook shortcut; use local provider hooks instead. */
export const PASSTHROUGH_GEMINI_REPLAY_HOOKS = buildProviderReplayFamilyHooks({
  family: "passthrough-gemini",
});
