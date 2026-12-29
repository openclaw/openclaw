import type { AdmittedRunOperatorAuthority } from "../../agents/admitted-run-context.js";
import type { RunEntryThinkingInput } from "../../agents/embedded-agent-runner/run-entry-runtime.js";
import type { NormalizedUsage } from "../../agents/usage.js";
import type { AgentLifecycleTerminalBackstop } from "../../auto-reply/reply/agent-lifecycle-terminal.js";
import type { AgentDefaultsConfig } from "../../config/types.agent-defaults.js";
import type { CronAgentExecutionPhaseUpdate } from "../types.js";
import type { RunCronAgentTurnParams } from "./run-prepare-runtime.js";
import type { PreparedCronRunContext } from "./run-prepare.js";
import type { CronRunContinuationSession } from "./run-session-state.js";
import type { CronCompletedPromptRun, CronRunnerStartedInfo } from "./run.types.js";

export type CronRunExecutionParams = Pick<
  PreparedCronRunContext,
  | "cfgWithAgentDefaults"
  | "agentId"
  | "agentDir"
  | "agentSessionKey"
  | "runSessionKey"
  | "usesDetachedRunSession"
  | "workspaceDir"
  | "cwd"
  | "timeoutMs"
  | "runTimeoutOverrideMs"
  | "suppressExecNotifyOnExit"
  | "resolvedDelivery"
  | "deliveryRequested"
  | "deliverySystemPrompt"
  | "messageToolFormatPrompt"
  | "sourceDelivery"
  | "cliSessionBindingFacts"
  | "skillsSnapshot"
  | "agentPayload"
  | "useSubagentFallbacks"
  | "inheritDefaultFallbacksForAgentStringModel"
  | "sessionModelOverrideSource"
  | "modelFallbacksOverride"
  | "liveSelection"
  | "cronSession"
  | "commandBody"
  | "workspaceNotice"
  | "inputProvenance"
  | "persistSessionEntry"
  | "preRunSessionPersisted"
> &
  Pick<
    RunCronAgentTurnParams,
    | "cfg"
    | "job"
    | "trigger"
    | "lane"
    | "onLaneWait"
    | "executionIdentity"
    | "admissionSource"
    | "deliveryAttemptFence"
    | "occurrence"
  > & {
    runId: string;
    operatorAuthority?: AdmittedRunOperatorAuthority;
    agentVerboseDefault: AgentDefaultsConfig["verboseDefault"];
    thinking: RunEntryThinkingInput;
    persistRunContinuationSession?: CronRunContinuationSession["sync"];
    recordScheduledMemoryParent?: CronRunContinuationSession["recordScheduledMemoryParent"];
    abortSignal?: AbortSignal;
    abortReason: () => string;
    isAborted: () => boolean;
    lifecycle: Omit<AgentLifecycleTerminalBackstop, "emit">;
    onPromptAdmission: (admission: { close: () => void; finish: () => Promise<void> }) => void;
    onExecutionStarted?: (info?: CronRunnerStartedInfo) => void | Promise<void>;
    onExecutionPhase?: (
      info: Pick<CronAgentExecutionPhaseUpdate, "phase"> &
        Partial<Omit<CronAgentExecutionPhaseUpdate, "jobId" | "phase">>,
    ) => void;
    onPromptFailure?: (denial: CronCompletedPromptRun["carriedExecDenial"]) => void;
    onPromptCompleted?: (runs: readonly CronCompletedPromptRun[]) => void;
    beforeCandidate?: () => void;
    onFailedCandidateUsage?: (usage: NormalizedUsage | undefined) => void;
    runStartedAt?: number;
  };
