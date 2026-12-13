import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  ErrorCodes,
  errorShape,
  type ErrorShape,
} from "../../packages/gateway-protocol/src/index.js";
import {
  GATEWAY_RESTART_UNAVAILABLE_REASON,
  GATEWAY_SUSPEND_IDENTITY_RETRY_AFTER_MS,
  GATEWAY_SUSPEND_UNAVAILABLE_REASON,
} from "../../packages/gateway-protocol/src/restart-unavailable.js";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { isGatewaySuspendDrainActive } from "../infra/gateway-suspend-coordinator.js";
import {
  getGatewayRestartDrainSignal,
  getGatewaySuspendAdmissionPhase,
  isGatewayRestartDraining,
  retainGatewayRootWorkAdmissionContinuation,
} from "../process/gateway-work-admission.js";
import { AsyncWorkScope, getAsyncWorkSignal } from "../shared/async-work-scope.js";
import { canSelectQuestion } from "./question-access.js";
import type { GatewayRequestContext, GatewayRequestOptions } from "./server-methods/types.js";

const SUSPEND_CONTROL_METHODS = new Set([
  "gateway.suspend.prepare",
  "gateway.suspend.status",
  "gateway.suspend.resume",
  "gateway.suspend.handoff",
]);

export function isGatewayRootlessRequestAllowed(method: string): boolean {
  return (
    SUSPEND_CONTROL_METHODS.has(method) ||
    (method === "update.runs.get" &&
      getGatewayRestartDrainSignal().aborted &&
      getGatewaySuspendAdmissionPhase() === "accepting")
  );
}

export function runGatewayPendingWorkContinuation<T>(params: {
  method: string;
  client: GatewayRequestOptions["client"];
  requestParams: unknown;
  context: GatewayRequestContext;
  admission?: "continuation";
  run: () => Promise<T>;
}): Promise<T> | null {
  if (!isRecord(params.requestParams)) {
    return null;
  }
  const suspendDrainActive = isGatewaySuspendDrainActive();
  if (params.admission !== "continuation" && !suspendDrainActive && !isGatewayRestartDraining()) {
    return null;
  }
  const request = params.requestParams;
  if (params.client?.connect.role === "node") {
    const invokeId =
      params.method === "node.invoke.progress"
        ? request.invokeId
        : params.method === "node.invoke.result"
          ? request.id
          : undefined;
    if (typeof invokeId !== "string" || typeof request.nodeId !== "string") {
      return null;
    }
    return params.context.nodeRegistry.runPendingInvokeContinuation({
      invokeId,
      nodeId: request.nodeId,
      connId: params.client.connId,
      run: params.run,
    });
  }
  if (
    params.admission === "continuation" ||
    params.client?.connect.role !== "operator" ||
    typeof request.id !== "string"
  ) {
    return null;
  }
  if (params.method === "question.resolve" || params.method === "question.get") {
    const questionManager = params.context.questionManager;
    return questionManager && canSelectQuestion(questionManager, request.id, params.client)
      ? questionManager.runPendingContinuation(request.id, params.run)
      : null;
  }
  if (params.method === "approval.get" && suspendDrainActive) {
    // The CLI looks up the approval to learn its kind before sending the decision.
    return (
      params.context.execApprovalManager?.runPendingContinuation(request.id, params.run) ??
      params.context.pluginApprovalManager?.runPendingContinuation(request.id, params.run) ??
      params.context.systemAgentApprovalManager?.runPendingContinuation(request.id, params.run) ??
      null
    );
  }
  const manager =
    params.method === "exec.approval.resolve"
      ? params.context.execApprovalManager
      : params.method === "plugin.approval.resolve"
        ? params.context.pluginApprovalManager
        : params.method === "approval.resolve"
          ? request.kind === "exec"
            ? params.context.execApprovalManager
            : request.kind === "plugin"
              ? params.context.pluginApprovalManager
              : request.kind === "system-agent"
                ? params.context.systemAgentApprovalManager
                : undefined
          : undefined;
  return manager?.runPendingContinuation(request.id, params.run) ?? null;
}

export function workAdmissionUnavailableError(method: string) {
  const restartDraining = isGatewayRestartDraining();
  return errorShape(
    ErrorCodes.UNAVAILABLE,
    `${method} unavailable during gateway ${restartDraining ? "restart" : "suspension"}`,
    {
      retryable: true,
      retryAfterMs:
        !restartDraining && method === "agent.identity.get"
          ? GATEWAY_SUSPEND_IDENTITY_RETRY_AFTER_MS
          : 1_000,
      details: {
        method,
        reason: restartDraining
          ? GATEWAY_RESTART_UNAVAILABLE_REASON
          : GATEWAY_SUSPEND_UNAVAILABLE_REASON,
        phase: getGatewaySuspendAdmissionPhase(),
      },
    },
  );
}

/** Cancels passive waiters without abandoning their owner's admitted writes. */
export async function runWithGatewayObservationScope<T>(
  method: string,
  run: (retainRoot: () => void) => T | Promise<T>,
  requestSignals: (AbortSignal | undefined)[],
  cancelled: (error: ErrorShape) => T | Promise<T>,
  timeoutMs?: number,
): Promise<T> {
  const work = new AsyncWorkScope();
  const timeoutError =
    timeoutMs === undefined ? undefined : new Error(`${method} timed out. Retry the request.`);
  const timer =
    timeoutMs === undefined
      ? undefined
      : setTimeout(() => work.beginClose(timeoutError), timeoutMs);
  timer?.unref?.();
  const rootHold: { release: (() => void) | null } = { release: null };
  // Authorization precedes admission; the envelope hands off its root before invoking work.
  const retainRoot = () => {
    work.signal.throwIfAborted();
    rootHold.release ??= retainGatewayRootWorkAdmissionContinuation();
  };
  const signal = AbortSignal.any(
    [getGatewayRestartDrainSignal(), getAsyncWorkSignal(), ...requestSignals].filter(
      (candidate): candidate is AbortSignal => candidate !== undefined,
    ),
  );
  const close = () => work.beginClose(signal.reason);
  signal.addEventListener("abort", close, { once: true });
  if (signal.aborted) {
    close();
  }
  try {
    work.signal.throwIfAborted();
    const pending = work.track(() => run(retainRoot));
    // Respond on the read deadline; retain custody below until accepted work settles.
    const result = await (timer ? racePromiseWithAbortSignal(pending, work.signal) : pending);
    work.signal.throwIfAborted();
    return result;
  } catch (error) {
    if (!work.signal.aborted) {
      throw error;
    }
    return await cancelled(
      getGatewayRestartDrainSignal().aborted
        ? workAdmissionUnavailableError(method)
        : errorShape(
            ErrorCodes.UNAVAILABLE,
            timeoutError && work.signal.reason === timeoutError
              ? timeoutError.message
              : `${method} observation cancelled`,
            {
              retryable: true,
            },
          ),
    );
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", close);
    try {
      await work.drain();
    } finally {
      rootHold.release?.();
    }
  }
}
