import { asFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";

export type AgentAttemptLifecycleState = {
  attemptStartedAt?: number;
  lifecycleError?: string;
  lifecycleErrorObservation?: Record<string, unknown>;
  lifecycleFinishing: boolean;
  lifecycleEnded: boolean;
};

export function resetAgentAttemptLifecycle(state: AgentAttemptLifecycleState): void {
  state.lifecycleError = undefined;
  state.lifecycleErrorObservation = undefined;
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
  // CLI preparation and child launch do not prove a native turn. Parsed
  // assistant/tool activity does, even when the backend omits lifecycle events.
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
        // Replacing a deferred result or reporting untimed activity does not
        // publish a new start to the subagent registry.
        resetAgentAttemptLifecycle(state);
        state.attemptStartedAt = asFiniteNumber(evt.data.startedAt) ?? state.attemptStartedAt;
        return onRuntimeTurnStarted?.();
      }
      if (typeof evt.data.error === "string" && evt.data.error.trim()) {
        state.lifecycleError = evt.data.error;
        state.lifecycleErrorObservation = asOptionalRecord(evt.data.errorObservation);
      }
      // Finishing means output ended but transcript/session persistence may still
      // need to run; end/error means the runtime lifecycle is complete.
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
