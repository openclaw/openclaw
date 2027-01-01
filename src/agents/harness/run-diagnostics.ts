import { getAgentRunContext } from "../../infra/agent-run-registry.js";
import {
  emitTrustedDiagnosticEventWithPrivateData,
  type DiagnosticEventPrivateData,
  type DiagnosticHarnessRunStartedEvent,
} from "../../infra/diagnostic-events.js";
import { captureRestartTraceparent } from "../../infra/diagnostic-trace-propagation.js";

export function emitHarnessRunStarted(
  base: Omit<DiagnosticHarnessRunStartedEvent, "type" | "seq" | "ts">,
  harnessContent?: DiagnosticEventPrivateData["harnessContent"],
) {
  const run = getAgentRunContext(base.runId);
  const restartTraceparent = run?.restartTraceparent;
  emitTrustedDiagnosticEventWithPrivateData(
    { type: "harness.run.started", ...base },
    harnessContent || restartTraceparent ? { harnessContent, restartTraceparent } : undefined,
  );
  if (run) {
    run.harnessTraceparent = captureRestartTraceparent(base.trace);
  }
}
