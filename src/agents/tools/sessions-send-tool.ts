import crypto from "node:crypto";
import { finiteSecondsToTimerSafeMilliseconds } from "@openclaw/normalization-core/number-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { raceWithTimeout } from "../../../packages/retry/src/index.js";
import { getRuntimeConfig } from "../../config/config.js";
import { registerDiagnosticToolExecutionDeadline } from "../../infra/diagnostic-tool-execution-liveness.js";
import { createDeferredCore } from "../../shared/deferred.js";
import {
  describeSessionsSendTool,
  SESSIONS_SEND_TOOL_DISPLAY_SUMMARY,
  SESSIONS_SEND_RESULT_GUIDANCE,
} from "../tool-description-presets.js";
import type { AnyAgentTool } from "./common.js";
import { wrapGatewayPersonalToolExecution } from "./gateway-caller-context.js";
import { getInProcessGatewayToolContext } from "./in-process-gateway.js";
import { withOrchestratorOwner } from "./session-orchestrator-grant.js";
import {
  PlacedSessionsSendSchema,
  PLACED_SESSIONS_SEND_DESCRIPTION,
} from "./sessions-placement-tool-contract.js";
import { executeSessionsSend } from "./sessions-send-executor.js";
import { resolveSessionsSendRunId } from "./sessions-send-run-id.js";
import { createSelfHeldSendRetainer } from "./sessions-send-self-hold.js";
import { withSessionsSendRequesterSource } from "./sessions-send-session-source.js";
import {
  readSessionsSendMode,
  readSessionsSendTimeout,
  readSessionsSendTarget,
} from "./sessions-send-tool.input.js";
import {
  SessionsSendToolSchema,
  SessionsSendOutputSchema,
  WorkerSendSchema,
} from "./sessions-send-tool.schema.js";
import type { SessionsSendToolOptions } from "./sessions-send-tool.types.js";
import { jsonResult } from "./tool-results.js";

const SESSIONS_SEND_UNREAD_WAIT_MS = 30_000;
const SESSIONS_SEND_UNREAD_NOTE =
  "Sent, but not confirmed as read yet. Do not send it again while that run is active. sessions_history may not show it yet, so a missing entry does not mean it was lost. If that run fails or is stopped first, it may not be delivered.";

export function createSessionsSendTool(opts?: SessionsSendToolOptions): AnyAgentTool {
  const ownerMode =
    opts?.agentId && getInProcessGatewayToolContext()?.startupRequiredAgentId === opts.agentId;
  const retain = createSelfHeldSendRetainer(opts, (options, args) =>
    executeSessionsSendWithDeadline(options, "retained", args),
  );
  const usedRunIds = new Set<string>();
  return {
    label: "Session Send",
    name: "sessions_send",
    displaySummary: SESSIONS_SEND_TOOL_DISPLAY_SUMMARY,
    description: opts?.workerPlacement
      ? PLACED_SESSIONS_SEND_DESCRIPTION
      : ownerMode
        ? `Send as the owner by sessionKey to an existing chat the owner can write to, including a shared chat. Use followup for a separate turn or steer for an active turn. ${SESSIONS_SEND_RESULT_GUIDANCE}`
        : describeSessionsSendTool({
            allowThreadTargets:
              (opts?.config ?? getRuntimeConfig()).tools?.sessions?.allowThreadTargets === true,
          }),
    parameters: opts?.workerPlacement
      ? PlacedSessionsSendSchema
      : ownerMode
        ? WorkerSendSchema
        : SessionsSendToolSchema,
    outputSchema: SessionsSendOutputSchema,
    execute: wrapGatewayPersonalToolExecution((toolCallId, args) => {
      const runId = resolveSessionsSendRunId(opts?.requesterTurnRunId, toolCallId);
      if (!runId || opts?.idempotencyKey || usedRunIds.has(runId)) {
        return executeSessionsSendWithDeadline(opts, toolCallId, args, retain);
      }
      usedRunIds.add(runId);
      return executeSessionsSendWithDeadline(
        { ...opts, idempotencyKey: runId },
        toolCallId,
        args,
        retain,
      );
    }),
  };
}

async function executeSessionsSendWithDeadline(
  opts: SessionsSendToolOptions | undefined,
  toolCallId: string,
  args: unknown,
  retain?: ReturnType<typeof createSelfHeldSendRetainer>,
) {
  const params = isRecord(args) ? args : {};
  const mode = readSessionsSendMode(params);
  const timeoutSeconds = readSessionsSendTimeout(params, mode);
  const replyTimeoutMs = finiteSecondsToTimerSafeMilliseconds(timeoutSeconds) ?? 0;
  const runId = opts?.idempotencyKey ?? crypto.randomUUID();
  const controller = new AbortController();
  const signal = opts?.signal
    ? AbortSignal.any([opts.signal, controller.signal])
    : controller.signal;
  const boundedOptions: SessionsSendToolOptions = {
    ...opts,
    idempotencyKey: runId,
    signal,
    assertSourceCurrent: () => {
      signal.throwIfAborted();
      opts?.assertSourceCurrent?.();
    },
  };
  const admissionComplete = createDeferredCore();
  let unreadSteerKey: string | undefined;
  const receipt = (sessionKey: string | undefined, unread: boolean) => {
    controller.abort(new Error("sessions_send stopped waiting for the target"));
    return jsonResult({
      runId,
      status: "accepted",
      sessionKey,
      targetDisposition: unread ? "steered" : "queued",
      delivery: { status: "skipped" },
      ...(unread ? { note: SESSIONS_SEND_UNREAD_NOTE } : {}),
    });
  };
  const execution = withSessionsSendRequesterSource(boundedOptions, () =>
    withOrchestratorOwner({ agentId: opts?.agentId, sessionId: opts?.agentSessionId, signal }, () =>
      executeSessionsSend(
        boundedOptions,
        toolCallId,
        {
          params,
          mode,
          timeoutSeconds,
          onAdmissionComplete: admissionComplete.resolve,
          onSteerPending: (sessionKey) => {
            unreadSteerKey = sessionKey;
          },
        },
        retain,
      ),
    ),
  );
  const admitted = Promise.race([execution, admissionComplete.promise]).then(() => true);
  while (!(await raceWithTimeout(() => admitted, SESSIONS_SEND_UNREAD_WAIT_MS, () => false))) {
    if (unreadSteerKey !== undefined) {
      execution.catch(() => {});
      return receipt(unreadSteerKey, true);
    }
  }
  const target = readSessionsSendTarget(params);
  const waitMs = SESSIONS_SEND_UNREAD_WAIT_MS + replyTimeoutMs;
  const releaseDeadline = registerDiagnosticToolExecutionDeadline(Date.now() + waitMs);
  try {
    return await raceWithTimeout(
      () => execution,
      waitMs,
      () => receipt(target.ok ? target.sessionKeyParam : undefined, false),
    );
  } finally {
    releaseDeadline?.();
  }
}
