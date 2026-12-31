import type { TransportStream } from "@openclaw/ai/transports";
import type { AgentMessage, StreamFn } from "../../packages/agent-core/src/types.js";
import type { AuthProfileCredential, OAuthCredential } from "../agents/auth-profiles/types.js";
import type { ProviderFailoverReason } from "../agents/failover/signal.js";
import type { ModelCatalogEntry } from "../agents/model-catalog.types.js";
import type { ProviderModelProfilePolicy } from "../agents/model-profile.types.js";
import type { ProviderSystemPromptContribution } from "../agents/system-prompt-contribution.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import type { ModelProviderConfig } from "../config/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { ProviderUsageSnapshot } from "../infra/provider-usage.types.js";
import type {
  OAuthCredentials as SessionOAuthCredentials,
  OAuthLoginCallbacks,
} from "../llm/utils/oauth/types.js";
import type { ProviderFastModePolicyContext } from "../plugin-sdk/provider-model-types.js";
import type { PluginTextTransforms } from "./cli-backend.types.js";
import type {
  ProviderAuthMethod,
  ProviderDeferSyntheticProfileAuthContext,
  ProviderModelSelectedContext,
  ProviderOAuthProfileIdRepair,
  ProviderPluginWizard,
  ProviderSystemPromptContributionContext,
  ProviderTransformSystemPromptContext,
} from "./provider-authentication.types.js";
import type {
  ProviderPluginCatalog,
  ProviderBuiltInModelSuppressionContext,
  ProviderBuiltInModelSuppressionResult,
  ProviderModernModelPolicyContext,
  ProviderAugmentModelCatalogContext,
} from "./provider-catalog.types.js";
import type {
  ProviderApplyConfigDefaultsContext,
  ProviderNormalizeConfigContext,
  ProviderResolveConfigApiKeyContext,
} from "./provider-config-context.types.js";
import type {
  ProviderExternalAuthProfile,
  ProviderResolveExternalAuthProfilesContext,
  ProviderResolveSyntheticAuthContext,
  ProviderSyntheticAuthResult,
} from "./provider-external-auth.types.js";
import type {
  ProviderReasoningOutputMode,
  ProviderReplayPolicy,
  ProviderReplayPolicyContext,
  ProviderSanitizeReplayHistoryContext,
  ProviderSanitizeReplayHistoryContextV2,
  ProviderValidateReplayTurnsContext,
  ProviderNormalizeToolSchemasContext,
  ProviderToolSchemaDiagnostic,
  ProviderReasoningOutputModeContext,
} from "./provider-replay.types.js";
import type { ProviderRuntimeModel } from "./provider-runtime-model.types.js";
import type {
  ProviderResolveDynamicModelContext,
  ProviderPrepareDynamicModelContext,
  ProviderPreferRuntimeResolvedModelContext,
  ProviderNormalizeResolvedModelContext,
  ProviderNormalizeModelIdContext,
  ProviderNormalizeTransportContext,
  ProviderPrepareRuntimeAuthContext,
  ProviderPrepareRuntimeAuthContextV2,
  ProviderPreparedRuntimeAuth,
  ProviderResolveUsageAuthContext,
  ProviderResolvedUsageAuth,
  ProviderFetchUsageSnapshotContext,
  ProviderAuthDoctorHintContext,
  ProviderPrepareExtraParamsContext,
  ProviderExtraParamsForTransportContext,
  ProviderExtraParamsForTransportResult,
  ProviderResolvePromptOverlayContext,
  ProviderFollowupFallbackRouteContext,
  ProviderFollowupFallbackRouteResult,
  ProviderResolveAuthProfileIdContext,
} from "./provider-runtime.types.js";
import type {
  ProviderDefaultThinkingPolicyContext,
  ProviderThinkingProfile,
} from "./provider-thinking.types.js";
import type {
  ProviderCreateStreamFnContext,
  ProviderWrapStreamFnContext,
  ProviderTransportTurnState,
  ProviderResolveTransportTurnStateContext,
  ProviderWebSocketSessionPolicy,
  ProviderResolveWebSocketSessionPolicyContext,
  ProviderFailoverErrorContext,
  PluginEmbeddingProvider,
  ProviderCreateEmbeddingProviderContext,
  ProviderCacheTtlEligibilityContext,
  ProviderPromptCacheLifetimeContext,
  ProviderBuildMissingAuthMessageContext,
  ProviderBuildUnknownModelHintContext,
  ProviderReconcileLocalServiceContext,
} from "./provider-transport.types.js";

