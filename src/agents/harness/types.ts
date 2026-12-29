import type { ProviderModelRef as ModelRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import type { NativeSubagentsSnapshot } from "../../../packages/gateway-protocol/src/schema/native-subagents.js";
import type { SessionToolOverrides } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type {
  ProviderModelRouteAuthRequirement,
  ProviderModelRouteRuntimePolicy,
  ProviderRouteOverridePresence,
} from "../../plugin-sdk/provider-model-types.js";
import type { McpToolCatalog } from "../agent-bundle-mcp-catalog.types.js";
import type { PreparedAgentRunTerminalReply } from "../agent-run-terminal-reply.js";
import type { AgentHarnessHostCapabilities } from "./host-capability-types.js";
import type { AgentHarnessRuntimeArtifactBinding } from "./runtime-artifact.types.js";

export type { AgentHarnessRuntimeArtifactBinding } from "./runtime-artifact.types.js";
type AgentHarnessNativeSubagents = NativeSubagentsSnapshot;

export type AgentHarnessSessionRuntimeOwnership = {
  model: "native";
  auth: "native" | "host";
  modelRef?: ModelRef;
};

export type AgentHarnessPreparedAuthSupport = {
  source: "profile" | "direct" | "harness" | "none";
  mode?: string;
  requirement?: ProviderModelRouteAuthRequirement;
};
export type AgentHarnessSupportContext = {
  provider: string;
  modelId?: string;
  modelProvider?: {
    nativeCommandAuth?: { runtimeId: string };
    api?: string;
    baseUrl?: string;
    azureApiVersion?: string;
    requestTransportOverrides?: ProviderRouteOverridePresence;
    endpointOverrides?: ProviderRouteOverridePresence;
    runtimePolicy?: ProviderModelRouteRuntimePolicy;
    preparedAuth?: AgentHarnessPreparedAuthSupport;
    request?: {
      auth?: { mode?: unknown };
      proxy?: unknown;
      tls?: unknown;
      allowPrivateNetwork?: unknown;
    };
  };
  requestedRuntime: import("../agent-runtime-id.js").EmbeddedAgentRuntime;
  providerOwnerStatus?: "unowned" | "owned" | "ambiguous";
  providerOwnerPluginIds?: readonly string[];
};

export type AgentHarnessSupport =
  | { supported: true; priority?: number; reason?: string }
  | {
      supported: false;
      reason?: string;
      fallbackRuntime?: "openclaw";
    };

export type AgentHarnessRouteSupport = {
  runtimeId: string;
  runtimeName: string;
  providerIds: readonly string[];
  routeOptionalProviderIds?: readonly string[];
  unobservedModelProvider?: string;
  acceptsNativeCommand?: boolean;
  resolveRecordingAccount?: (config?: OpenClawConfig) => "chatgpt" | undefined;
  availability: AgentHarnessSupport;
};

type InternalEmbeddedRunAttemptParams =
  import("../embedded-agent-runner/run/types.js").EmbeddedRunAttemptParams;
/** @deprecated Read `terminal` instead. Remove no earlier than the 2026.9 stable release. */
type AgentHarnessDeprecatedAttemptTerminalFields = {
  aborted?: boolean;
  externalAbort?: boolean;
  timedOut?: boolean;
  idleTimedOut?: boolean;
  timedOutDuringCompaction?: boolean;
  timedOutDuringToolExecution?: boolean;
  timedOutByRunBudget?: boolean;
  promptError?: unknown;
  promptErrorSource?:
    | import("../agent-run-terminal-outcome.js").AgentRunAttemptFailureSource
    | null;
};
type AgentHarnessCanonicalAttemptResult = Omit<
  import("../embedded-agent-runner/run/types.js").EmbeddedRunAttemptResult,
  "contextEngineTerminalAnchor"
> &
  AgentHarnessDeprecatedAttemptTerminalFields;

/** @deprecated Return `terminal` instead. Remove no earlier than the 2026.9 stable release. */
type AgentHarnessLegacyAttemptResult = Omit<AgentHarnessCanonicalAttemptResult, "terminal"> &
  Required<
    Omit<
      AgentHarnessDeprecatedAttemptTerminalFields,
      "timedOutDuringToolExecution" | "timedOutByRunBudget"
    >
  >;

type AgentHarnessAttemptParamsBase = Omit<
  InternalEmbeddedRunAttemptParams,
  | "thinkingExplicit"
  | "admittedRunContext"
  | "disableToolSearch"
  | "exactToolGrant"
  | "sessionReadScopeKey"
  | "blindPrompt"
  | "assistantErrorTranscript"
  | "contextEngineLogicalTurnLease"
  | "onContextEngineTurnCandidate"
  | "trajectoryRecorder"
  | "inputAttachmentMedia"
  | "supportsTurnScopedToolRestrictions"
  | "onSettledTurn"
  | "typedInChatWindow"
> & {
  onSettledTurn?: (
    attempt: AgentHarnessCanonicalAttemptResult,
    captureContext: () => Promise<
      AgentHarnessCanonicalAttemptResult["settledTurnFinalizationContext"]
    >,
  ) => Promise<void>;
};
/**
 * @deprecated Use AgentHarnessAttemptParamsV2. The optional capability keeps
 * existing harness source compatible through 2026-10-12.
 */
export type AgentHarnessAttemptParams = AgentHarnessAttemptParamsBase & {
  hostCapabilities?: AgentHarnessHostCapabilities;
};
export type AgentHarnessAttemptParamsV2 = AgentHarnessAttemptParamsBase & {
  hostCapabilities: AgentHarnessHostCapabilities;
};
export type AgentHarnessAttemptParamsV3 =
  | AgentHarnessAttemptParamsV2
  | (Omit<AgentHarnessAttemptParamsV2, "thinkLevel" | "expectedSessionRuntimeOwnership"> & {
      expectedSessionRuntimeOwnership: NonNullable<
        AgentHarnessAttemptParamsV2["expectedSessionRuntimeOwnership"]
      > & { model: "native"; auth: "native" };
      thinkLevel?: AgentHarnessAttemptParamsV2["thinkLevel"];
    });
export type AgentHarnessSessionRuntimeParamsV1 = Omit<
  AgentHarnessAttemptParamsV2,
  "prompt" | "sessionFile" | "model" | "authStorage" | "modelRegistry" | "thinkLevel" | "timeoutMs"
> & { model?: AgentHarnessAttemptParamsV2["model"] };

export type AgentHarnessSessionPreparationV1 = {
  version: 1;
  purpose: "mcp-app";
  params: AgentHarnessSessionRuntimeParamsV1;
  run: <T>(operation: () => Promise<T>) => Promise<T>;
};

export type AgentHarnessAttemptResult =
  | AgentHarnessCanonicalAttemptResult
  | AgentHarnessLegacyAttemptResult;
export type AgentHarnessSettledTurnFinalizationAttemptParams<
  TAttemptParams extends Omit<AgentHarnessAttemptParams, "thinkLevel"> = AgentHarnessAttemptParams,
> = TAttemptParams extends unknown
  ? Omit<TAttemptParams, "hostCapabilities" | "onSettledTurn"> & { hostCapabilities?: never }
  : never;
type AgentHarnessSettledTurnFinalizationParams<
  TAttemptParams extends Omit<AgentHarnessAttemptParams, "thinkLevel"> = AgentHarnessAttemptParams,
> = {
  attempt: AgentHarnessSettledTurnFinalizationAttemptParams<TAttemptParams>;
  settledAttempt: AgentHarnessCanonicalAttemptResult;
};
export type AgentHarnessSettledTurnFinalizationResult = {
  assistant: import("../../llm/types.js").AssistantHistoryMessage;
  preparedTerminalReply?: PreparedAgentRunTerminalReply;
  usage?: import("../usage.js").NormalizedUsage;
  assistantTranscriptOwned?: boolean;
  assistantTranscriptIdempotencyKey?: string;
  assistantMessageIndex?: number;
  diagnosticTrace?: import("../../infra/diagnostic-trace-context.js").DiagnosticTraceContext;
};
/** @deprecated Use AgentHarnessIsolatedCompletionParamsV2. Remove after 2026-10-12. */
type AgentHarnessIsolatedCompletionParams = {
  provider: string;
  modelId: string;
  model: import("../../llm/types.js").Model;
  auth: import("../model-auth-runtime-shared.js").ResolvedProviderAuth;
  sourceAuthFingerprint?: string;
  config: import("../../config/types.openclaw.js").OpenClawConfig;
  agentId: string;
  agentDir: string;
  workspaceDir: string;
  systemPrompt: string;
  prompt: string;
  timeoutMs: number;
  abortSignal?: AbortSignal;
  assertCurrent?: () => void;
  thinkLevel?: import("../../auto-reply/thinking.js").ThinkLevel;
  outputTextPolicy?: "strict-visible";
  onRequestComplete?: (durationMs: number) => void;
  onResult?: (result: AgentHarnessIsolatedCompletionResult) => void;
  streamParams?: {
    maxTokens?: number;
    temperature?: number;
  };
  /** Internal defaults may be omitted when the selected auth route cannot honor them. */
  streamParamsMode?: "preferred";
};
export type AgentHarnessIsolatedCompletionAuthorization =
  | {
      owner: "host";
      model: import("../../llm/types.js").Model;
      auth: import("../model-auth-runtime-shared.js").ResolvedProviderAuth;
      sourceAuthFingerprint?: string;
    }
  | {
      owner: "harness";
      plan: import("../runtime-plan/types.js").AgentRuntimeAuthPlan;
      authProfileStore: import("../auth-profiles/types.js").AuthProfileStore;
    };
export type AgentHarnessIsolatedCompletionParamsV2 = Omit<
  AgentHarnessIsolatedCompletionParams,
  "model" | "auth" | "sourceAuthFingerprint"
> & {
  authorization: AgentHarnessIsolatedCompletionAuthorization;
  outputSchema?: import("../../shared/json-schema.types.js").JsonSchemaObject;
  purpose?: import("../isolated-completion-purpose.js").IsolatedCompletionPurpose;
  allowProcessReuse?: boolean;
};
export type AgentHarnessIsolatedCompletionResult = {
  assistant: import("../../llm/types.js").AssistantMessage;
};
export type AgentHarnessAuthBindingFingerprintParams = {
  authProfileId: string;
  authProfileStore: import("../auth-profiles/types.js").AuthProfileStore;
  agentDir: string;
  config?: import("../../config/types.openclaw.js").OpenClawConfig;
};
/**
 * @deprecated Use {@link AgentHarnessSideQuestionParamsV2}. This compatibility
 * contract is retained through 2026-10-12.
 */
export type AgentHarnessSideQuestionParams = {
  hostCapabilities?: AgentHarnessHostCapabilities;
  sandbox?: import("../sandbox/types.js").SandboxContext | null;
  preparedModelRuntime?: import("../prepared-model-runtime.types.js").PreparedModelRuntimeSnapshot;
  cfg: import("../../config/types.openclaw.js").OpenClawConfig;
  agentDir: string;
  provider: string;
  model: string;
  runtimeModel?: import("openclaw/plugin-sdk/llm").Model<import("openclaw/plugin-sdk/llm").Api>;
  preparedRuntimeAuth: {
    plan: import("../runtime-plan/types.js").AgentRuntimeAuthPlan;
    authProfileStore: import("../auth-profiles/types.js").AuthProfileStore;
    authStorage: import("../sessions/index.js").AuthStorage;
    modelRegistry: import("../sessions/index.js").ModelRegistry;
    resolvedApiKey?: string;
  };
  question: string;
  toolCalls?: "deny";
  images?: import("../../llm/types.js").ImageContent[];
  sessionEntry: import("../../config/sessions.js").SessionEntry;
  sessionStore?: Record<string, import("../../config/sessions.js").SessionEntry>;
  sessionKey?: string;
  storePath?: string;
  resolvedThinkLevel?: import("../../auto-reply/thinking.js").ThinkLevel;
  resolvedReasoningLevel: import("../../auto-reply/thinking.js").ReasoningLevel;
  blockReplyChunking?: import("../embedded-agent-block-chunker.js").BlockReplyChunking;
  resolvedBlockStreamingBreak?: "text_end" | "message_end";
  opts?: import("../../auto-reply/get-reply-options.types.js").GetReplyOptions;
  isNewSession: boolean;
  sessionId: string;
  sessionFile: string;
  sandboxSessionKey?: string;
  agentId?: string;
  workspaceDir?: string;
  messageChannel?: string;
  messageProvider?: string;
  chatType?: import("../../channels/chat-type.js").ChatType;
  agentAccountId?: string;
  messageTo?: string;
  messageThreadId?: string | number;
  chatId?: string;
  messageActionTurnCapability?: string;
  groupId?: string | null;
  groupChannel?: string | null;
  groupSpace?: string | null;
  memberRoleIds?: string[];
  spawnedBy?: string | null;
  senderId?: string | null;
  senderName?: string | null;
  senderUsername?: string | null;
  senderE164?: string | null;
  senderIsOwner?: boolean;
  currentChannelId?: string;
  toolsAllow?: string[];
  authProfileId?: string;
  authProfileIdSource?: "auto" | "user";
};
type AgentHarnessSideQuestionRequest = {
  prompt: string;
  prependContext?: string;
  appendContext?: string;
  images?: Array<import("../../llm/types.js").ImageContent & { displayName?: string }>;
};

export type AgentHarnessSideQuestionParamsV2 = AgentHarnessSideQuestionParams & {
  hostCapabilities: AgentHarnessHostCapabilities;
  prepareIsolatedSideQuestion?: () => Promise<
    | { kind: "handled"; result: AgentHarnessSideQuestionResult }
    | {
        kind: "completion";
        params: AgentHarnessIsolatedCompletionParamsV2;
        messages: import("../../llm/types.js").Message[];
        images: import("../../llm/types.js").ImageContent[];
        prepareRequest: (
          request: AgentHarnessSideQuestionRequest,
        ) => Promise<AgentHarnessSideQuestionRequest>;
      }
  >;
  expectedSessionRuntimeOwnership?: InternalEmbeddedRunAttemptParams["expectedSessionRuntimeOwnership"];
  preparedWebSearchPolicy?: InternalEmbeddedRunAttemptParams["preparedWebSearchPolicy"];
};
export type AgentHarnessSideQuestionResult = {
  text: string;
  usage?: import("../usage.js").NormalizedUsage;
};
type LegacyAgentHarnessCompactParams = Omit<
  import("../embedded-agent-runner/compact.types.js").CompactEmbeddedAgentSessionParams,
  "toolsAllow"
> & { toolsAllow?: string[] };
export type AgentHarnessCompactParams<Version extends 1 | 2 = 1> = Version extends 2
  ? LegacyAgentHarnessCompactParams & {
      hostCapabilities: Readonly<
        Pick<AgentHarnessHostCapabilities, "kind" | "version" | "assertActive"> &
          Required<Pick<AgentHarnessHostCapabilities, "retainSourceAuthority">>
      >;
    }
  : LegacyAgentHarnessCompactParams;
export type AgentHarnessCompactParamsV2 = AgentHarnessCompactParams<2>;
export type AgentHarnessCompactResult =
  import("../embedded-agent-runner/types.js").EmbeddedAgentCompactResult;
export type AgentHarnessNativeCompactionRequest = "after_context_engine" | "required_preflight";
export type AgentHarnessNativeCompactionParams<Version extends 1 | 2 = 1> =
  AgentHarnessCompactParams<Version> & {
    nativeCompactionRequest: AgentHarnessNativeCompactionRequest;
  };
export type AgentHarnessNativeCompaction = (
  params: AgentHarnessNativeCompactionParams,
) => Promise<AgentHarnessCompactResult | undefined>;
export type AgentHarnessRegistrationOptions = {
  nativeCompaction?: AgentHarnessNativeCompaction;
};
export type AgentHarnessResetParams = {
  agentId?: string;
  sessionId?: string;
  sessionKey?: string;
  sessionFile?: string;
  reason?: "new" | "reset" | "idle" | "daily" | "compaction" | "deleted" | "unknown";
};

export type AgentHarnessSessionForkFailureCode =
  | "steer-message"
  | "in-progress-turn"
  | "drift-mismatch"
  | "upstream-unavailable";

export type AgentHarnessSessionForkParams = {
  targetKey: string;
  sandbox?: "required";
  source: {
    agentId: string;
    sessionId: string;
    sessionKey: string;
    storePath: string;
    entryId: string;
  };
  upstream: {
    catalogId: string;
    hostId: string;
    kind: import("../../plugins/session-catalog.js").SessionUpstreamKind;
    threadId: string;
    ref: import("../../plugins/session-catalog.js").SessionUpstreamJsonValue;
  };
};

type AgentHarnessSessionForkParamsV2 = AgentHarnessSessionForkParams & {
  assertCurrent: () => void;
};

export type AgentHarnessSessionForkResult =
  | {
      status: "created";
      key: string;
      editorText?: string;
    }
  | {
      status: "failed";
      code: AgentHarnessSessionForkFailureCode;
      message: string;
    };

export type AgentHarnessResultClassification =
  | "ok"
  | NonNullable<AgentHarnessAttemptResult["agentHarnessResultClassification"]>;

export type AgentHarnessDeliveryDefaults = {
  visibleReplies?: "automatic" | "message_tool";
  /**
   * @deprecated Use visibleReplies. Kept for existing harness plugins.
   */
  sourceVisibleReplies?: "automatic" | "message_tool";
};

export type DevicePlacementRequirement = {
  requiredNodeCommands: readonly string[];
  consumesWorkerSlot: boolean;
};

export type AgentHarnessSessionDeletionParams = {
  initialization?: import("../../sessions/session-initialization.js").SessionInitialization;
  agentId: string;
  sessionKey: string;
  sessionId: string;
  lifecycleRevision?: string;
  assertCurrent: () => void;
};

export type AgentHarnessSessionDeletionMutation = {
  /**
   * @deprecated Durable Gateway operations run unbound cleanup after worker acknowledgement. Use
   * createNativeSessionBindingLifecycleV2 for stored bindings or
   * createNativeSessionCommitFinalizer for cleanup.
   */
  commit: () => void;
  /**
   * @deprecated Durable Gateway operations skip unbound rollback.
   * Offline maintenance, incognito deletion and incognito resets can still call it.
   */
  rollback: () => void;
};

type AgentHarnessSessionContextResetParams = Omit<
  AgentHarnessSessionDeletionParams,
  "initialization"
> & {
  previousSessionId?: string;
};

type AgentHarnessMcpCatalogParams = {
  config: OpenClawConfig;
  agentId: string;
  sessionId: string;
  sessionKey: string;
  workspaceDir: string;
  mcpServerNames: readonly string[];
  toolOverrides?: Pick<SessionToolOverrides, "mcpServers" | "mcpToolsDeny">;
};

export type AgentHarnessModelCatalogParams = {
  config: OpenClawConfig;
  agentId: string;
  agentDir: string;
  workspaceDir: string;
  configuredModelRefs?: readonly ModelRef[];
  providerIds?: readonly string[];
  /** Request discovery without leaving a conversation in native history. */
  isolatedLookup?: true;
};

export type AgentHarnessModelCatalogResult =
  | readonly import("../model-catalog.types.js").ModelCatalogEntry[]
  | {
      entries: readonly import("../model-catalog.types.js").ModelCatalogEntry[];
      outcomes?: readonly import("../../plugins/provider-catalog-outcome.js").ProviderCatalogOutcome[];
      /**
       * Decline isolated discovery without changing the published catalog.
       * `declined` tells the user, in one sentence, what makes it possible.
       */
      isolatedLookup?: { declined: string } | "runtime-unavailable";
    };

export type AgentHarnessDescendantCancellationResult = {
  killed: number;
  errors?: readonly unknown[];
  cancelledRequesters: Array<{
    agentId: string;
    sessionKey: string;
    sessionId: string;
    lifecycleRevision?: string;
    requesterTurnRunId: string;
  }>;
};

type AgentHarnessSetupVerificationContext = {
  config: OpenClawConfig;
  provider: string;
  modelId: string;
  workspaceDir: string;
  signal: AbortSignal;
  assertCurrent: () => void;
};

type AgentHarnessSignInContext = {
  openUrl: (url: string) => Promise<void>;
  prompt: (message: string, signal?: AbortSignal) => Promise<string>;
  signal: AbortSignal;
  assertCurrent: () => void;
};

type AgentHarnessContract<
  TAttemptParams extends Omit<AgentHarnessAttemptParams, "thinkLevel"> = AgentHarnessAttemptParams,
  TSideQuestionParams extends AgentHarnessSideQuestionParams = AgentHarnessSideQuestionParams,
> = {
  id: string;
  label: string;
  pluginId?: string;
  autoSelection?: { providerIds: readonly string[] };
  cloudPlacement?: { mode: "remote-exec"; devicePlacement?: DevicePlacementRequirement };
  workspaceEnvironment?: { kind: "provider-hosted"; label: string };
  delegatedExecutionPluginIds?: readonly string[];
  contextEngineHostCapabilities?: readonly import("../../context-engine/types.js").ContextEngineHostCapability[];
  routeSupport?: AgentHarnessRouteSupport;
  deliveryDefaults?: AgentHarnessDeliveryDefaults;
  executionEnvironment?: "host-only";
  conversationToolPolicySupport?: "exact";
  nativeModelPolicySupport?: "exact";
  promptProjection?: "captures" | "external";
  conversationToolPolicySafeDenyTools?: readonly string[];
  conversationToolPolicyNativeTools?: readonly string[];
  supports(ctx: AgentHarnessSupportContext): AgentHarnessSupport;
  verifySetup?(ctx: AgentHarnessSetupVerificationContext): Promise<void>;
  signIn?(ctx: AgentHarnessSignInContext): Promise<void>;
  /**
   * Synchronous private ownership read; no discovery, auth loading, or native connection setup.
   * @deprecated Implement resolveSessionRuntimeOwnershipAsync. Supported through 2026-12-31. Removal in the first January 2027 stable release.
   */
  resolveSessionRuntimeOwnership?(params: {
    config?: OpenClawConfig;
    agentId?: string;
    sessionId: string;
    sessionKey?: string;
    storePath?: string;
    readPreviousSessionId?: () => string | undefined;
    assertCurrent: () => void;
  }): AgentHarnessSessionRuntimeOwnership | undefined;
  resolveSessionRuntimeOwnershipAsync?(params: {
    version: 2;
    config?: OpenClawConfig;
    agentId?: string;
    sessionId: string;
    sessionKey?: string;
    storePath?: string;
    readPreviousSessionId: () => Promise<string | undefined>;
    assertCurrent: () => void;
  }): Promise<AgentHarnessSessionRuntimeOwnership | undefined>;
  readNativeSubagents?(params: {
    agentId: string;
    sessionKey: string;
    sessionId: string;
    lifecycleRevision?: string;
    storePath: string;
    assertCurrent: () => void;
  }): Promise<AgentHarnessNativeSubagents | undefined>;
  authBootstrap?: "harness";
  resolveScheduledAuthProfileId?(
    authority: import("../../cron/runtime-authority.js").CronRuntimeAuthority,
  ): Promise<string | undefined>;
  supportsTurnScopedToolRestrictions?: boolean;
  runAttempt(params: TAttemptParams): Promise<AgentHarnessAttemptResult>;
  finalizeSettledTurn?(
    params: AgentHarnessSettledTurnFinalizationParams<TAttemptParams>,
  ): Promise<AgentHarnessSettledTurnFinalizationResult>;
  /** @deprecated Implement runIsolatedCompletionV2. Remove after 2026-10-12. */
  runIsolatedCompletion?(
    params: AgentHarnessIsolatedCompletionParams,
  ): Promise<AgentHarnessIsolatedCompletionResult>;
  runIsolatedCompletionV2?(
    params: AgentHarnessIsolatedCompletionParamsV2,
  ): Promise<AgentHarnessIsolatedCompletionResult>;
  resolveIsolatedCompletionRuntime?(params: {
    authorizationOwner: AgentHarnessIsolatedCompletionAuthorization["owner"];
  }): "openclaw" | "self";

  runSideQuestion?(params: TSideQuestionParams): Promise<AgentHarnessSideQuestionResult>;

  classify?(
    result: AgentHarnessAttemptResult,
    ctx: TAttemptParams,
  ): AgentHarnessResultClassification | undefined;

  compact?(params: AgentHarnessCompactParams): Promise<AgentHarnessCompactResult | undefined>;

  reset?(params: AgentHarnessResetParams): Promise<void> | void;
  withDescendantCancellation?<T>(
    this: void,
    params: Omit<AgentHarnessSessionDeletionParams, "initialization"> & {
      requesterTurnRunId?: string;
      acceptsRequest: (
        custody: import("../../infra/exec-request-context.js").ExecRequestCustody | undefined,
      ) => boolean;
    },
    run: (cancel: () => Promise<AgentHarnessDescendantCancellationResult>) => Promise<T>,
  ): Promise<T>;
  withSessionContextReset?<T>(
    this: void,
    params: AgentHarnessSessionContextResetParams,
    run: (mutation: AgentHarnessSessionDeletionMutation) => Promise<T>,
  ): Promise<T>;
  withSessionDeletion?<T>(
    this: void,
    params: AgentHarnessSessionDeletionParams,
    run: (mutation: AgentHarnessSessionDeletionMutation) => Promise<T>,
  ): Promise<T>;
  dispose?(): Promise<void> | void;

  /**
   * @deprecated Use sessionForkV2. This legacy fork contract remains
   * source-compatible through 2026-10-12.
   */
  sessionFork?: {
    upstreamKinds: readonly import("../../plugins/session-catalog.js").SessionUpstreamKind[];
    fork(params: AgentHarnessSessionForkParams): Promise<AgentHarnessSessionForkResult>;
  };
  sessionForkV2?: {
    executionEnvironment?: "host-only";
    upstreamKinds: readonly import("../../plugins/session-catalog.js").SessionUpstreamKind[];
    fork(params: AgentHarnessSessionForkParamsV2): Promise<AgentHarnessSessionForkResult>;
  };

  runtimeArtifact?: {
    validate(binding: AgentHarnessRuntimeArtifactBinding): Promise<boolean>;
  };

  authBinding?: {
    fingerprint(params: AgentHarnessAuthBindingFingerprintParams): Promise<string | undefined>;
  };

  fetchUsageSnapshot?: (
    ctx: import("../../plugins/provider-runtime.types.js").ProviderFetchUsageSnapshotContext,
  ) =>
    | Promise<
        import("../../infra/provider-usage.types.js").ProviderUsageSnapshot | null | undefined
      >
    | import("../../infra/provider-usage.types.js").ProviderUsageSnapshot
    | null
    | undefined;

  loadMcpToolCatalog?(params: AgentHarnessMcpCatalogParams): Promise<McpToolCatalog | undefined>;

  acquireMcpAppRuntime?(
    params: AgentHarnessMcpCatalogParams & {
      assertCurrent: () => void;
      appRequester?: import("../agent-bundle-mcp-types.js").McpAppRequesterIdentity;
      prepareSession?: () => Promise<AgentHarnessSessionPreparationV1>;
    },
  ): Promise<import("../agent-bundle-mcp-types.js").SessionMcpRuntimeLease | undefined>;

  modelCatalogProviderIds?: readonly string[];
  /** Opt in to catalog discovery that can run without leaving native history. */
  isolatedModelCatalogLookup?: true;
  /** Check enablement and installation without starting a process. */
  isModelCatalogRuntimeAvailable?(): boolean;
  loadModelCatalog?(
    params: AgentHarnessModelCatalogParams,
  ): Promise<AgentHarnessModelCatalogResult>;
  filterModelServiceTiers?(params: {
    config: OpenClawConfig;
    agentId?: string;
    provider: string;
    modelId: string;
    serviceTiers: readonly string[];
  }): readonly string[];
  readModelCatalogReadiness?(
    params: AgentHarnessModelCatalogParams & { provider: string; modelId: string },
  ): { accountType: string; authMode?: string } | undefined;
};

/**
 * @deprecated Implement AgentHarnessV2. This registration contract remains
 * source-compatible for existing plugins through 2026-10-12.
 */
export type AgentHarness = AgentHarnessContract;

export type AgentHarnessV2 = AgentHarnessContract<
  AgentHarnessAttemptParamsV2,
  AgentHarnessSideQuestionParamsV2
>;

export type AgentHarnessV3 = Omit<
  AgentHarnessContract<AgentHarnessAttemptParamsV3, AgentHarnessSideQuestionParamsV2>,
  "runAttempt" | "classify" | "finalizeSettledTurn"
> & {
  attemptContractVersion: 3;
  runAttempt: (params: AgentHarnessAttemptParamsV3) => Promise<AgentHarnessAttemptResult>;
  classify?: (
    result: AgentHarnessAttemptResult,
    ctx: AgentHarnessAttemptParamsV3,
  ) => AgentHarnessResultClassification | undefined;
  finalizeSettledTurn?: (
    params: AgentHarnessSettledTurnFinalizationParams<AgentHarnessAttemptParamsV3>,
  ) => Promise<AgentHarnessSettledTurnFinalizationResult>;
};

export function hasAgentHarnessThinkingLevel<
  T extends { thinkLevel?: AgentHarnessAttemptParamsV2["thinkLevel"] },
>(params: T): params is T & Pick<AgentHarnessAttemptParamsV2, "thinkLevel"> {
  return params.thinkLevel !== undefined;
}

export function isAgentHarnessV3(harness: AgentHarnessImplementation): harness is AgentHarnessV3 {
  return "attemptContractVersion" in harness && harness.attemptContractVersion === 3;
}

export type AgentHarnessLegacyImplementation<
  T extends AgentHarness | AgentHarnessV2 = AgentHarness | AgentHarnessV2,
> = T & { attemptContractVersion?: never };

export type AgentHarnessImplementation = AgentHarnessLegacyImplementation | AgentHarnessV3;

export type RegisteredAgentHarness = {
  harness: AgentHarnessImplementation;
  ownerPluginId?: string;
};

export function harnessSupportsTurnScopedToolRestrictions(
  harness?: Pick<AgentHarness, "supportsTurnScopedToolRestrictions"> | null,
): boolean {
  return harness?.supportsTurnScopedToolRestrictions === true;
}
