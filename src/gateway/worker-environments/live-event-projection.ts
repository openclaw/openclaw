import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { WorkerLiveEventParams } from "../../../packages/gateway-protocol/src/schema/worker-admission.js";
import { projectAgentActivityItem } from "../../agents/agent-activity-presentation.js";
import { isDefinitiveRunLifecycle } from "../../agents/agent-run-terminal-outcome.js";
import { capLiveExecResult, sanitizeToolResult } from "../../agents/embedded-agent-tool-results.js";
import { isToolCallDispatcherName } from "../../agents/tool-display-call.js";
import { normalizeToolPolicyName } from "../../agents/tool-policy.js";
import { readToolResultDetails } from "../../agents/tool-result-error.js";
import { projectAgentToolActivity } from "../../infra/agent-activity-events.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { createTrajectoryRuntimeRecorder } from "../../trajectory/runtime.js";
import type { WorkerTurnTranscriptSource } from "./placement-turn-claim-events.js";

const log = createSubsystemLogger("gateway/worker-trajectory");

export type WorkerLiveTrajectoryRecorder = ReturnType<typeof createTrajectoryRuntimeRecorder>;

export function projectWorkerToolActivity(
  tool: Extract<WorkerLiveEventParams["event"], { kind: "tool" }>["payload"],
  name: string,
  args: unknown,
) {
  const activity = projectAgentToolActivity({ ...tool, name, args });
  if (
    tool.phase !== "result" ||
    activity.status !== "completed" ||
    !isToolCallDispatcherName(name)
  ) {
    return activity;
  }
  const command = activity.name;
  if (command !== "exec" && command !== "bash" && command !== "process") {
    return activity;
  }
  const details = readToolResultDetails(tool.result);
  const target = asOptionalRecord(details?.tool);
  const invocation = asOptionalRecord(args);
  if (
    target?.id !== `openclaw:core:${command}` ||
    target.source !== "openclaw" ||
    target.name !== command ||
    !invocation ||
    (invocation.id !== target.id && invocation.id !== command)
  ) {
    return activity;
  }
  return projectAgentActivityItem(activity, { args: invocation.args, result: details?.result });
}

export function prepareWorkerLiveEventData(
  event: WorkerLiveEventParams["event"],
): Record<string, unknown> {
  if (event.kind !== "tool") {
    return structuredClone(event.payload);
  }
  const toolName = normalizeToolPolicyName(event.payload.name);
  const payload: Record<string, unknown> = { ...event.payload, name: toolName };
  delete payload.parentToolCallId;
  if (event.payload.phase === "update") {
    const partialResult = sanitizeToolResult(event.payload.partialResult);
    payload.partialResult = toolName === "exec" ? capLiveExecResult(partialResult) : partialResult;
  } else if (event.payload.phase === "result") {
    const result = sanitizeToolResult(event.payload.result);
    payload.result = toolName === "exec" ? capLiveExecResult(result) : result;
  }
  return payload;
}

export function isDefinitiveWorkerTerminalEvent(event: WorkerLiveEventParams["event"]): boolean {
  return (
    event.kind === "lifecycle" &&
    isDefinitiveRunLifecycle({ phase: event.payload.phase, data: event.payload })
  );
}

export function createWorkerLiveTrajectoryRecorder(params: {
  runId: string;
  source: WorkerTurnTranscriptSource;
}): WorkerLiveTrajectoryRecorder {
  const target = params.source.sessionTarget;
  return createTrajectoryRuntimeRecorder({
    env: { ...target.env, OPENCLAW_TRAJECTORY: process.env.OPENCLAW_TRAJECTORY },
    runId: params.runId,
    sessionId: target.sessionId,
    sessionKey: target.sessionKey,
    sessionTarget: target,
    assertCommitAllowed: params.source.receiptAuthority,
  }).catch((error: unknown) => {
    log.warn(`Trajectory preparation failed for run ${params.runId}: ${formatErrorMessage(error)}`);
    return null;
  });
}

export async function recordWorkerLiveTrajectoryEvent(
  preparingRecorder: WorkerLiveTrajectoryRecorder,
  event: WorkerLiveEventParams["event"],
): Promise<void> {
  const recorder = await preparingRecorder;
  if (!recorder) {
    return undefined;
  }
  if (event.kind === "tool") {
    if (event.payload.phase === "start") {
      recorder.recordEvent("tool.call", prepareWorkerLiveEventData(event));
    } else if (event.payload.phase === "result") {
      recorder.recordEvent("tool.result", {
        ...prepareWorkerLiveEventData(event),
        success: !event.payload.isError,
      });
    } else {
      return undefined;
    }
  } else if (event.kind === "approval") {
    recorder.recordEvent(`approval.${event.payload.phase}`, prepareWorkerLiveEventData(event));
  } else if (event.kind === "lifecycle") {
    if (event.payload.phase === "start") {
      recorder.recordEvent("session.started", {
        ...prepareWorkerLiveEventData(event),
        backend: "cloud-worker",
      });
    } else if (event.payload.phase === "fallback_step" || event.payload.phase === "finishing") {
      recorder.recordEvent(`model.${event.payload.phase}`, prepareWorkerLiveEventData(event));
    } else if (
      (event.payload.phase === "end" || event.payload.phase === "error") &&
      isDefinitiveWorkerTerminalEvent(event)
    ) {
      const data = prepareWorkerLiveEventData(event);
      const failed = event.payload.phase === "error";
      const interrupted = event.payload.aborted === true;
      recorder.recordEvent("model.completed", {
        ...data,
        ...(event.payload.phase === "error" ? { promptError: event.payload.error } : {}),
      });
      recorder.recordEvent("session.ended", {
        ...data,
        status: interrupted ? "interrupted" : failed ? "error" : "success",
      });
    } else {
      return undefined;
    }
  } else {
    return undefined;
  }
  return recorder.flush().catch(() => undefined);
}