export type ProviderDynamicModelResult = ProviderRuntimeModel & {
  accountReasoningEfforts?: readonly string[];
};

export type ProviderPlugin = ProviderModelProfilePolicy & {
  id: string;
  pluginId?: string;
  pluginRoot?: string;
  label: string;
  docsPath?: string;
  aliases?: string[];
  hookAliases?: string[];
  envVars?: string[];
  auth: ProviderAuthMethod[];
  authScope?: "agent" | "plugin";
  /**
   * Legacy text-provider catalog hook.
   *
   * @deprecated New catalog/control-plane surfaces should use
   * `api.registerModelCatalogProvider`. This hook remains the text runtime
   * source until the unified loader fully replaces it.
   * Returns provider config/model definitions that merge into models.providers.
   */
  catalog?: ProviderPluginCatalog;
  /**
   * Legacy offline text-provider catalog hook for display-only surfaces.
   *
   * @deprecated New static rows should be registered with
   * `api.registerModelCatalogProvider`.
   *
   * Unlike `catalog`, this hook must not perform network I/O or require real
   * credentials. Use it for bundled/static rows that can be shown before auth is
   * configured.
   */
  staticCatalog?: ProviderPluginCatalog;
  preserveLiteralProviderPrefix?: boolean;
  resolveDynamicModel?: (
    ctx: ProviderResolveDynamicModelContext,
  ) => ProviderDynamicModelResult | null | undefined;
  prepareDynamicModel?: (
    ctx: ProviderPrepareDynamicModelContext,
  ) => Promise<ProviderDynamicModelResult | void>;
  preferRuntimeResolvedModel?: (ctx: ProviderPreferRuntimeResolvedModelContext) => boolean;
  normalizeResolvedModel?: (
    ctx: ProviderNormalizeResolvedModelContext,
  ) => ProviderRuntimeModel | null | undefined;
  normalizeModelId?: (ctx: ProviderNormalizeModelIdContext) => string | null | undefined;
  normalizeTransport?: (
    ctx: ProviderNormalizeTransportContext,
  ) => { api?: string | null; baseUrl?: string } | null | undefined;
  normalizeConfig?: (ctx: ProviderNormalizeConfigContext) => ModelProviderConfig | null | undefined;
  applyNativeStreamingUsageCompat?: (
    ctx: ProviderNormalizeConfigContext,
  ) => ModelProviderConfig | null | undefined;
  resolveConfigApiKey?: (ctx: ProviderResolveConfigApiKeyContext) => string | null | undefined;
  buildReplayPolicy?: (ctx: ProviderReplayPolicyContext) => ProviderReplayPolicy | null | undefined;
  /**
   * @deprecated Use sanitizeReplayHistoryAsync; final compatibility day: 2026-12-31. Removal in the first January 2027 stable release.
   * Provider-owned replay-history sanitization.
   *
   * Runs after OpenClaw performs generic transcript cleanup. Use this for
   * provider-specific replay rewrites that should stay with the provider
   * plugin rather than in shared core compaction helpers.
   */
  sanitizeReplayHistory?: (
    ctx: ProviderSanitizeReplayHistoryContext,
  ) => Promise<AgentMessage[] | null | undefined> | AgentMessage[] | null | undefined;
  sanitizeReplayHistoryAsync?: (
    ctx: ProviderSanitizeReplayHistoryContextV2,
  ) => Promise<AgentMessage[] | null | undefined> | AgentMessage[] | null | undefined;
  validateReplayTurns?: (
    ctx: ProviderValidateReplayTurnsContext,
  ) => Promise<AgentMessage[] | null | undefined> | AgentMessage[] | null | undefined;
  normalizeToolSchemas?: (
    ctx: ProviderNormalizeToolSchemasContext,
  ) => AnyAgentTool[] | null | undefined;
  inspectToolSchemas?: (
    ctx: ProviderNormalizeToolSchemasContext,
  ) => ProviderToolSchemaDiagnostic[] | null | undefined;
  resolveReasoningOutputMode?: (
    ctx: ProviderReasoningOutputModeContext,
  ) => ProviderReasoningOutputMode | null | undefined;
  prepareExtraParams?: (
    ctx: ProviderPrepareExtraParamsContext,
  ) => Record<string, unknown> | null | undefined;
  extraParamsForTransport?: (
    ctx: ProviderExtraParamsForTransportContext,
  ) => ProviderExtraParamsForTransportResult | null | undefined;
  createStreamFn?: (ctx: ProviderCreateStreamFnContext) => StreamFn | null | undefined;
  resolveRequestOutputTokens?: TransportStream["resolveOutputTokens"];
  transportIgnoresBaseUrl?: boolean;
  supportsSystemPromptCacheBoundary?: boolean;
  wrapStreamFn?: (ctx: ProviderWrapStreamFnContext) =>
    | (StreamFn & {
        preservesGenericCompatibility?: boolean;
        resolveRequestOutputTokens?: TransportStream["resolveOutputTokens"];
      })
    | null
    | undefined;
  wrapSimpleCompletionStreamFn?: (ctx: ProviderWrapStreamFnContext) => StreamFn | null | undefined;
  reconcileLocalService?: (ctx: ProviderReconcileLocalServiceContext) => Promise<void>;
  resolveTransportTurnState?: (
    ctx: ProviderResolveTransportTurnStateContext,
  ) => ProviderTransportTurnState | null | undefined;
  /**
   * Provider-owned WebSocket session policy.
   *
   * @deprecated Return `websocket` from `resolveTransportTurnState`. When both
   * hooks provide a field, the new hook takes precedence.
   */
  resolveWebSocketSessionPolicy?: (
    ctx: ProviderResolveWebSocketSessionPolicyContext,
  ) => ProviderWebSocketSessionPolicy | null | undefined;
  createEmbeddingProvider?: (
    ctx: ProviderCreateEmbeddingProviderContext,
  ) =>
    | Promise<PluginEmbeddingProvider | null | undefined>
    | PluginEmbeddingProvider
    | null
    | undefined;
  prepareRuntimeAuth?: (
    ctx: ProviderPrepareRuntimeAuthContext,
  ) => Promise<ProviderPreparedRuntimeAuth | null | undefined>;
  prepareRuntimeAuthV2?: (
    ctx: ProviderPrepareRuntimeAuthContextV2,
  ) => Promise<ProviderPreparedRuntimeAuth | null | undefined>;
  resolveUsageAuth?: (
    ctx: ProviderResolveUsageAuthContext,
  ) =>
    | Promise<ProviderResolvedUsageAuth | null | undefined>
    | ProviderResolvedUsageAuth
    | null
    | undefined;
  fetchUsageSnapshot?: (
    ctx: ProviderFetchUsageSnapshotContext,
  ) => Promise<ProviderUsageSnapshot | null | undefined> | ProviderUsageSnapshot | null | undefined;
  matchesContextOverflowError?: (ctx: ProviderFailoverErrorContext) => boolean | undefined;
  matchesPrimaryResponseContextOverflow?: (code: string) => boolean;
  classifyFailoverReason?: (
    ctx: ProviderFailoverErrorContext,
  ) => ProviderFailoverReason | null | undefined;
  formatUserFacingError?: (ctx: ProviderFailoverErrorContext) => string | undefined;
  isCacheTtlEligible?: (ctx: ProviderCacheTtlEligibilityContext) => boolean | undefined;
  /**
   * How long an idle prompt-cache entry survives on this route when a read restarts its clock,
   * in milliseconds. Drives idle keep-warm and the Control UI cache countdown. Return undefined
   * when unknown, when reads do not restart the clock, or when the cache outlives an idle hour.
   */
  resolvePromptCacheLifetimeMs?: (ctx: ProviderPromptCacheLifetimeContext) => number | undefined;
  buildMissingAuthMessage?: (
    ctx: ProviderBuildMissingAuthMessageContext,
  ) => string | null | undefined;
  buildUnknownModelHint?: (ctx: ProviderBuildUnknownModelHintContext) => string | null | undefined;
  /**
   * Provider-owned built-in model suppression.
   *
   * Return `{ suppress: true }` to hide a stale upstream row. Include
   * `errorMessage` when OpenClaw should surface a provider-specific hint for
   * direct model resolution failures.
   *
   * @deprecated Use manifest `modelCatalog.suppressions`. Runtime suppression
   * hooks are no longer called by model resolution.
   */
  suppressBuiltInModel?: (
    ctx: ProviderBuiltInModelSuppressionContext,
  ) => ProviderBuiltInModelSuppressionResult | null | undefined;
  /**
   * Provider-owned final catalog augmentation.
   *
   * @deprecated Use `api.registerModelCatalogProvider` for supplemental catalog
   * rows. This hook is kept only for existing text-provider runtime
   * compatibility during the migration window.
   *
   * Return extra rows to append to the final catalog after discovery/config
   * merging. OpenClaw deduplicates by `provider/id`, so plugins only need to
   * describe the desired supplemental rows.
   */
  augmentModelCatalog?: (
    ctx: ProviderAugmentModelCatalogContext,
  ) =>
    | Array<ModelCatalogEntry>
    | ReadonlyArray<ModelCatalogEntry>
    | Promise<Array<ModelCatalogEntry> | ReadonlyArray<ModelCatalogEntry> | null | undefined>
    | null
    | undefined;
  resolveThinkingProfile?: (
    ctx: ProviderDefaultThinkingPolicyContext,
  ) => ProviderThinkingProfile | null | undefined;
  resolveFastModeSupport?: (ctx: ProviderFastModePolicyContext) => boolean | undefined;
  resolveServiceTiers?: (ctx: ProviderFastModePolicyContext) => readonly string[] | undefined;
  resolveSystemPromptContribution?: (
    ctx: ProviderSystemPromptContributionContext,
  ) => ProviderSystemPromptContribution | null | undefined;
  resolvePromptOverlay?: (
    ctx: ProviderResolvePromptOverlayContext,
  ) => ProviderSystemPromptContribution | null | undefined;
  followupFallbackRoute?: (
    ctx: ProviderFollowupFallbackRouteContext,
  ) => ProviderFollowupFallbackRouteResult | null | undefined;
  resolveAuthProfileId?: (ctx: ProviderResolveAuthProfileIdContext) => string | null | undefined;
  transformSystemPrompt?: (ctx: ProviderTransformSystemPromptContext) => string | null | undefined;
  textTransforms?: PluginTextTransforms;
  applyConfigDefaults?: (
    ctx: ProviderApplyConfigDefaultsContext,
  ) => OpenClawConfig | null | undefined;
  isModernModelRef?: (ctx: ProviderModernModelPolicyContext) => boolean | undefined;
  wizard?: ProviderPluginWizard;
  formatApiKey?: (cred: AuthProfileCredential) => string;
  loginOAuth?: (callbacks: OAuthLoginCallbacks) => Promise<SessionOAuthCredentials>;
  deprecatedProfileIds?: string[];
  oauthProfileIdRepairs?: ProviderOAuthProfileIdRepair[];
  refreshOAuth?: (cred: OAuthCredential, config?: OpenClawConfig) => Promise<OAuthCredential>;
  isOAuthRefreshConfigured?: (
    profile: Pick<OAuthCredential, "tokenEndpoint">,
    config?: OpenClawConfig,
  ) => boolean;
  buildAuthDoctorHint?: (
    ctx: ProviderAuthDoctorHintContext,
  ) => string | Promise<string | null | undefined> | null | undefined;
  resolveSyntheticAuth?: (
    ctx: ProviderResolveSyntheticAuthContext,
  ) => ProviderSyntheticAuthResult | null | undefined;
  prepareSyntheticAuth?: (
    ctx: ProviderResolveSyntheticAuthContext & {
      env?: NodeJS.ProcessEnv;
      signal?: AbortSignal;
      pluginRoot?: string;
    },
  ) => Promise<ProviderSyntheticAuthResult | null | undefined>;
  resolveExternalAuthProfiles?: (
    ctx: ProviderResolveExternalAuthProfilesContext,
  ) =>
    | Array<ProviderExternalAuthProfile>
    | ReadonlyArray<ProviderExternalAuthProfile>
    | null
    | undefined;
  shouldDeferSyntheticProfileAuth?: (
    ctx: ProviderDeferSyntheticProfileAuthContext,
  ) => boolean | undefined;
  onModelSelected?: (ctx: ProviderModelSelectedContext) => Promise<void>;
};

export type PluginProviderRegistration = {
  pluginId: string;
  pluginName?: string;
  provider: ProviderPlugin;
  source: string;
  rootDir?: string;
};
