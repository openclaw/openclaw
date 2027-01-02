import type { CyberAccessProgram } from "../../../packages/gateway-protocol/src/schema/sessions-row.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { PluginHookAgentContext } from "../../plugins/hook-agent-context.types.js";
import type { PluginHookBeforeModelResolveResult } from "../../plugins/hook-before-agent-start.types.js";
import type { PreparedAgentRunAdmission } from "../admitted-run-context.js";
import type { AssistantErrorTranscript } from "../assistant-error-transcript.js";
import type { ContextEngineLogicalTurnLease } from "../harness/context-engine-logical-turn.js";
import type { ContextEngineTurnAttemptFacts } from "../harness/context-engine-turn-outbox.js";
import type { ModelFallbackProbeOptions } from "../model-fallback-attempt.js";
import type { ModelFallbackStepFields } from "../model-fallback-observation.js";
import type { TranscriptContinuationUnsupportedError } from "../model-fallback-transcript-error.js";
import type {
  FallbackAttempt,
  ModelFallbackAttemptProvenance,
  ModelFallbackResultClassification,
  ModelFallbackRouteResolution,
} from "../model-fallback.types.js";
import type { ModelManifestNormalizationContext } from "../model-ref-shared.js";
import type { SessionSuspensionParams } from "../session-suspension.js";
import type { RunEntryGoalUsage } from "./run-entry-goal-usage.js";
import type {
  RunEntryCandidatePlan,
  RunEntryCandidateRoute,
  RunEntryThinkingInput,
} from "./run-entry-runtime.js";
import type {
  EmbeddedAgentRunEntryTerminal,
  RunEntryTerminalBehavior,
} from "./run-entry-terminal.js";
import type { AuthProfileFailurePolicy } from "./run/auth-profile-failure-policy.types.js";
import type { RunModelWorkState } from "./run/retry-budget.js";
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
  previousAttempts?: readonly FallbackAttempt[];
  modelWorkState?: RunModelWorkState;
  resolvedModelSelection?: ResolvedRunEntryModelSelection;
  modelFallbacksOverride?: string[];
  agentHarnessRuntimeOverride: string | undefined;
  route: RunEntryCandidateRoute;
  plan: RunEntryCandidatePlan;
  assistantErrorTranscript: AssistantErrorTranscript;
  authProfileFailurePolicy?: AuthProfileFailurePolicy;
  cyberAccessProgram?: "daybreak_blue";
  authProfileId?: string;
  observeMeteredPhase?: (phase: string) => void;
  classifyResult: (result: EmbeddedAgentRunResult) => ModelFallbackResultClassification;
  isFinalFallbackAttempt?: boolean;
  isFallbackRetry: boolean;
  modelRoutingProvenance: ModelFallbackAttemptProvenance;
  contextEngineLogicalTurnLease: ContextEngineLogicalTurnLease;
  onContextEngineTurnCandidate: (facts: ContextEngineTurnAttemptFacts) => void;
};

export type EmbeddedAgentRunEntryResult<T extends EmbeddedAgentRunResult> = RunEntryGoalUsage & {
  outcome: "completed" | "exhausted";
  result: T;
  provider: string;
  model: string;
  attempts: FallbackAttempt[];
  // Typed handle the fallback runner surfaces on an exhausted result so the
  // verbatim rejection outranks generic shared failure copy at the terminal.
  transcriptRejection?: TranscriptContinuationUnsupportedError;
  terminal: EmbeddedAgentRunEntryTerminal;
  settleSessionOverride: () => Promise<void>;
};

export type EmbeddedAgentRunEntryParams<T extends EmbeddedAgentRunResult> = {
  goalUsage?: RunEntryGoalUsage;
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
    pinnedHarnessId?: string;
    resolveConfiguredAuthProfileId?: (provider: string, model: string) => string | undefined;
    cyberAccessProgram?: CyberAccessProgram;
    onCliSlotSuspension?: (suspension: SessionSuspensionParams) => void;
  } & ModelManifestNormalizationContext;
  identity: {
    runId: string;
    agentId: string;
    sessionId: string;
    sessionKey?: string;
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
    resolveAuthProfileId?: (
      provider: string,
      model: string,
      configuredFallbackProfileId: string | undefined,
    ) => string | undefined;
  };
  thinking?: RunEntryThinkingInput;
  behavior: RunEntryTerminalBehavior;
  sessionOverride:
    | { kind: "preserve" }
    | {
        kind: "reconcile-completed";
        reconcile: (candidate: { provider: string; model: string }) => Promise<void>;
      };
  abortSignal?: AbortSignal;
  /** Private completion exchanges stay in the model transcript but out of user-facing history. */
  privateCompletion?: true;
  onFallbackStep?: (step: ModelFallbackStepFields) => void | Promise<void>;
  onAcceptedTerminal?: () => void | (() => void) | Promise<void | (() => void)>;
  runCandidate: (provider: string, model: string, options: RunEntryCandidateOptions) => Promise<T>;
};
