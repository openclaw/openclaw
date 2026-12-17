import type { CacheRetention, ModelThinkingLevel } from "@openclaw/llm-core/types";
import type { AgentProfileV2Origin } from "agentprofiles";
import type { TSchema } from "typebox";
import type { AgentTool } from "../../../packages/agent-core/src/types.js";
import type { CyberAccessProgram } from "../../../packages/gateway-protocol/src/schema/sessions-row.js";
import type {
  ModelApi,
  ProviderModelRouteRuntimePolicy,
  ProviderRouteOverridePresence,
} from "../../plugin-sdk/provider-model-types.js";
import type { ReplyPayload as AgentRuntimeReplyPayload } from "../../shared/reply-payload.types.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import type { ModelFallbackResultClassification } from "../model-fallback.types.js";
import type {
  PreparedCandidateModelProfile,
  PreparedModelProfile,
} from "../model-profile.types.js";
import type { EmbeddedRunTrigger } from "../run-trigger.js";
import type { ProviderSystemPromptContribution } from "../system-prompt-contribution.js";
import type { TranscriptPolicy } from "../transcript-policy.types.js";
import type { AgentRuntimeCredentialSource } from "./credential-source.types.js";

export type AgentRuntimeTransport = "sse" | "websocket" | "websocket-cached" | "auto";

type AgentRuntimeThinkLevel = ModelThinkingLevel | "adaptive";

type AgentRuntimeModel = {
  id?: string;
  name?: string;
  api?: string;
  provider?: string;
  baseUrl?: string;
  params?: Readonly<Record<string, unknown>>;
  reasoning?: boolean;
  input?: readonly string[];
  cost?: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
  };
  contextWindow?: number;
  maxTokens?: number;
  contextTokens?: number;
  compat?: unknown;
};

type AgentRuntimeTextReplacement = {
  from: string | RegExp;
  to: string;
};

type PreparedAgentRuntimeProviderHandle = {
  provider: string;
  modelId?: string | null;
  config?: unknown;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  applyAutoEnable?: boolean;
} & {
  modelId: string | null;
  prepared: true;
};

type AgentRuntimeSystemPromptContributionContext = {
  config?: unknown;
  agentDir?: string;
  workspaceDir?: string;
  provider: string;
  modelId: string;
  promptMode: "full" | "minimal" | "none";
  runtimeChannel?: string;
  runtimeCapabilities?: string[];
  agentId?: string;
  trigger?: EmbeddedRunTrigger;
};

type AgentRuntimeResolvedRef = {
  provider: string;
  modelId: string;
  modelApi?: string;
  harnessId?: string;
  transport?: AgentRuntimeTransport;
};

type AgentRuntimeAuthModelRoute = {
  provider: string;
  modelId: string;
  api: ModelApi;
  baseUrl: string;
  authRequirement: "api-key" | "subscription";
  requestTransportOverrides: ProviderRouteOverridePresence;
  runtimePolicy?: ProviderModelRouteRuntimePolicy;
};

export type AgentRuntimeModelAttempt = {
  provider: string;
  model: string;
  credentialSource: AgentRuntimeCredentialSource;
};

export type AgentRuntimeAuthPlan = {
  providerForAuth: string;
  modelId?: string;
  authProfileProviderForAuth: string;
  harnessAuthProvider?: string;
  forwardedAuthProfileId?: string;
  forwardedAuthProfileSource?: "auto" | "user";
  forwardedAuthProfileCandidateIds?: string[];
  selectedAuthMode?: string;
  selectedAuthFlow?: string;
  modelRoute?: AgentRuntimeAuthModelRoute;
  deferredRouteSupport?: {
    requestTransportOverrides: ProviderRouteOverridePresence;
    runtimePolicy: ProviderModelRouteRuntimePolicy;
  };
  credentialSource?: AgentRuntimeCredentialSource;
};

export type PreparedAgentRuntimeAuthAttempt =
  | {
      kind: "profile";
      plan: AgentRuntimeAuthPlan;
      profileId: string;
      allowAuthProfileFallback?: never;
      requiresPriorProfileAttempt?: never;
    }
  | {
      kind: "direct";
      plan: AgentRuntimeAuthPlan;
      profileId?: never;
      allowAuthProfileFallback: false;
      requiresPriorProfileAttempt: boolean;
    }
  | {
      kind: "implicit";
      plan: AgentRuntimeAuthPlan;
      profileId?: never;
      allowAuthProfileFallback?: never;
      requiresPriorProfileAttempt?: never;
    };

export type PreparedAgentRuntimeAuth = {
  plan: AgentRuntimeAuthPlan;
  attempts: readonly PreparedAgentRuntimeAuthAttempt[];
};

export type AgentRuntimeAuthPreparation =
  | { kind: "usable"; auth: PreparedAgentRuntimeAuth }
  | { kind: "unusable"; error: Error };

type AgentRuntimePreparedMetadataSnapshot = object;

