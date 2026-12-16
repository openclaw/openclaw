import type { ModelThinkingLevel } from "@openclaw/llm-core/types";
import type { TSchema } from "typebox";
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
import type { AgentTool } from "../runtime/index.js";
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
  /** Runtime model metadata supplied by the selected catalog row. */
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
  /** Secret-free request behavior that the selected runtime must reproduce. */
  requestTransportOverrides: ProviderRouteOverridePresence;
  /** Provider-owned native-runtime compatibility for this concrete route. */
  runtimePolicy?: ProviderModelRouteRuntimePolicy;
};

/** Actual provider/model/source tuple owned by one physical model attempt. */
export type AgentRuntimeModelAttempt = {
  provider: string;
  model: string;
  credentialSource: AgentRuntimeCredentialSource;
};

export type AgentRuntimeAuthPlan = {
  providerForAuth: string;
  /** Model whose order, cooldown, and route facts produced this plan. */
  modelId?: string;
  authProfileProviderForAuth: string;
  harnessAuthProvider?: string;
  /** Preferred or user-locked profile; automatic selection may not have resolved its secret yet. */
  forwardedAuthProfileId?: string;
  forwardedAuthProfileSource?: "auto" | "user";
  /** Ordered exhaustive candidates for the selected route; a singleton is terminal. */
  forwardedAuthProfileCandidateIds?: string[];
  /** Exact selected credential/config mode; secret-free route materialization input. */
  selectedAuthMode?: string;
  selectedAuthFlow?: string;
  /** Concrete provider-owned route selected before runtime dispatch. */
  modelRoute?: AgentRuntimeAuthModelRoute;
  /** Secret-free support shared by every route deferred to harness-owned auth. */
  /** Common native-runtime support proven across every route left to the harness. */
  deferredRouteSupport?: {
    requestTransportOverrides: ProviderRouteOverridePresence;
    runtimePolicy: ProviderModelRouteRuntimePolicy;
  };
  /** Redacted source selected for this concrete physical attempt. */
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
      /** Direct lookup cannot re-enter automatic profile discovery. */
      allowAuthProfileFallback: false;
      /** Fail closed when every prepared profile became cooldown-blocked before dispatch. */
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
  /** Ordered physical attempts; every route/profile tuple was selected by this planner. */
  attempts: readonly PreparedAgentRuntimeAuthAttempt[];
};

/** Prepared plugin metadata snapshot kept opaque to runtime-plan consumers. */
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

export type AgentRuntimePlan = {
  resolvedRef: AgentRuntimeResolvedRef;
  /** Selected once for this attempt; native owners may intentionally leave it unresolved. */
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
    /** A supplied profile keeps native model selection separate from this provider hook owner. */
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
    /** Prepared metadata loader used by tool planning without eager manifest reads. */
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
  /** Selected transport profile, including when native prompt selection remains deferred. */
  preparedModelProfile?: PreparedCandidateModelProfile;
  /** An existing selection, or explicit undefined when the native owner has not selected yet. */
  modelProfile?: PreparedModelProfile;
  /** Current transport/auth config; prompt and tool policy retain the admitted config. */
  transportConfig?: unknown;
  model?: AgentRuntimeModel;
  modelApi?: string | null;
  harnessId?: string;
  harnessRuntime?: string;
  allowHarnessAuthProfileForwarding?: boolean;
  /** Canonical route/auth decision prepared before attempt orchestration. */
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
  /** Programs the selected account advertises for this model, route, and runtime; omit when unknown. */
  cyberAccessPrograms?: readonly CyberAccessProgram[];
  permittedCyberAccessPrograms?: readonly CyberAccessProgram[];
  resolvedTransport?: AgentRuntimeTransport;
  /** Omit only when a standalone caller intentionally resolves provider hooks lazily. */
  providerRuntimeHandle?: PreparedAgentRuntimeProviderHandle;
  /** Lifecycle-owned plugin metadata prepared before the attempt starts. */
  metadataSnapshot?: AgentRuntimePreparedMetadataSnapshot;
};
