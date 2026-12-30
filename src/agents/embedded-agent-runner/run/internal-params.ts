import type { SessionTranscriptRuntimeTarget } from "../../../config/sessions/session-accessor.js";
import type { SessionAdmissionTransition } from "../../../config/sessions/session-admission-transition.types.js";
import type { PreparedSessionSourceAssertion } from "../../../config/sessions/session-source-authority.js";
import type { SessionTranscriptTargetBinding } from "../../../config/sessions/transcript-target-binding.js";
import type { InternalSessionEntry } from "../../../config/sessions/types.js";
import type { ConversationEntry } from "../../../gateway/agent-prompt.js";
import type { HistoryUsage, Model } from "../../../llm/types.js";
import type { ReplyMessageJoinObservation } from "../../../sessions/session-controller.message-join-observation.js";
import type { SessionControllerWatchdogAttempt } from "../../../sessions/session-controller.watchdog.js";
import type { UserTurnTranscriptAdmissionReceipt } from "../../../sessions/user-turn-transcript.types.js";
import type { PreparedTtsPreferences } from "../../../tts/tts-preferences.js";
import type { AgentExecutionAuthBinding } from "../../execution-auth-binding.js";
import type { FailoverError } from "../../failover/error.js";
import type { ModelFallbackRouteResolution } from "../../model-fallback.types.js";
import type { PreparedCandidateModelProfile } from "../../model-profile.types.js";
import type { PreparedModelRuntimePluginGeneration } from "../../prepared-model-runtime.types.js";
import type { ServedAccount } from "../../prompt-cache-keep-warm-candidates.js";
import type { ReplyDeliveryFactsObserver } from "../../reply-completion.js";
import type { BoundAgentRunSessionTarget } from "../../run-session-target.types.js";
import type { AgentMessage } from "../../runtime/index.js";
import type { CompactionRequestBudget } from "../../sessions/compaction/preparation.types.js";
import type { RunToolUsageRecorder } from "../../tool-usage-recorder.js";
import type { SystemAgentToolOptions } from "../../tools/system-agent-tool.js";
import type { ResolvedRunEntryModelSelection } from "../run-entry.types.js";
import type { prepareEmbeddedThinking } from "../utils.js";
import type { DeferredEmbeddedRunLifecycleOwner } from "./deferred-lifecycle-owner.js";
import type { RunEmbeddedAgentParams } from "./params.js";
import type { RunModelWorkState } from "./retry-budget.js";
import type { EmbeddedRunCompletionCheck } from "./terminal-retry-state.js";
import type {
  EmbeddedRunAttemptParams,
  EmbeddedRunAttemptResult,
  NativeAwareEmbeddedRunAttemptParams,
} from "./types.js";

export type CompactionAccountingTarget = Readonly<
  SessionTranscriptRuntimeTarget &
    Pick<InternalSessionEntry, "lifecycleRevision" | "activeWriterRunId">
>;

export type ReadOverflowSystemPrompt = (
  model: Pick<Model, "provider" | "id" | "api" | "baseUrl">,
  authProfileId?: string,
) => string | undefined;

export type EmbeddedContextAccountingEvent = Readonly<
  | { kind: "compaction"; tokensAfter: number | undefined }
  | { kind: "request"; contextTokens: number }
  | { kind: "model"; contextTokens: number | undefined; successful: boolean }
>;

export type CompactionAccountingFact = Readonly<
  { count: number; currentContextSnapshot?: { tokens: number | undefined } } & (
    | {
        kind: "durable";
        target: CompactionAccountingTarget;
        previousSessionId?: string;
        admissionTransitions?: readonly SessionAdmissionTransition[];
        hostCompactionCommitted?: boolean;
      }
    | { kind: "presentation-only" }
  )
>;

