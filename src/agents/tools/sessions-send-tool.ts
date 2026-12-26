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
import { unconfirmedSessionSend } from "./sessions-send-helpers.js";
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

const SESSIONS_SEND_ADMISSION_TIMEOUT_MS = 30_000;
const SESSIONS_SEND_UNREAD_NOTE =
  "Sent, but not confirmed as read yet. Do not send it again while that run is active. sessions_history may not show it yet, so a missing entry does not mean it was lost. If that run fails or is stopped first, it may not be delivered.";

export function createSessionsSendTool(opts?: SessionsSendToolOptions): AnyAgentTool {
  const ownerMode =
    opts?.agentId && getInProcessGatewayToolContext()?.startupRequiredAgentId === opts.agentId;
  const retain = createSelfHeldSendRetainer(opts, (options, args) =>
    executeSessionsSendWithDeadline(options, "retained", args),
  );
  return {
    label: "Session Send",
    name: "sessions_send",
    displaySummary: SESSIONS_SEND_TOOL_DISPLAY_SUMMARY,
    description: opts?.workerPlacement
      ? PLACED_SESSIONS_SEND_DESCRIPTION
      : ownerMode
        ? `Send as the owner to an existing independent worker by sessionKey. Use followup for a separate turn or steer for an active turn. ${SESSIONS_SEND_RESULT_GUIDANCE}`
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
    execute: wrapGatewayPersonalToolExecution((toolCallId, args) =>
      executeSessionsSendWithDeadline(opts, toolCallId, args, retain),
    ),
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
  const timeoutMs =
    SESSIONS_SEND_ADMISSION_TIMEOUT_MS +
    (finiteSecondsToTimerSafeMilliseconds(timeoutSeconds) ?? 0);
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
  let accepted: { runId: string; sessionKey: string } | undefined;
  let unreadSteerKey: string | undefined;
  const timeout = () => {
    const error = accepted
      ? "The message was accepted, but the reply timed out."
      : "sessions_send timed out; the message may have been accepted. Inspect the target before retrying.";
    controller.abort(new Error(error));
    if (accepted) {
      return jsonResult({
        ...accepted,
        status: "timeout" as const,
        sentBeforeError: true as const,
        error,
      });
    }
    if (unreadSteerKey !== undefined) {
      return jsonResult({
        runId,
        status: "accepted",
        sessionKey: unreadSteerKey,
        targetDisposition: "steered",
        delivery: { status: "skipped" },
        note: SESSIONS_SEND_UNREAD_NOTE,
      });
    }
    const target = readSessionsSendTarget(params);
    return unconfirmedSessionSend(runId, error, target.ok ? target.sessionKeyParam : undefined);
  };
  const deadlineAtMs = Date.now() + timeoutMs;
  const releaseDeadline = registerDiagnosticToolExecutionDeadline(deadlineAtMs);
  try {
    return await raceWithTimeout(
      async () => {
        const execution = withSessionsSendRequesterSource(boundedOptions, () =>
          withOrchestratorOwner(
            { agentId: opts?.agentId, sessionId: opts?.agentSessionId, signal },
            () =>
              executeSessionsSend(
                boundedOptions,
                toolCallId,
                {
                  params,
                  mode,
                  timeoutSeconds,
                  onAccepted(receipt) {
                    accepted = receipt;
                    admissionComplete.resolve();
                  },
                  onSteerPending: (sessionKey) => {
                    unreadSteerKey = sessionKey;
                  },
                },
                retain,
              ),
          ),
        );
        const admissionExpired = await raceWithTimeout(
          () =>
            Promise.race([
              execution.then(() => false),
              admissionComplete.promise.then(() => false),
            ]),
          SESSIONS_SEND_ADMISSION_TIMEOUT_MS,
          () => true,
        );
        return admissionExpired ? timeout() : await execution;
      },
      timeoutMs,
      timeout,
    );
  } finally {
    releaseDeadline?.();
  }
}
