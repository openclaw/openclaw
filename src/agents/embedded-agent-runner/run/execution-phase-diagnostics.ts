import {
  areDiagnosticsEnabledForProcess,
  emitDiagnosticEvent,
} from "../../../infra/diagnostic-events.js";
import type { RunEmbeddedAgentInternalParams } from "./internal-params.js";
import type { RunEmbeddedAgentParams } from "./params.js";

type ExecutionPhaseCallback = NonNullable<RunEmbeddedAgentParams["onExecutionPhase"]>;
type SessionIdChangedCallback = NonNullable<RunEmbeddedAgentParams["onSessionIdChanged"]>;

type ExecutionPhaseParams = Pick<
  RunEmbeddedAgentInternalParams,
  "onExecutionPhase" | "onSessionIdChanged" | "runId" | "sessionId" | "sessionKey" | "prefixWarmup"
>;

export function withExecutionPhaseDiagnostics<T extends ExecutionPhaseParams>(
  params: T,
): T & { onExecutionPhase: ExecutionPhaseCallback; onSessionIdChanged: SessionIdChangedCallback } {
  const forwardPhase = params.onExecutionPhase;
  const forwardSessionIdChanged = params.onSessionIdChanged;
  let currentSessionId = params.sessionId;
  const onSessionIdChanged: SessionIdChangedCallback = (sessionId) => {
    currentSessionId = sessionId;
    forwardSessionIdChanged?.(sessionId);
  };
  const onExecutionPhase: ExecutionPhaseCallback = (info) => {
    if (!params.prefixWarmup && areDiagnosticsEnabledForProcess()) {
      emitDiagnosticEvent({
        type: "run.execution_phase",
        runId: params.runId,
        sessionId: currentSessionId,
        sessionKey: params.sessionKey,
        ...info,
      });
    }
    forwardPhase?.(info);
  };
  return { ...params, onExecutionPhase, onSessionIdChanged };
}
