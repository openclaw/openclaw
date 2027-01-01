import { emitDiagnosticEventWithTrustedTraceContext } from "../infra/diagnostic-events.js";
import type { DiagnosticTraceContext } from "../infra/diagnostic-trace-context.js";
import type { DiagnosticToolAwaiting } from "../sessions/session-controller.watchdog.types.js";
import type { ProcessSession } from "./bash-process-registry.js";
import type { ExecProcessOutcome } from "./bash-tools.exec-output.js";

type ExecAwaiting = Extract<DiagnosticToolAwaiting, { kind: "exec" }>;

export function readExecAwaiting(
  session: ProcessSession,
  deadlineSource: ExecAwaiting["deadlineSource"],
  cancelling: boolean,
  hasProcessTool: boolean,
): ExecAwaiting[] {
  const activity = session.processActivity;
  if (!activity) {
    return [{ kind: "exec", phase: "preparing", deadlineSource }];
  }
  const phase =
    activity.resultSettled || session.finalizing || session.cancellationRequested || cancelling
      ? "settling"
      : "running";
  return [
    { kind: "exec", phase, deadlineSource, ...(hasProcessTool ? { sessionId: session.id } : {}) },
  ];
}

export function emitExecProcessCompleted(params: {
  command: string;
  mode: "child" | "pty";
  outcome: ExecProcessOutcome;
  sessionKey?: string;
  target: "host" | "sandbox";
  trace: DiagnosticTraceContext | undefined;
}): void {
  const signal = params.outcome.exitSignal;
  const exitSignal = signal === null ? undefined : String(signal);
  emitDiagnosticEventWithTrustedTraceContext({
    type: "exec.process.completed",
    trace: params.trace,
    target: params.target,
    mode: params.mode,
    outcome: params.outcome.status,
    durationMs: params.outcome.durationMs,
    commandLength: params.command.length,
    ...(params.sessionKey?.trim() ? { sessionKey: params.sessionKey.trim() } : {}),
    ...(params.outcome.exitCode != null ? { exitCode: params.outcome.exitCode } : {}),
    ...(exitSignal ? { exitSignal } : {}),
    ...(params.outcome.status === "failed"
      ? {
          timedOut: params.outcome.timedOut,
          failureKind: params.outcome.failureKind,
        }
      : {}),
  });
}
