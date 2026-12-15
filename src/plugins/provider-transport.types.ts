import type { StreamFn } from "../../packages/agent-core/src/types.js";
import type { ProviderLocalServiceReconcileContext } from "../agents/provider-local-service-reconcile.js";
import type { ModelCallUrgency } from "../agents/run-trigger.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { ProviderRuntimeModel } from "./provider-runtime-model.types.js";
import type {
  ProviderNormalizeResolvedModelContext,
  ProviderPrepareExtraParamsContext,
} from "./provider-runtime.types.js";

export type ProviderCreateStreamFnContext = ProviderNormalizeResolvedModelContext & {
  requestAuth?: {
    version: 1;
    resolve(params: { signal?: AbortSignal }): Promise<{ apiKey: string; assertCurrent(): void }>;
  };
};

export type ProviderWrapStreamFnContext = ProviderPrepareExtraParamsContext & {
  onSpeedFallback?: (fallback: {
    provider: string;
    model: string;
    requested: "ultrafast" | "fast" | "standard";
    selected: "ultrafast" | "fast" | "standard";
    reason: string;
  }) => void;
  modelParams?: Record<string, unknown>;
  fallbackActive?: boolean;
  modelCallUrgency?: ModelCallUrgency;
  sourceApi?: ProviderRuntimeModel["api"];
  streamFn?: StreamFn;
};

export type ProviderReconcileLocalServiceContext = ProviderLocalServiceReconcileContext;

export type ProviderWebSocketSessionPolicy = {
  headers?: Record<string, string>;
  degradeCooldownMs?: number;
};

export type ProviderTransportTurnState = {
  headers?: Record<string, string>;
  metadata?: Record<string, string>;
  websocket?: ProviderWebSocketSessionPolicy;
};

export type ProviderResolveTransportTurnStateContext =
  ProviderResolveWebSocketSessionPolicyContext & {
    turnId: string;
    attempt: number;
    transport: "stream" | "websocket";
  };

export type ProviderResolveWebSocketSessionPolicyContext = {
  provider: string;
  modelId: string;
  model?: ProviderRuntimeModel;
  sessionId?: string;
};

export type ProviderFailoverErrorContext = {
  provider?: string;
  modelId?: string;
  errorMessage: string;
  status?: number;
  code?: string;
  responseErrorCode?: string;
  errorType?: string;
};

export type PluginEmbeddingProvider = {
  id: string;
  model: string;
  maxInputTokens?: number;
  embedQuery: (text: string, options?: { signal?: AbortSignal }) => Promise<number[]>;
  embedBatch: (texts: string[], options?: { signal?: AbortSignal }) => Promise<number[][]>;
  embedBatchInputs?: (inputs: unknown[], options?: { signal?: AbortSignal }) => Promise<number[][]>;
  client?: unknown;
};

export type ProviderCreateEmbeddingProviderContext = {
  config: OpenClawConfig;
  agentDir?: string;
  workspaceDir?: string;
  provider: string;
  model: string;
  remote?: {
    baseUrl?: string;
    apiKey?: unknown;
    headers?: Record<string, string>;
  };
  providerApiKey?: string;
  inputType?: string;
  queryInputType?: string;
  documentInputType?: string;
  outputDimensionality?: number;
  taskType?: string;
};

export type ProviderCacheTtlEligibilityContext = {
  provider: string;
  modelId: string;
  modelApi?: string;
  baseUrl?: string;
  supportsPromptCacheKey?: boolean;
};

export type ProviderPromptCacheLifetimeContext = {
  provider: string;
  modelId: string;
  modelApi?: string;
  baseUrl?: string;
  /** The retention the session's requests send; `undefined` means the transport default. */
  cacheRetention?: "short" | "long";
};

export type ProviderBuildMissingAuthMessageContext = {
  config?: OpenClawConfig;
  agentDir?: string;
  workspaceDir?: string;
  env: NodeJS.ProcessEnv;
  provider: string;
  listProfileIds: (providerId: string) => string[];
};

export type ProviderBuildUnknownModelHintContext = {
  config?: OpenClawConfig;
  agentDir?: string;
  workspaceDir?: string;
  env: NodeJS.ProcessEnv;
  provider: string;
  modelId: string;
  baseUrl?: string;
};
