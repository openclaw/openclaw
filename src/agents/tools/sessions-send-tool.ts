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
import { readSessionsSendMode, readSessionsSendTimeout } from "./sessions-send-tool.input.js";
import {
  SessionsSendToolSchema,
  SessionsSendOutputSchema,
  WorkerSendSchema,
} from "./sessions-send-tool.schema.js";
import type { SessionsSendToolOptions } from "./sessions-send-tool.types.js";
import { jsonResult } from "./tool-results.js";

const SESSIONS_SEND_UNREAD_WAIT_MS = 30_000;
const SESSIONS_SEND_UNREAD_NOTE =
  "Queued in the running turn, not read yet. Do not send it again while that turn is active. sessions_history may not show it yet. If that turn ends first, it normally starts its own turn; check the chat before sending it again.";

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
        ? `Send as the owner by sessionKey to an existing chat the owner can write to, including a shared chat. Use separate-turn for a separate turn or steer for an active turn. ${SESSIONS_SEND_RESULT_GUIDANCE}`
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
    prepareArguments: (args) =>
      isRecord(args) && args.mode === "followup" ? { ...args, mode: "separate-turn" } : args,
    execute: wrapGatewayPersonalToolExecution((toolCallId, args) => {
      const runId = resolveSessionsSendRunId(opts?.requesterTurnRunId, toolCallId, args);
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
  const admissionComplete = createDeferredCore<string>();
  let unreadSteerKey: string | undefined;
  const receipt = (sessionKey: string, unread: boolean) => {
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
  const admitted = Promise.race([execution.then(() => ""), admissionComplete.promise]).then(
    (sessionKey) => ({ sessionKey }),
  );
  const waitMs = SESSIONS_SEND_UNREAD_WAIT_MS + replyTimeoutMs;
  const watch = () => registerDiagnosticToolExecutionDeadline(Date.now() + waitMs);
  let releaseDeadline = watch();
  try {
    let admission: { sessionKey: string } | undefined;
    while (!admission) {
      admission = await raceWithTimeout(
        () => admitted,
        SESSIONS_SEND_UNREAD_WAIT_MS,
        () => undefined,
      );
      if (!admission && unreadSteerKey !== undefined) {
        execution.catch(() => {});
        return receipt(unreadSteerKey, true);
      }
      releaseDeadline?.();
      releaseDeadline = watch();
    }
    const { sessionKey } = admission;
    return await raceWithTimeout(
      () => execution,
      waitMs,
      () => receipt(sessionKey, false),
    );
  } finally {
    releaseDeadline?.();
  }
}