export type RunEmbeddedAgentInternalParams = RunEmbeddedAgentParams & {
  clientConversation?: ConversationEntry[];
  modelWorkState?: RunModelWorkState;
  releaseUnstartedProbe?: () => void;
  beforeRecoveryCompaction?: (context: {
    sessionId: string;
    provider: string;
    model: string;
    authProfileId?: string;
    authProfileIdSource: "auto" | "user";
    contextTokenBudget: number;
    preflightAdmission?: UserTurnTranscriptAdmissionReceipt;
    onlyAccount?: ServedAccount;
    reuseChatPrompt?: boolean;
    signal?: AbortSignal;
  }) => Promise<string>;
  disableCompactionRecovery?: true;
  reuseChatPrompt?: boolean;
  onlyAccount?: ServedAccount;
  onMemoryFlushModelProgress?: () => void;
  onReplyUsage?: (usage: HistoryUsage) => void;
  joinObservation?: ReplyMessageJoinObservation;
  resolvedModelSelection?: ResolvedRunEntryModelSelection;
  preparedModelProfile?: PreparedCandidateModelProfile;
  requestedThinkLevel?: RunEmbeddedAgentParams["thinkLevel"];
  preparedTtsPreferences?: PreparedTtsPreferences;
  resolveReplyDeliveryFacts?: ReplyDeliveryFactsObserver;
  onAttemptStart?: () => void;
  onAttemptTerminalReplaced?: () => void;
  disableToolSearch?: true;
  sessionReadScopeKey?: string;
  requestedRouteResolution?: ModelFallbackRouteResolution;
  onCompactionRequestBudget?: (
    budget: CompactionRequestBudget | undefined,
    readOverflowSystemPrompt?: ReadOverflowSystemPrompt,
  ) => void;
  onCompactionAccounting?: (fact: CompactionAccountingFact | undefined) => void;
  onContextAccountingEvent?: (event: EmbeddedContextAccountingEvent) => void;
  onSuccessfulAuthBinding?: (binding: AgentExecutionAuthBinding) => void;
  onSuccessfulAuthProfile?: (profileId: string | undefined) => void;
  authProfileStateMode?: "read-write" | "read-only";
  agentHarnessRuntimePreparationHint?: string;
  preparedModelRuntimeMode?: "isolated-read-only";
  refreshModelCatalog?: boolean;
  systemAgentTool?: SystemAgentToolOptions;
  pluginGeneration?: PreparedModelRuntimePluginGeneration;
  pluginRuntimeRefreshContinuation?: true;
  pluginRuntimeRefreshUserPrompt?: EmbeddedRunAttemptParams["pluginRuntimeRefreshUserPrompt"];
  pluginRuntimeRefreshMessages?: EmbeddedRunAttemptParams["pluginRuntimeRefreshMessages"];
  runCleanupSettlement?: Promise<void>;
  onDeferredLifecycleOwner?: (owner: DeferredEmbeddedRunLifecycleOwner) => void;
  onDeferredLifecycleAbort?: (reason?: "user_abort" | "restart" | "superseded") => void;
  onRetryWait?: (
    deadlineAtMs: number,
    signal?: AbortSignal,
    wait?: { rateLimitStopMessage?: string },
  ) => ((completed?: boolean) => void) | undefined;
};

export type SourceReplyRunParams = RunEmbeddedAgentInternalParams & {
  confirmSourceProgress?: true;
};

export type SummaryHandOff = { retrying: true } | { failed: FailoverError };
export type SummaryFallback = { handOff?: SummaryHandOff };

export type CompactedTurnRetry = {
  contextTokenBudget: number;
  toolMetas: EmbeddedRunAttemptResult["toolMetas"];
};

export type EmbeddedRunAttemptInternalParams<
  TAttempt extends NativeAwareEmbeddedRunAttemptParams = EmbeddedRunAttemptParams,
> = TAttempt &
  Pick<
    RunEmbeddedAgentInternalParams,
    | "clientConversation"
    | "onContextAccountingEvent"
    | "onCompactionRequestBudget"
    | "runCleanupSettlement"
    | "joinObservation"
    | "onMemoryFlushModelProgress"
    | "onReplyUsage"
    | "beforeRecoveryCompaction"
  > & {
    toolRepeatScope?: RunModelWorkState["toolRepeatScope"];
    preparedThinking?: ReturnType<typeof prepareEmbeddedThinking>;
    fullAccessConsentSessionId?: string;
    preserveActiveTurn?: true | CompactedTurnRetry;
    summaryFallback?: SummaryFallback;
    toolUsageRankingSeed?: InternalSessionEntry["toolUsageRankingSeed"];
    toolUsageRecorder?: RunToolUsageRecorder;
    bindWatchdogAttempt?: (attempt: SessionControllerWatchdogAttempt) => void;
    preparedSessionTarget?: {
      readonly target: Readonly<BoundAgentRunSessionTarget & SessionTranscriptTargetBinding>;
      assertCurrent: PreparedSessionSourceAssertion;
    };
    settledTurnFinalizationMessages?: readonly AgentMessage[];
    compactionCountOwner?: "subscription" | "caller";
    completionCheck?: EmbeddedRunCompletionCheck;
    prepareContinuationRetryCount?: (workspace: { cwd: string }) => void;
  };

export type RunEmbeddedAgentParamsWithSessionFile = RunEmbeddedAgentInternalParams & {
  sessionFile: string;
};
