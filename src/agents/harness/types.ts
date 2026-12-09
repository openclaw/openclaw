// Harness contracts depend on the model-ref data shape, not its runtime normalization.
import type { ProviderModelRef as ModelRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import type { NativeSubagentsSnapshot } from "../../../packages/gateway-protocol/src/schema/native-subagents.js";
import type { SessionToolOverrides } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
/**
 * Public native agent harness contracts and capability shapes.
 */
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

/** Private native ownership, not execution authority or credential readiness. */
export type AgentHarnessSessionRuntimeOwnership = {
  model: "native";
  auth: "native" | "host";
  /** Actual native selection, only when both facts are known from the same binding. */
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
    /** Configured native command route admitted by the host; not a credential health probe. */
    nativeCommandAuth?: { runtimeId: string };
    api?: string;
    baseUrl?: string;
    azureApiVersion?: string;
    /** Secret-free projection of request behavior a native harness must reproduce. */
    requestTransportOverrides?: ProviderRouteOverridePresence;
    /** Authored endpoints that a native runtime must reproduce. */
    endpointOverrides?: ProviderRouteOverridePresence;
    /** Provider-owned native-runtime compatibility for the prepared route. */
    runtimePolicy?: ProviderModelRouteRuntimePolicy;
    /** Secret-free auth source the native runtime must reproduce for this attempt. */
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
      /** Lossless host fallback when this harness cannot reproduce the prepared request. */
      fallbackRuntime?: "openclaw";
    };

/** Activation facts and model-route rules for read-only selection without a plugin call. */
export type AgentHarnessRouteSupport = {
  runtimeId: string;
  runtimeName: string;
  providerIds: readonly string[];
  routeOptionalProviderIds?: readonly string[];
  unobservedModelProvider?: string;
  acceptsNativeCommand?: boolean;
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
  | "sessionReadScopeKey"
  | "blindPrompt"
  | "assistantErrorTranscript"
  | "contextEngineLogicalTurnLease"
  | "onContextEngineTurnCandidate"
  | "trajectoryRecorder"
  | "inputAttachmentMedia"
  | "supportsTurnScopedToolRestrictions"
  | "onSettledTurn"
> & {
  /** Awaited in the original attempt scope; core alone decides whether to capture. */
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
/** Current host-prepared attempt contract for agent harnesses. */
export type AgentHarnessAttemptParamsV2 = AgentHarnessAttemptParamsBase & {
  hostCapabilities: AgentHarnessHostCapabilities;
};
/** Native-auth attempts preserve an omitted request for the runtime's own default. */
export type AgentHarnessAttemptParamsV3 =
  | AgentHarnessAttemptParamsV2
  | (Omit<AgentHarnessAttemptParamsV2, "thinkLevel" | "expectedSessionRuntimeOwnership"> & {
      expectedSessionRuntimeOwnership: NonNullable<
        AgentHarnessAttemptParamsV2["expectedSessionRuntimeOwnership"]
      > & { model: "native"; auth: "native" };
      thinkLevel?: AgentHarnessAttemptParamsV2["thinkLevel"];
    });
/** Data and admitted authority needed to prepare a native session, without a model turn. */
export type AgentHarnessSessionRuntimeParamsV1 = Omit<
  AgentHarnessAttemptParamsV2,
  "prompt" | "sessionFile" | "model" | "authStorage" | "modelRegistry" | "thinkLevel" | "timeoutMs"
> & { model?: AgentHarnessAttemptParamsV2["model"] };

/** A new operation, not an optional-authority path through the shipped attempt contract. */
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
  /** Fully prepared attempt context for the isolated finalization operation. */
  attempt: AgentHarnessSettledTurnFinalizationAttemptParams<TAttemptParams>;
  /** Settled result whose completed tool transcript needs a final visible answer. */
  settledAttempt: AgentHarnessCanonicalAttemptResult;
};
export type AgentHarnessSettledTurnFinalizationResult = {
  /** Completed answer projected from the isolated attempt; stored usage may lack a price. */
  assistant: import("../../llm/types.js").AssistantHistoryMessage;
  preparedTerminalReply?: PreparedAgentRunTerminalReply;
  /** Normalized usage for the finalization model call only. */
  usage?: import("../usage.js").NormalizedUsage;
  /** True when the harness already persisted the assistant into the application transcript. */
  assistantTranscriptOwned?: boolean;
  /** Exact idempotency key for the harness-owned assistant transcript row. */
  assistantTranscriptIdempotencyKey?: string;
  /** Assistant stream generation index used to correlate final reply delivery. */
  assistantMessageIndex?: number;
  diagnosticTrace?: import("../../infra/diagnostic-trace-context.js").DiagnosticTraceContext;
};
/** @deprecated Use AgentHarnessIsolatedCompletionParamsV2. Remove after 2026-10-12. */
type AgentHarnessIsolatedCompletionParams = {
  /** Logical provider selected by the caller before harness dispatch. */
  provider: string;
  /** Logical model id selected by the caller before harness dispatch. */
  modelId: string;
  /** Exact prepared transport model; harnesses must not resolve another route. */
  model: import("../../llm/types.js").Model;
  /** Exact prepared credential; harnesses must not rotate or substitute it. */
  auth: import("../model-auth-runtime-shared.js").ResolvedProviderAuth;
  /** Non-reversible proof of the prepared credential owner when available. */
  sourceAuthFingerprint?: string;
  config: import("../../config/types.openclaw.js").OpenClawConfig;
  agentId: string;
  agentDir: string;
  workspaceDir: string;
  systemPrompt: string;
  prompt: string;
  timeoutMs: number;
  abortSignal?: AbortSignal;
  /** Revalidate after preparation and before credential or inference I/O, including retries. */
  assertCurrent?: () => void;
  thinkLevel?: import("../../auto-reply/thinking.js").ThinkLevel;
  /** Do not recover ambiguous reasoning as visible text; an empty visible result is valid. */
  outputTextPolicy?: "strict-visible";
  /** Report inference dispatch through settlement, excluding preparation and cleanup. */
  onRequestComplete?: (durationMs: number) => void;
  /** Observe the returned assistant before cancellation/output rejection; never grants acceptance. */
  onResult?: (result: AgentHarnessIsolatedCompletionResult) => void;
  streamParams?: {
    maxTokens?: number;
    temperature?: number;
  };
};
export type AgentHarnessIsolatedCompletionAuthorization =
  | {
      /** OpenClaw resolved the exact transport model and credential before handoff. */
      owner: "host";
      model: import("../../llm/types.js").Model;
      auth: import("../model-auth-runtime-shared.js").ResolvedProviderAuth;
      /** Non-reversible proof of the prepared credential owner when available. */
      sourceAuthFingerprint?: string;
    }
  | {
      /** The selected harness owns credential resolution for this prepared route. */
      owner: "harness";
      plan: import("../runtime-plan/types.js").AgentRuntimeAuthPlan;
      /** Credential snapshot restricted to the single profile selected for this call. */
      authProfileStore: import("../auth-profiles/types.js").AuthProfileStore;
    };
export type AgentHarnessIsolatedCompletionParamsV2 = Omit<
  AgentHarnessIsolatedCompletionParams,
  "model" | "auth" | "sourceAuthFingerprint"
> & {
  authorization: AgentHarnessIsolatedCompletionAuthorization;
  /** Advisory final-output schema; harnesses without native support may ignore it. */
  outputSchema?: import("../../shared/json-schema.types.js").JsonSchemaObject;
};
export type AgentHarnessIsolatedCompletionResult = {
  /** The single assistant completion. Core rejects tool-shaped or failed results. */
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
  /** Host-bound authority for this admitted side execution; contains no public token fields. */
  hostCapabilities?: AgentHarnessHostCapabilities;
  /** Host-resolved sandbox snapshot for this side execution. */
  sandbox?: import("../sandbox/types.js").SandboxContext | null;
  /** Prepared plugin/model generation that owns this side execution. */
  preparedModelRuntime?: import("../prepared-model-runtime.types.js").PreparedModelRuntimeSnapshot;
  cfg: import("../../config/types.openclaw.js").OpenClawConfig;
  agentDir: string;
  provider: string;
  model: string;
  runtimeModel?: import("openclaw/plugin-sdk/llm").Model<import("openclaw/plugin-sdk/llm").Api>;
  /** One atomic route/profile/store snapshot prepared before native dispatch. */
  preparedRuntimeAuth: {
    plan: import("../runtime-plan/types.js").AgentRuntimeAuthPlan;
    authProfileStore: import("../auth-profiles/types.js").AuthProfileStore;
    authStorage: import("../sessions/index.js").AuthStorage;
    modelRegistry: import("../sessions/index.js").ModelRegistry;
    /** Resolved host credential for an immutable API-key route only. */
    resolvedApiKey?: string;
  };
  question: string;
  /** Preserve tool definitions but reject all tool execution in this side question. */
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

/** Current side-question contract for hosts that always provide closure-bound authority. */
export type AgentHarnessSideQuestionParamsV2 = AgentHarnessSideQuestionParams & {
  hostCapabilities: AgentHarnessHostCapabilities;
  /** Prepare sanitized context and exact auth for a fresh tool-free side completion.
   * The host retains transcript/fork ownership; new calls fail after this side execution closes.
   */
  prepareIsolatedSideQuestion?: () => Promise<
    | { kind: "handled"; result: AgentHarnessSideQuestionResult }
    | {
        kind: "completion";
        params: AgentHarnessIsolatedCompletionParamsV2;
        messages: import("../../llm/types.js").Message[];
        images: import("../../llm/types.js").ImageContent[];
        /** Apply the host's final request policy inside the completion deadline. */
        prepareRequest: (
          request: AgentHarnessSideQuestionRequest,
        ) => Promise<AgentHarnessSideQuestionRequest>;
      }
  >;
  /** Non-authorizing native ownership captured before model and auth preparation. */
  expectedSessionRuntimeOwnership?: InternalEmbeddedRunAttemptParams["expectedSessionRuntimeOwnership"];
  /** Core-prepared search policy, bound to the side question's model and requester facts. */
  preparedWebSearchPolicy?: InternalEmbeddedRunAttemptParams["preparedWebSearchPolicy"];
};
export type AgentHarnessSideQuestionResult = {
  text: string;
  /** Aggregate billed usage for the side question, including native tool-loop calls. */
  usage?: import("../usage.js").NormalizedUsage;
};
type LegacyAgentHarnessCompactParams =
  import("../embedded-agent-runner/compact.types.js").CompactEmbeddedAgentSessionParams;
/** Select version 2 for required host authority; the default preserves registered legacy callbacks. */
export type AgentHarnessCompactParams<Version extends 1 | 2 = 1> = Version extends 2
  ? LegacyAgentHarnessCompactParams & {
      hostCapabilities: Readonly<
        Pick<AgentHarnessHostCapabilities, "kind" | "version" | "assertActive"> &
          Required<Pick<AgentHarnessHostCapabilities, "retainSourceAuthority">> & {
            /** Summarize an exact host-selected chat window without owning transcript writes. */
            compactTranscript?: (
              summarize: import("./transcript-checkpoint.js").SummarizeHarnessCheckpoint,
            ) => Promise<AgentHarnessCompactResult>;
          }
      >;
    }
  : LegacyAgentHarnessCompactParams;
/** Current compaction implementation contract; registered legacy callbacks remain source-compatible. */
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
  /**
   * Registers the Codex-only native preflight bridge in host-owned registry
   * metadata. Arbitrary properties on the public harness never grant it.
   */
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
  /** Creator-owned isolation floor resolved by the trusted Gateway request. */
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

/** Current fork contract for harnesses that can fence native side effects. */
type AgentHarnessSessionForkParamsV2 = AgentHarnessSessionForkParams & {
  /** Revalidate immediately before native side effects; this authority closes when fork settles. */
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
  /** Default visible-reply policy when config does not override the harness. */
  visibleReplies?: "automatic" | "message_tool";
  /**
   * @deprecated Use visibleReplies. Kept for existing harness plugins.
   */
  sourceVisibleReplies?: "automatic" | "message_tool";
};

/** Exact node authority and worker capacity required by one paired-device runtime. */
export type DevicePlacementRequirement = {
  requiredNodeCommands: readonly string[];
  consumesWorkerSlot: boolean;
};

export type AgentHarnessSessionDeletionParams = {
  /** Present only during the exact host initializer's guarded rollback. */
  initialization?: import("../../sessions/session-initialization.js").SessionInitialization;
  agentId: string;
  sessionKey: string;
  sessionId: string;
  lifecycleRevision?: string;
  /** Revalidate the captured registry, harness, and operation before each side effect. */
  assertCurrent: () => void;
};

/**
 * Direct, unbound commit/rollback callbacks are deprecated and will be removed
 * after an announced stable deprecation period. Use createNativeSessionBindingLifecycleV2 for
 * reversible stored bindings or createNativeSessionCommitFinalizer for
 * commit-only cleanup from openclaw/plugin-sdk/agent-harness-session-runtime.
 * Factory-produced participants remain supported by this contract.
 */
export type AgentHarnessSessionDeletionMutation = {
  /**
   * @deprecated Opaque callbacks run after durable session commit. Use
   * createNativeSessionBindingLifecycleV2 for stored bindings or
   * createNativeSessionCommitFinalizer for cleanup.
   */
  commit: () => void;
  /** @deprecated Opaque callbacks no longer run before commit, so their rollback is unused. */
  rollback: () => void;
};

type AgentHarnessSessionContextResetParams = Omit<
  AgentHarnessSessionDeletionParams,
  "initialization"
> & {
  /** Exact recorded predecessor may still own native context after interrupted compaction. */
  previousSessionId?: string;
};

type AgentHarnessMcpCatalogParams = {
  config: OpenClawConfig;
  agentId: string;
  sessionId: string;
  sessionKey: string;
  workspaceDir: string;
  /** OpenClaw-configured servers whose session policy this harness can enforce. */
  mcpServerNames: readonly string[];
  toolOverrides?: Pick<SessionToolOverrides, "mcpServers" | "mcpToolsDeny">;
};

export type AgentHarnessModelCatalogParams = {
  config: OpenClawConfig;
  agentId: string;
  agentDir: string;
  workspaceDir: string;
  configuredModelRefs?: readonly ModelRef[];
  /** Requested discovery scope; omitted for unscoped picker enumeration. */
  providerIds?: readonly string[];
};

export type AgentHarnessModelCatalogResult =
  | readonly import("../model-catalog.types.js").ModelCatalogEntry[]
  | {
      entries: readonly import("../model-catalog.types.js").ModelCatalogEntry[];
      outcomes?: readonly import("../../plugins/provider-catalog-outcome.js").ProviderCatalogOutcome[];
    };

export type AgentHarnessDescendantCancellationResult = {
  killed: number;
  /** Settlement failures do not erase already acknowledged sibling cancellations. */
  errors?: readonly unknown[];
  cancelledRequesters: Array<{
    agentId: string;
    sessionKey: string;
    sessionId: string;
    lifecycleRevision?: string;
    requesterTurnRunId: string;
  }>;
};

/** Activation-only native readiness check; it does not authorize a model turn. */
type AgentHarnessSetupVerificationContext = {
  config: OpenClawConfig;
  /** Canonical configured agent selected by the authenticated setup owner. */
  agentId: string;
  agentDir: string;
  provider: string;
  modelId: string;
  workspaceDir: string;
  signal: AbortSignal;
  /** Revalidate the setup owner after awaits and before native I/O. */
  assertCurrent: () => void;
  /**
   * Bind the exact pending generation once. "inference" reports a successful
   * model test previously authorized in this setup flow, not permission to run one here.
   */
  bindEnrollmentGeneration: (generation: string, evidence?: { verification: "inference" }) => void;
  /** Pending enrollment to check; never select a previous account instead. */
  pendingEnrollmentGeneration?: string;
};

type AgentHarnessSignInContext = {
  /** Shows a sign-in page link to the person in the setup dialog; never to a model. */
  openUrl: (url: string) => Promise<void>;
  /** Asks the person for text, such as the code or address shown after sign-in; `signal` retires the question. */
  prompt: (message: string, signal?: AbortSignal) => Promise<string>;
  /** Aborts when the dialog closes, the setup expires or the Gateway stops. */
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
  /**
   * Exhaustive provider ids eligible for automatic selection. Omitting this hint preserves
   * dynamic probing; an empty list marks an explicit-only harness.
   */
  autoSelection?: { providerIds: readonly string[] };
  /** Declares host-owned remote execution and its exact paired-device requirements. */
  cloudPlacement?: { mode: "remote-exec"; devicePlacement?: DevicePlacementRequirement };
  /** Provider-managed workspace presentation, not Gateway worker placement or readiness. */
  workspaceEnvironment?: { kind: "provider-hosted"; label: string };
  /**
   * Plugin ids this harness owner permits to execute its locked sessions.
   * Delegates receive work admission and execution only; session mutation stays owner-only.
   */
  delegatedExecutionPluginIds?: readonly string[];
  /**
   * Context-engine host capabilities provided by this harness during agent
   * runs. Harnesses that omit this are unsupported for engines that declare
   * host requirements.
   */
  contextEngineHostCapabilities?: readonly import("../../context-engine/types.js").ContextEngineHostCapability[];
  /** Optional prepared facts for projections that carry no execution auth. */
  routeSupport?: AgentHarnessRouteSupport;
  deliveryDefaults?: AgentHarnessDeliveryDefaults;
  /** Core must reject containment this runtime cannot implement before invoking it. */
  executionEnvironment?: "host-only";
  /**
   * A host-only V2 harness uses only the attempt's host-authorized tools, with no
   * ambient native tool path, even on resume. Requires exact conversation tool
   * policy. This does not change placement or grant native permission consent.
   */
  hostToolAuthority?: "exclusive";
  /** Ask the host to hold automatic recovery if a durable native attempt did not settle. */
  interruptedRestartRecovery?: "explicit-resume";
  /** Certifies exact runAttempt enforcement; direct-policy-restricted channel side questions fail in core. */
  conversationToolPolicySupport?: "exact";
  /** Certifies binding the actual native model through the host before every inference dispatch. */
  nativeModelPolicySupport?: "exact";
  /**
   * Who builds the model-facing user prompt. `captures`: the harness freezes the prompt
   * projection before every provider dispatch, so a later fallback may never re-capture.
   * `external` (default): a native runtime builds its own prompt; a later fallback keeps
   * the stored transcript text for a turn it sent without a projection.
   */
  promptProjection?: "captures" | "external";
  /**
   * Canonical OpenClaw tool names whose exact denies the harness can also enforce
   * against native equivalents. Every other deny remains fail-closed.
   */
  conversationToolPolicySafeDenyTools?: readonly string[];
  /** OpenClaw tool capabilities an indivisible native surface requires from effective profiles. */
  conversationToolPolicyNativeTools?: readonly string[];
  supports(ctx: AgentHarnessSupportContext): AgentHarnessSupport;
  /**
   * Verify a profileless, harness-owned setup candidate without a model turn.
   * Resolve only after native credentials and the selected model are usable;
   * throw on rejection. Core owns the resulting setup binding and rechecks it
   * before activation. Other inference checks still execute a bounded turn.
   */
  verifySetup?(ctx: AgentHarnessSetupVerificationContext): Promise<void>;
  /** Activate only the pending generation just verified by the exact setup owner. */
  activateSetupEnrollment?(
    ctx: Omit<
      AgentHarnessSetupVerificationContext,
      "bindEnrollmentGeneration" | "pendingEnrollmentGeneration"
    > & { enrollmentGeneration: string },
  ): Promise<{
    rollback: () => Promise<void>;
    assertCurrent: () => void;
  }>;
  /**
   * Sign the native runtime in to its own account during native runtime setup, after
   * permission consent and before enablement is saved. Return at once when it is already
   * signed in. OpenClaw stores nothing from this step.
   */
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
    /** Latest predecessor of this exact physical session; valid only during this invocation. */
    readPreviousSessionId?: () => string | undefined;
    assertCurrent: () => void;
  }): AgentHarnessSessionRuntimeOwnership | undefined;
  /** Worker-backed private ownership read, without discovery or native connection setup. */
  resolveSessionRuntimeOwnershipAsync?(params: {
    version: 2;
    config?: OpenClawConfig;
    agentId?: string;
    sessionId: string;
    sessionKey?: string;
    storePath?: string;
    /** Latest predecessor of this exact physical session; valid only during this invocation. */
    readPreviousSessionId: () => Promise<string | undefined>;
    /** Revalidate the retained caller after awaited work and before returning ownership. */
    assertCurrent: () => void;
  }): Promise<AgentHarnessSessionRuntimeOwnership | undefined>;
  /** Read retained native-child observations without starting or adopting native work. */
  readNativeSubagents?(params: {
    agentId: string;
    sessionKey: string;
    sessionId: string;
    lifecycleRevision?: string;
    storePath: string;
    assertCurrent: () => void;
  }): Promise<AgentHarnessNativeSubagents | undefined>;
  /** Lets this harness resolve forwarded profiles or its own native credentials. */
  authBootstrap?: "harness";
  /**
   * Declares whether this harness supports turn-scoped restrictive tool policies
   * (`toolsAllow: []`), such as OpenClaw's embedded agent runner. Harnesses that define
   * tools only at connection/thread boundaries (like Codex app-server) omit this or set false.
   */
  supportsTurnScopedToolRestrictions?: boolean;
  runAttempt(params: TAttemptParams): Promise<AgentHarnessAttemptResult>;
  /**
   * Produces one final answer from a settled tool transcript without exposing
   * capabilities that can repeat or extend the completed work.
   */
  finalizeSettledTurn?(
    params: AgentHarnessSettledTurnFinalizationParams<TAttemptParams>,
  ): Promise<AgentHarnessSettledTurnFinalizationResult>;
  /** @deprecated Implement runIsolatedCompletionV2. Remove after 2026-10-12. */
  runIsolatedCompletion?(
    params: AgentHarnessIsolatedCompletionParams,
  ): Promise<AgentHarnessIsolatedCompletionResult>;
  /**
   * Runs one fresh prompt-only completion with a literal zero-tool model surface.
   * The harness must fail closed when it cannot enforce that native boundary.
   * Agents API is the documented exception: its restricted sessions may retain
   * service-owned helpers. Callers requiring zero tools must use another runtime.
   */
  runIsolatedCompletionV2?(
    params: AgentHarnessIsolatedCompletionParamsV2,
  ): Promise<AgentHarnessIsolatedCompletionResult>;
  /** Side-effect-free engine selection, shared with this harness's isolated dispatch. */
  resolveIsolatedCompletionRuntime?(params: {
    authorizationOwner: AgentHarnessIsolatedCompletionAuthorization["owner"];
  }): "openclaw" | "self";

  runSideQuestion?(params: TSideQuestionParams): Promise<AgentHarnessSideQuestionResult>;

  classify?(
    result: AgentHarnessAttemptResult,
    ctx: TAttemptParams,
  ): AgentHarnessResultClassification | undefined;

  compact?(params: AgentHarnessCompactParams): Promise<AgentHarnessCompactResult | undefined>;

  /** Throw AgentHarnessSessionCleanupError when required cleanup must block session replacement. */
  reset?(params: AgentHarnessResetParams): Promise<void> | void;
  /** Reserve descendants before parent Stop; cancel joins native terminal and delivery custody. */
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
  /** Invalidate native context only when a same-key history cut commits; preserve compaction. */
  withSessionContextReset?<T>(
    this: void,
    params: AgentHarnessSessionContextResetParams,
    run: (mutation: AgentHarnessSessionDeletionMutation) => Promise<T>,
  ): Promise<T>;
  /** Prepare outside the session writer; release native resources after its commit completes. */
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
    /** Declares fork initialization that can execute work on the Gateway host. */
    executionEnvironment?: "host-only";
    upstreamKinds: readonly import("../../plugins/session-catalog.js").SessionUpstreamKind[];
    fork(params: AgentHarnessSessionForkParamsV2): Promise<AgentHarnessSessionForkResult>;
  };

  /** Revalidate an artifact only at setup and persistent-operation boundaries. */
  runtimeArtifact?: {
    validate(binding: AgentHarnessRuntimeArtifactBinding): Promise<boolean>;
  };

  /** Recomputes the exact credential fingerprint at persistent trust boundaries. */
  authBinding?: {
    fingerprint(params: AgentHarnessAuthBindingFingerprintParams): Promise<string | undefined>;
  };

  /**
   * Contributes runtime-owned quota data without registering a text provider.
   * Provider usage hooks remain authoritative when both surfaces exist.
   */
  fetchUsageSnapshot?: (
    ctx: import("../../plugins/provider-runtime.types.js").ProviderFetchUsageSnapshotContext,
  ) =>
    | Promise<
        import("../../infra/provider-usage.types.js").ProviderUsageSnapshot | null | undefined
      >
    | import("../../infra/provider-usage.types.js").ProviderUsageSnapshot
    | null
    | undefined;

  /** Lists the MCP tools owned by this session's native runtime, if it is already bound. */
  loadMcpToolCatalog?(params: AgentHarnessMcpCatalogParams): Promise<McpToolCatalog | undefined>;

  /** Borrows the existing thread-owned MCP connection for explicit user App interactions. */
  acquireMcpAppRuntime?(
    params: AgentHarnessMcpCatalogParams & {
      assertCurrent: () => void;
      appRequester?: import("../agent-bundle-mcp-types.js").McpAppRequesterIdentity;
      /** Lazy: warm sessions never acquire preparation authority. */
      prepareSession?: () => Promise<AgentHarnessSessionPreparationV1>;
    },
  ): Promise<import("../agent-bundle-mcp-types.js").SessionMcpRuntimeLease | undefined>;

  /** Providers listed by this catalog, independent of configured execution routes. */
  modelCatalogProviderIds?: readonly string[];
  /** Lists account-scoped models owned by this native runtime. */
  loadModelCatalog?(
    params: AgentHarnessModelCatalogParams,
  ): Promise<AgentHarnessModelCatalogResult>;
  /** Checks a saved catalog without discovery. Return undefined for refs the harness does not own. */
  hasSavedCatalogModel?(
    params: AgentHarnessModelCatalogParams & { provider: string; modelId: string },
  ): Promise<boolean | undefined>;
  /**
   * Narrows resolved picker tiers for this runtime. Synchronous, no I/O or discovery;
   * return a subset without mutating inputs. This does not grant execution authority.
   */
  filterModelServiceTiers?(params: {
    config: OpenClawConfig;
    agentId?: string;
    provider: string;
    modelId: string;
    serviceTiers: readonly string[];
  }): readonly string[];
  /**
   * Reads current, secret-free native account evidence for this exact catalog scope/model.
   * No I/O or discovery here. Missing/stale/disposed evidence returns undefined; this is
   * picker metadata only, never execution authorization or a host-route credential.
   * When known, authMode describes this same account observation.
   */
  readModelCatalogReadiness?(
    params: AgentHarnessModelCatalogParams & { provider: string; modelId: string },
  ): { accountType: string; authMode?: string } | undefined;
};

