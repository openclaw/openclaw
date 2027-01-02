import { asFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { TranscriptContinuationUnsupportedError } from "../model-fallback-transcript-error.js";

export type AgentAttemptLifecycleState = {
  attemptStartedAt?: number;
  lifecycleError?: string;
  lifecycleErrorObservation?: Record<string, unknown>;
  lifecycleFinishing: boolean;
  lifecycleEnded: boolean;
  transcriptRejection?: TranscriptContinuationUnsupportedError;
};

export function resetAgentAttemptLifecycle(state: AgentAttemptLifecycleState): void {
  state.lifecycleError = undefined;
  state.lifecycleErrorObservation = undefined;
  state.transcriptRejection = undefined;
  state.lifecycleFinishing = false;
  state.lifecycleEnded = false;
}

type AgentAttemptLifecycleEvent = {
  stream: string;
  data?: Record<string, unknown>;
  sessionKey?: string;
};

export function emitAgentAttemptRuntimeStart(
  info: { phase: string },
  onAgentEvent: (evt: AgentAttemptLifecycleEvent) => void | Promise<void>,
): void {
  if (info.phase === "assistant_output_started" || info.phase === "tool_execution_started") {
    void onAgentEvent({ stream: "lifecycle", data: { phase: "start" } });
  }
}

export function createAgentAttemptLifecycleCallbacks(
  state: AgentAttemptLifecycleState,
  onRuntimeTurnStarted?: () => void | Promise<void>,
): {
  onAttemptStart: () => void;
  onAttemptTerminalReplaced: () => void;
  onAgentEvent: (evt: AgentAttemptLifecycleEvent) => void | Promise<void>;
} {
  return {
    onAttemptStart: () => resetAgentAttemptLifecycle(state),
    onAttemptTerminalReplaced: () => {
      if (!state.lifecycleEnded) {
        resetAgentAttemptLifecycle(state);
      }
    },
    onAgentEvent: (evt) => {
      if (evt.stream !== "lifecycle" || typeof evt.data?.phase !== "string") {
        return;
      }
      if (evt.data.phase === "start") {
        resetAgentAttemptLifecycle(state);
        state.attemptStartedAt = asFiniteNumber(evt.data.startedAt) ?? state.attemptStartedAt;
        return onRuntimeTurnStarted?.();
      }
      if (typeof evt.data.error === "string" && evt.data.error.trim()) {
        state.lifecycleError = evt.data.error;
        state.lifecycleErrorObservation = asOptionalRecord(evt.data.errorObservation);
      }
      if (evt.data.phase === "finishing") {
        state.lifecycleFinishing = true;
        return;
      }
      if (evt.data.phase === "end" || evt.data.phase === "error") {
        state.lifecycleEnded = true;
      }
    },
  };
}
