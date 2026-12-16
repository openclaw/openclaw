import type { CyberAccessProgram } from "../../../packages/gateway-protocol/src/schema/sessions-row.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { AgentThinkingLevel } from "../../config/types.agent-defaults.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { ContextEngineHostSupport } from "../../context-engine/host-compat.js";
import type { PluginHookAgentContext } from "../../plugins/hook-agent-context.types.js";
import type { PluginHookBeforeModelResolveResult } from "../../plugins/hook-before-agent-start.types.js";
import type { PreparedAgentRunAdmission } from "../admitted-run-context.js";
import type { AssistantErrorTranscript } from "../assistant-error-transcript.js";
import type { ContextEngineLogicalTurnLease } from "../harness/context-engine-logical-turn.js";
import type { ContextEngineTurnAttemptFacts } from "../harness/context-engine-turn-outbox.js";
import type { ModelFallbackProbeOptions } from "../model-fallback-attempt.js";
import type { ModelFallbackStepFields } from "../model-fallback-observation.js";
import type {
  FallbackAttempt,
  ModelFallbackAttemptProvenance,
  ModelFallbackResultClassification,
  ModelFallbackRouteResolution,
} from "../model-fallback.types.js";
import type { ModelManifestNormalizationContext } from "../model-ref-shared.js";
import type {
  EmbeddedAgentRunEntryTerminal,
  RunEntryTerminalBehavior,
} from "./run-entry-terminal.js";
import type { AuthProfileFailurePolicy } from "./run/auth-profile-failure-policy.types.js";
import type { EmbeddedAgentRunResult } from "./types.js";

export type RunEntryModelResolve = {
  prompt: string;
  onDispatch?: () => void;
  awaitSessionDiffBaseline?: () => Promise<void>;
  images?: readonly { mimeType?: string }[];
  cwd?: string;
  modelSelectionLocked?: boolean;
  context?: PluginHookAgentContext;
};

export type ResolvedRunEntryModelSelection = {
  provider: string;
  modelId: string;
} & Pick<PluginHookBeforeModelResolveResult, "fallbacksOverride">;

export type RunEntryCandidateOptions = ModelFallbackProbeOptions & {
  resolvedModelSelection?: ResolvedRunEntryModelSelection;
  modelFallbacksOverride?: string[];
  agentHarnessRuntimeOverride: string | undefined;
  assistantErrorTranscript: AssistantErrorTranscript;
  authProfileFailurePolicy?: AuthProfileFailurePolicy;
  /** Turn-local Access escalation; preserves the refused attempt's account. */
  cyberAccessProgram?: "daybreak_blue";
  authProfileId?: string;
  /** Reasoning level configured for this candidate's chain entry, applied to this attempt. */
  thinking?: AgentThinkingLevel;
  classifyResult: (result: EmbeddedAgentRunResult) => ModelFallbackResultClassification;
  isFinalFallbackAttempt?: boolean;
  isFallbackRetry: boolean;
  modelRoutingProvenance: ModelFallbackAttemptProvenance;
  contextEngineLogicalTurnLease: ContextEngineLogicalTurnLease;
  onContextEngineTurnCandidate: (facts: ContextEngineTurnAttemptFacts) => void;
};

export type EmbeddedAgentRunEntryResult<T extends EmbeddedAgentRunResult> = {
  outcome: "completed" | "exhausted";
  result: T;
  provider: string;
  model: string;
  attempts: FallbackAttempt[];
  terminal: EmbeddedAgentRunEntryTerminal;
  settleSessionOverride: () => Promise<void>;
};

export type EmbeddedAgentRunEntryParams<T extends EmbeddedAgentRunResult> = {
  preparedRunAdmission?: PreparedAgentRunAdmission;
  implicitChildSettlement?: "turn-end";
  modelResolve?: RunEntryModelResolve;
  selection: {
    cfg: OpenClawConfig;
    provider: string;
    model: string;
    requestedRouteResolution?: ModelFallbackRouteResolution;
    fallbacksOverride?: string[];
    agentDir?: string;
    sessionEntry?: SessionEntry;
    userLockedAuthProfileId?: string;
    resolveConfiguredAuthProfileId?: (provider: string, model: string) => string | undefined;
    cyberAccessProgram?: CyberAccessProgram;
  } & ModelManifestNormalizationContext;
  identity: {
    runId: string;
    agentId: string;
    sessionId: string;
    sessionKey?: string;
    /** Original session owner revision; null means the owner had no revision. */
    sessionLifecycleRevision?: string | null;
    lane?: string;
  };
  harness: {
    workspaceDir: string;
    sessionKey?: string;
    preparation:
      | { kind: "direct" }
      | {
          kind: "measured";
          run: (prepare: () => Promise<void>) => Promise<void>;
        };
    resolveRuntimeOverride: (provider: string, model: string) => string | undefined;
    resolveContextEngineHost?: (
      provider: string,
      model: string,
      agentHarnessRuntimeOverride: string | undefined,
    ) => ContextEngineHostSupport | undefined;
  };
  behavior: RunEntryTerminalBehavior;
  sessionOverride:
    | { kind: "preserve" }
    | {
        kind: "reconcile-completed";
        reconcile: (candidate: { provider: string; model: string }) => Promise<void>;
      };
  abortSignal?: AbortSignal;
  onFallbackStep?: (step: ModelFallbackStepFields) => void | Promise<void>;
  /** Runs once after the successful winner is accepted, before post-turn context commit. */
  onAcceptedTerminal?: () => void | (() => void) | Promise<void | (() => void)>;
  runCandidate: (provider: string, model: string, options: RunEntryCandidateOptions) => Promise<T>;
};