/**
 * @deprecated Implement AgentHarnessV2. This registration contract remains
 * source-compatible for existing plugins through 2026-10-12.
 */
export type AgentHarness = AgentHarnessContract;

/** Current harness contract for hosts that always supply versioned capabilities. */
export type AgentHarnessV2 = AgentHarnessContract<
  AgentHarnessAttemptParamsV2,
  AgentHarnessSideQuestionParamsV2
>;

/** Opts the whole attempt lifecycle into native-auth thinking omission. */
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

/** Narrows the unchanged legacy contract without manufacturing a native default. */
export function hasAgentHarnessThinkingLevel<
  T extends { thinkLevel?: AgentHarnessAttemptParamsV2["thinkLevel"] },
>(params: T): params is T & Pick<AgentHarnessAttemptParamsV2, "thinkLevel"> {
  return params.thinkLevel !== undefined;
}

export function isAgentHarnessV3(harness: AgentHarnessImplementation): harness is AgentHarnessV3 {
  return "attemptContractVersion" in harness && harness.attemptContractVersion === 3;
}

/** Legacy registration cannot opt narrower callbacks into the native V3 contract. */
export type AgentHarnessLegacyImplementation<
  T extends AgentHarness | AgentHarnessV2 = AgentHarness | AgentHarnessV2,
> = T & { attemptContractVersion?: never };

/** Accepted implementations; each version retains its own public input contract. */
export type AgentHarnessImplementation = AgentHarnessLegacyImplementation | AgentHarnessV3;

export type RegisteredAgentHarness = {
  harness: AgentHarnessImplementation;
  ownerPluginId?: string;
};

/** Whether this harness can ask for, or redeem, an own-permissions exception. */
export function harnessUsesNativeRuntimePermissions(
  harness?: Pick<AgentHarness, "executionEnvironment" | "hostToolAuthority">,
): boolean {
  return harness?.executionEnvironment === "host-only" && harness.hostToolAuthority !== "exclusive";
}

/**
 * Checks whether an agent harness explicitly declares support for turn-scoped
 * tool restrictions (such as dynamic tool prefiltering).
 */
export function harnessSupportsTurnScopedToolRestrictions(
  harness?: Pick<AgentHarness, "supportsTurnScopedToolRestrictions"> | null,
): boolean {
  return harness?.supportsTurnScopedToolRestrictions === true;
}