type AgentRuntimeModelOverrides = {
  workspaceDir?: string;
  modelApi?: string;
  model?: AgentRuntimeModel;
};

export type AgentRuntimeDeliveryPlan = {
  resolveFollowupRoute(params: {
    payload: AgentRuntimeReplyPayload;
    originatingChannel?: string;
    originatingTo?: string;
    originRoutable: boolean;
    dispatcherAvailable: boolean;
  }):
    | {
        route?: "origin" | "dispatcher" | "drop";
        reason?: string;
      }
    | undefined;
};

export type AgentRuntimeCachePreference = Readonly<{
  retention: CacheRetention;
  origin?: AgentProfileV2Origin;
}>;

export type AgentRuntimePlan = {
  resolvedRef: AgentRuntimeResolvedRef;
  readonly modelProfile?: PreparedModelProfile;
  providerRuntimeHandle?: PreparedAgentRuntimeProviderHandle;
  auth: AgentRuntimeAuthPlan;
  prompt: {
    provider: string;
    modelId: string;
    textTransforms?: {
      input?: AgentRuntimeTextReplacement[];
      output?: AgentRuntimeTextReplacement[];
    };
    /** Add only the selected profile's guidance to the current native envelope. */
    formatModelProfileInstructions?(instructions: string): string;
    resolveSystemPromptContribution(
      context: AgentRuntimeSystemPromptContributionContext,
      prepared?: { modelProfile: PreparedModelProfile | undefined },
    ): ProviderSystemPromptContribution | undefined;
    transformSystemPrompt(
      context: AgentRuntimeSystemPromptContributionContext & {
        systemPrompt: string;
      },
    ): string;
  };
  tools: {
    preparedPlanning?: {
      metadataSnapshot?: AgentRuntimePreparedMetadataSnapshot;
    };
    normalize<TSchemaType extends TSchema = TSchema, TResult = unknown>(
      tools: AgentTool<TSchemaType, TResult>[],
      params?: AgentRuntimeModelOverrides,
    ): AgentTool<TSchemaType, TResult>[];
    logDiagnostics(tools: AgentTool[], params?: AgentRuntimeModelOverrides): void;
  };
  transcript: {
    policy: TranscriptPolicy;
    resolvePolicy(params?: AgentRuntimeModelOverrides): TranscriptPolicy;
  };
  delivery: AgentRuntimeDeliveryPlan;
  outcome: {
    classifyRunResult: (params: {
      provider: string;
      model: string;
      result: unknown;
      hasDirectlySentBlockReply?: boolean;
      hasBlockReplyPipelineOutput?: boolean;
    }) => ModelFallbackResultClassification;
  };
  transport: {
    resolveCachePreference?(target: {
      provider: string;
      modelId: string;
      model: AgentRuntimeModel;
    }): AgentRuntimeCachePreference | undefined;
    extraParams: Record<string, unknown>;
    resolveExtraParams(params?: {
      extraParamsOverride?: Record<string, unknown>;
      thinkingLevel?: AgentRuntimeThinkLevel;
      agentId?: string;
      workspaceDir?: string;
      model?: AgentRuntimeModel;
      resolvedTransport?: AgentRuntimeTransport;
    }): Record<string, unknown>;
  };
  observability: AgentRuntimeResolvedRef & {
    resolvedRef: string;
    authProfileId?: string;
  };
};

export type BuildAgentRuntimeDeliveryPlanParams = {
  config?: unknown;
  workspaceDir?: string;
  agentDir?: string;
  provider: string;
  modelId: string;
  providerRuntimeHandle?: PreparedAgentRuntimeProviderHandle;
};

export type BuildAgentRuntimePlanParams = BuildAgentRuntimeDeliveryPlanParams & {
  preparedModelProfile?: PreparedCandidateModelProfile;
  modelProfile?: PreparedModelProfile;
  transportConfig?: unknown;
  model?: AgentRuntimeModel;
  modelApi?: string | null;
  harnessId?: string;
  harnessRuntime?: string;
  allowHarnessAuthProfileForwarding?: boolean;
  preparedAuthPlan?: AgentRuntimeAuthPlan;
  authProfileProvider?: string;
  authProfileMode?: string;
  sessionAuthProfileId?: string;
  sessionAuthProfileSource?: "auto" | "user" | "user-link";
  sessionAuthProfileCandidateIds?: string[];
  authProfileStore?: AuthProfileStore;
  modelRoute?: AgentRuntimeAuthModelRoute;
  agentId?: string;
  thinkingLevel?: AgentRuntimeThinkLevel;
  extraParamsOverride?: Record<string, unknown>;
  cyberAccessPrograms?: readonly CyberAccessProgram[];
  permittedCyberAccessPrograms?: readonly CyberAccessProgram[];
  resolvedTransport?: AgentRuntimeTransport;
  providerRuntimeHandle?: PreparedAgentRuntimeProviderHandle;
  metadataSnapshot?: AgentRuntimePreparedMetadataSnapshot;
};
