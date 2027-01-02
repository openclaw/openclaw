import type { TranscriptLease } from "../../../config/sessions/transcript-lease.js";
import type { ContextEngine } from "../../../context-engine/types.js";
import type { getGlobalHookRunner } from "../../../plugins/hook-runner-global.js";
import type { ProjectMemoryBudget } from "../../../plugins/project-memory-budget.js";
import type { createStageTimingTracker } from "../../../shared/stage-timing.js";
import type { PreparedModelRuntimeSnapshot } from "../../prepared-model-runtime.js";
import type { SessionSuspensionParams } from "../../session-suspension.js";
import type { ToolOutcomeObserver } from "../../tool-outcome-observation.js";
import type { resolveRunWorkspaceDir } from "../../workspace-run.js";
import type { EmbeddedRunReplayState } from "../replay-state.js";
import type {
  RejectedPrompt,
  RunEmbeddedAgentParamsWithSessionFile,
  SummaryFallback,
} from "./internal-params.js";
import type { createEmbeddedRunLaneController } from "./lane-controller.js";
import type { RunEmbeddedAgentParams } from "./params.js";
import type { createEmbeddedRunProgressController } from "./progress-controller.js";
import type { RunModelWorkState } from "./retry-budget.js";
import type { prepareEmbeddedRunRuntime } from "./runtime.js";
import type { assertAgentHarnessRunAdmission } from "./session-bootstrap.js";
import type { createEmbeddedRunSessionPromptState } from "./session-prompt-state.js";
import type { createEmbeddedRunTerminalRetryState } from "./terminal-retry-state.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

export type PreparedEmbeddedRunInput = {
  toolRepeatRecovery?: RunModelWorkState["toolRepeatRecovery"];
  modelCallSequence?: { value: number };
  projectMemoryBudget?: ProjectMemoryBudget;
  onInitialWriterPrepared: (resource: AsyncDisposable) => void;
  preReplyGeneration?: TranscriptLease;
  runParams: RunEmbeddedAgentParamsWithSessionFile;
  sessionAdmission?: Awaited<ReturnType<typeof assertAgentHarnessRunAdmission>>;
  contextEngineAgentId?: string;
  provider: string;
  modelId: string;
  agentDir: string;
  workspaceResolution: ReturnType<typeof resolveRunWorkspaceDir>;
  workspaceDir: string;
  bootstrapWorkspaceDir?: string;
  isCanonicalWorkspace: boolean;
  globalLane: string;
  hookRunner: ReturnType<typeof getGlobalHookRunner>;
  hookContext: Parameters<typeof prepareEmbeddedRunRuntime>[0]["hookContext"];
  fallbackConfigured: boolean;
  isProbeSession: boolean;
  resolvedSessionKey: string;
  resolvedToolResultFormat: NonNullable<RunEmbeddedAgentParams["toolResultFormat"]>;
  startedAtMs: number;
  startupStages: ReturnType<typeof createStageTimingTracker>;
  emitStartupStageSummary: (phase: string) => void;
  progressController: ReturnType<typeof createEmbeddedRunProgressController>;
  laneController: ReturnType<typeof createEmbeddedRunLaneController>;
  lifecycleGeneration: NonNullable<RunEmbeddedAgentParams["lifecycleGeneration"]>;
  suspendForFailure: (params: SessionSuspensionParams) => void;
  preparedModelRuntime?: PreparedModelRuntimeSnapshot;
};

export type PreparedEmbeddedAttemptDispatchInput = {
  runInput: PreparedEmbeddedRunInput;
  preparedRuntime: Awaited<ReturnType<typeof prepareEmbeddedRunRuntime>>;
  contextEngine?: ContextEngine;
  sessionPromptState: Awaited<ReturnType<typeof createEmbeddedRunSessionPromptState>>;
  terminalRetryState: ReturnType<typeof createEmbeddedRunTerminalRetryState>;
  replayState: EmbeddedRunReplayState;
  startupStagesEmitted: boolean;
  bootstrapPromptWarningSignaturesSeen: string[];
  resolveRuntimeFallbackReason: () => string | null;
  observeToolOutcome: ToolOutcomeObserver;
  isTurnTainted: () => boolean;
  allocateToolOutcomeOrdinal: NonNullable<EmbeddedRunAttemptParams["allocateToolOutcomeOrdinal"]>;
  permissionChange?: EmbeddedRunAttemptParams["permissionChange"];
  summaryFallback?: SummaryFallback | undefined;
  rejectedPrompt?: RejectedPrompt | undefined;
  revision?: RunModelWorkState["revision"];
};
