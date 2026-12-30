import type { PreparedAgentRunAdmission } from "../../agents/admitted-run-context.js";
import type { BootstrapContextRunKind } from "../../agents/bootstrap-mode.js";
import type { RunEntryGoalUsage } from "../../agents/embedded-agent-runner/run-entry-goal-usage.js";
import type { RunEntryCandidateOptions } from "../../agents/embedded-agent-runner/run-entry.js";
import type { DeferredEmbeddedRunLifecycleManager } from "../../agents/embedded-agent-runner/run/deferred-lifecycle-owner.js";
import type { RunEmbeddedAgentParams } from "../../agents/embedded-agent-runner/run/params.js";
import type { FastModeAutoProgressState } from "../../agents/fast-mode.js";
import type { PreparedCandidateModelProfile } from "../../agents/model-profile.types.js";
import type { SessionSuspensionParams } from "../../agents/session-suspension.js";
import type { CompactionRequestBudget } from "../../agents/sessions/compaction/preparation.types.js";
import type { ContinueWorkRequest } from "../../agents/tools/continue-work-tool.js";
import type { SessionEntry } from "../../config/sessions.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { PreparedReplyTranscriptStart } from "../get-reply-options.types.js";
import type { ThinkLevel } from "../thinking.js";
import type { AgentLifecycleTerminalBackstop } from "./agent-lifecycle-terminal.js";
import type { CompactionNoticeState } from "./agent-runner-event-handler.js";
import type {
  AgentTurnCompaction,
  AgentTurnInternalResult,
  AgentTurnParams,
  CompletedAgentAuthSelection,
  EmbeddedAgentRunResult,
  RuntimeFallbackAttempt,
} from "./agent-runner-execution.types.js";
import type { createAgentTurnPresentation } from "./agent-runner-presentation.js";
import type { AgentTurnTimingTracker } from "./agent-runner-turn-timing.js";
import type { CurrentTurnImages } from "./current-turn-images.js";
import type { FollowupRun } from "./queue.js";
import type { DirectBlockDelivery } from "./reply-delivery.js";

type AgentFallbackRunContext = {
  preparedRunAdmission: PreparedAgentRunAdmission;
  scheduledMessageActionTurnCapability?: string;
  turn: AgentTurnParams;
  runtimeConfig: OpenClawConfig;
  runId: string;
  runAbortSignal?: AbortSignal;
  currentTurnImages: CurrentTurnImages;
  presentation: ReturnType<typeof createAgentTurnPresentation>;
  timing: AgentTurnTimingTracker;
};

export type AgentFallbackCandidateCommonParams = RunEntryCandidateOptions &
  AgentFallbackRunContext & {
    messageActionTurnCapability?: string;
    candidateRun: FollowupRun["run"];
    provider: string;
    model: string;
    candidateThinkLevel?: ThinkLevel;
    preparedModelProfile?: PreparedCandidateModelProfile;
    candidateFastMode: Pick<RunEmbeddedAgentParams, "fastMode" | "fastModeAutoOnSeconds">;
    runLane: RunEmbeddedAgentParams["lane"];
    suppressQueuedUserPersistenceForCandidate: boolean;
    userTurnTranscriptRecorder: RunEmbeddedAgentParams["userTurnTranscriptRecorder"];
    notifyUserMessagePersisted: () => void;
    fastModeStartedAtMs: number;
    fastModeAutoProgressState: FastModeAutoProgressState;
    bootstrapContextRunKind: BootstrapContextRunKind;
    bootstrapPromptWarningSignaturesSeen: string[];
    signalExecutionPhaseForTyping: NonNullable<RunEmbeddedAgentParams["onExecutionPhase"]>;
    prepareAgentRunStart: () => void | Promise<void>;
    notifyAgentRunStart: (transcriptStart?: PreparedReplyTranscriptStart | null) => void;
    notifyScheduledExecutionStarted: (
      lifecycleBackstop: AgentLifecycleTerminalBackstop,
      resolveSessionKey: () => string | undefined,
    ) => Promise<void>;
    preserveProgressCallbackStartOrder: boolean;
    onLifecycleBackstop: (backstop: AgentLifecycleTerminalBackstop) => void;
    deferredLifecycle: DeferredEmbeddedRunLifecycleManager;
  };

export type AgentFallbackCycleState = {
  liveFallbackNotice?: string;
  goalUsage: RunEntryGoalUsage;
  maintenanceAuthProfile?: CompletedAgentAuthSelection;
  compactionRequestBudget?: CompactionRequestBudget;
  sessionWriter?: Extract<AgentTurnInternalResult, { kind: "settled" }>["sessionWriter"];
  deferredLifecycle: DeferredEmbeddedRunLifecycleManager;
  lifecycleGeneration: string;
  turnStartedAtMs: number;
  compaction: AgentTurnCompaction;
  postCompactionModelAttempted: boolean;
  attemptedRuntimeProvider: string;
  attemptedRuntimeModel: string;
  bootstrapPromptWarningSignaturesSeen: string[];
  cliSlotSuspension?: SessionSuspensionParams;
  pendingLifecycleTerminal?: {
    provider: string;
    model: string;
    backstop: AgentLifecycleTerminalBackstop;
  };
};

export type AgentFallbackCycleResult =
  | (RunEntryGoalUsage & {
      kind: "completed";
      runResult: EmbeddedAgentRunResult;
      fallbackProvider: string;
      fallbackModel: string;
      fallbackExhausted: boolean;
      fallbackAttempts: RuntimeFallbackAttempt[];
      terminalRunFailed: boolean;
      continueWorkRequests: ContinueWorkRequest[];
      compactionTraceparent?: string;
      rawContinuationText?: string;
    })
  | Extract<AgentTurnInternalResult, { kind: "final" | "aborted" }>;

export type AgentFallbackCycleParams = AgentFallbackRunContext & {
  effectiveRun: FollowupRun["run"];
  liveModelSwitchRuntimeEntry?: Pick<
    SessionEntry,
    "agentHarnessId" | "agentRuntimeOverride" | "modelSelectionLocked" | "pluginOwnerId"
  >;
  state: AgentFallbackCycleState;
  directBlockDeliveries: DirectBlockDelivery[];
  createAgentRunStartCallbacks: () => Pick<
    AgentFallbackCandidateCommonParams,
    "prepareAgentRunStart" | "notifyAgentRunStart" | "signalExecutionPhaseForTyping"
  > & { hasAgentRunStarted: () => boolean; close: () => void };
  compactionNotices: CompactionNoticeState;
  modelPatch: {
    captureFallbackFailure: (attempts: RuntimeFallbackAttempt[]) => boolean | undefined;
    captureFailure: (error: unknown) => void;
  };
  shouldSurfaceToControlUi: boolean;
  commitTerminalOutcome: () => void;
  clearRecoveredAutoFallbackPrimaryProbe: (candidate: {
    provider: string;
    model: string;
  }) => Promise<void>;
};
