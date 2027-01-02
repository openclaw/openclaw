import type { AuthProfileCredential, AuthProfileStore } from "../agents/auth-profiles/types.js";
import type { ProviderSystemPromptContribution } from "../agents/system-prompt-contribution.js";
import type { ReplyPayload } from "../auto-reply/reply-payload.js";
import type { ThinkLevel } from "../auto-reply/thinking.shared.js";
import type { ModelProviderConfig } from "../config/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { ModelRegistry } from "../llm/model-registry.js";
import type { ProviderSystemPromptContributionContext } from "./provider-authentication.types.js";
import type { ProviderRuntimeModel } from "./provider-runtime-model.types.js";

type ModelProviderRequestTransportOverrides =
  import("../agents/provider-request-config.types.js").ModelProviderRequestTransportOverrides;

export type ProviderResolveDynamicModelContext = ProviderPreferRuntimeResolvedModelContext & {
  agentRuntimeId?: string;
  modelRegistry: ModelRegistry;
  providerConfig?: Partial<Pick<ModelProviderConfig, "baseUrl" | "api" | "auth" | "models">> & {
    headers?: unknown;
    request?: ModelProviderConfig["request"];
  };
  authProfileId?: string;
  authProfileMode?: AuthProfileCredential["type"] | "aws-sdk";
};

export type ProviderPrepareDynamicModelContext = ProviderResolveDynamicModelContext;

export type ProviderPreferRuntimeResolvedModelContext = {
  config?: OpenClawConfig;
  agentDir?: string;
  workspaceDir?: string;
  provider: string;
  modelId: string;
};

export type ProviderNormalizeResolvedModelContext = ProviderPreferRuntimeResolvedModelContext & {
  model: ProviderRuntimeModel;
  phase?: "configured";
  configuredCompat?: Pick<
    NonNullable<ProviderRuntimeModel["compat"]>,
    "supportsUsageInStreaming" | "supportsPromptCacheKey" | "supportsLongCacheRetention"
  >;
};

export type ProviderNormalizeModelIdContext = Pick<
  ProviderPreferRuntimeResolvedModelContext,
  "provider" | "modelId"
>;

export type ProviderNormalizeTransportContext = {
  config?: OpenClawConfig;
  workspaceDir?: string;
  provider: string;
  modelId?: string;
  api?: string | null;
  baseUrl?: string;
};

export type ProviderPrepareRuntimeAuthContext = ProviderPreferRuntimeResolvedModelContext & {
  env: NodeJS.ProcessEnv;
  model: ProviderRuntimeModel;
  apiKey: string;
  authMode: string;
  profileId?: string;
  signal?: AbortSignal;
};

export type ProviderRuntimeAuthModel = Pick<ProviderRuntimeModel, "id" | "provider"> &
  Partial<Pick<ProviderRuntimeModel, "name" | "api" | "baseUrl" | "headers">>;

export type ProviderPrepareRuntimeAuthContextV2 = Omit<
  ProviderPrepareRuntimeAuthContext,
  "model"
> & {
  capability: "chat" | "decision";
  model: ProviderRuntimeAuthModel;
};

export type ProviderPreparedRuntimeAuth = {
  apiKey: string;
  /** False when `apiKey` is the configured credential, so its configured auth header still applies. */
  exchanged?: false;
  baseUrl?: string;
  request?: ModelProviderRequestTransportOverrides;
  /** USD per million for explicitly unpriced buckets on this credential's exact request route. */
  fallbackPricing?: {
    provider: string;
    modelId: string;
    baseUrl: string;
    rates: Partial<
      Pick<ProviderRuntimeModel["cost"], "input" | "output" | "cacheRead" | "cacheWrite">
    >;
  };
  expiresAt?: number;
};

export type ProviderResolveUsageAuthContext = {
  signal?: AbortSignal;
  config: OpenClawConfig;
  agentDir?: string;
  workspaceDir?: string;
  env: NodeJS.ProcessEnv;
  provider: string;
  configuredCliBackends?: readonly string[];
  requiredAuthProfileId?: string;
  /** @deprecated Await resolveApiKeyCandidatesFromConfigAndStore instead. Removal follows an announced ordinary stable release window. */
  resolveApiKeyFromConfigAndStore: (params?: {
    providerIds?: string[];
    envDirect?: Array<string | undefined>;
  }) => string | undefined;
  resolveApiKeyCandidatesFromConfigAndStore?: (params?: {
    providerIds?: string[];
    envDirect?: Array<string | undefined>;
  }) => Promise<string[]>;
  resolveOAuthToken: (params?: {
    provider?: string;
    excludeProfileIds?: string[];
  }) => Promise<ProviderUsageAuthToken | null>;
};

export type ProviderUsageAuthToken = {
  token: string;
  authProfileId?: string;
  authFlow?: string;
  accountId?: string;
  subscriptionType?: string;
  rateLimitTier?: string;
  email?: string;
};

export type ProviderResolvedUsageAuth = ProviderUsageAuthToken | { handled: true };

export type ProviderFetchUsageSnapshotContext = ProviderUsageAuthToken & {
  requiredAuthProfileId?: string;
  authProfileProvider?: string;
  authProfileTokenEndpoint?: string;
  signal?: AbortSignal;
  config: OpenClawConfig;
  agentDir?: string;
  workspaceDir?: string;
  env: NodeJS.ProcessEnv;
  provider: string;
  authProfileId?: string;
  timeoutMs: number;
  fetchFn: typeof fetch;
};

export type ProviderAuthDoctorHintContext = {
  config?: OpenClawConfig;
  store: AuthProfileStore;
  provider: string;
  profileId?: string;
};

export type ProviderPrepareExtraParamsContext = ProviderPreferRuntimeResolvedModelContext & {
  agentId?: string;
  auth?: { mode: string; authFlow?: string };
  nativeWebSearchAllowedByToolPolicy?: boolean;
  model?: ProviderRuntimeModel;
  extraParams?: Record<string, unknown>;
  thinkingLevel?: Exclude<ThinkLevel, "ultra" | "persistent">;
};

export type ProviderExtraParamsForTransportContext = Omit<
  ProviderPrepareExtraParamsContext,
  "extraParams"
> & {
  transport?: "sse" | "websocket" | "websocket-cached" | "auto";
  extraParams: Record<string, unknown>;
};

export type ProviderExtraParamsForTransportResult = {
  patch?: Record<string, unknown> | null;
};

export type ProviderResolvePromptOverlayContext = ProviderSystemPromptContributionContext & {
  baseOverlay?: ProviderSystemPromptContribution;
};

export type ProviderFollowupFallbackRouteContext = ProviderPreferRuntimeResolvedModelContext & {
  payload: ReplyPayload;
  originatingChannel?: string;
  originatingTo?: string;
  originRoutable: boolean;
  dispatcherAvailable: boolean;
};

export type ProviderFollowupFallbackRouteResult = {
  route?: "origin" | "dispatcher" | "drop";
  reason?: string;
};

export type ProviderResolveAuthProfileIdContext = ProviderPreferRuntimeResolvedModelContext & {
  preferredProfileId?: string;
  lockedProfileId?: string;
  profileOrder: string[];
  authStore: AuthProfileStore;
};
