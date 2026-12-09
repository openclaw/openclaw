import { randomUUID } from "node:crypto";
import { getAgentToolExecutionContext } from "../../../packages/agent-core/src/tool-execution-context.js";
import { GatewayClientRequestError } from "../../../packages/gateway-client/src/request-error.js";
import {
  captureSessionEventTargetForHost,
  enqueueSessionEventForHost,
} from "../../auto-reply/reply/session-event-handoff.js";
import {
  assertSessionEventSettingsCurrent,
  prepareSessionEventTargetForHost,
} from "../../auto-reply/reply/session-event-target.js";
import {
  captureOperatorToolGatewayContinuationContext,
  captureOperatorToolGatewayRequestContinuationContext,
} from "../../gateway/server-plugin-in-process-dispatch.js";
import { formatErrorMessage } from "../../infra/errors.js";
import {
  execRequestAbortSignal,
  withExecRequestOwners,
  withExecRequestTurn,
  type ExecRequestOwner,
} from "../../infra/exec-request-context.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { runOutsidePluginRuntimeRegistryScope } from "../../plugins/runtime/gateway-request-scope.js";
import { runWithGatewayDetachedWorkContinuation } from "../../process/gateway-work-admission.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import { registerReplyOperationSuccessorBarrier } from "../../sessions/session-controller.barriers.js";
import type { ReplyOperation } from "../../sessions/session-controller.contracts.js";
import {
  assertSessionControllerOperation,
  isCurrentSessionControllerOperation,
} from "../../sessions/session-controller.identity.js";
import { captureSessionTarget } from "../../sessions/session-controller.target.js";
import { waitForReplyRunSuccessorAdmission } from "../../sessions/session-controller.wait.js";
import { isCronRunSessionKey } from "../../sessions/session-key-utils.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { runInDetachedAsyncContext } from "../../shared/detached-async-context.js";
import { isInternalRouteContext } from "../../utils/delivery-context.shared.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../../utils/message-channel-constants.js";
import { createToolTurnHandoff } from "../agent-tools.abort.js";
import { buildSessionToolHandoffNotice } from "../sessions-yield-context.js";
import { isToolResultValueDelivery } from "../tool-result-limits.js";
import { jsonResult, ToolInputError } from "./common.js";
import { getGatewayToolCallerIdentity } from "./gateway-caller-context.js";
import type { SessionsYieldCallback } from "./sessions-yield-tool.js";

const log = createSubsystemLogger("agent/tool-handoff");
const pending = new WeakSet<object>();

export function hasPendingSessionToolHandoff(operation: ReplyOperation | undefined): boolean {
  return operation !== undefined && pending.has(operation);
}

export type HandoffScope = { assertCurrent: () => void; signal: AbortSignal };
type HandoffWork =
  | { run: (scope: HandoffScope) => Promise<Record<string, unknown>>; request?: never }
  | { request: { method: "plugins.reload"; params: Record<string, unknown> }; run?: never };

/** Retain invocation authority while the reply owner yields to an existing Gateway operation. */
export async function handoffSessionTool(
  params: HandoffWork & {
    name: string;
    fenceSuccessors?: true;
    /** Retained sends may defer without stopping the current response. */
    yield?: "conditional" | "after_turn";
    /** Accepting this handoff must stop the initiating invocation, including a Code Mode guest. */
    terminal?: true;
    retainRequester?: true;
    /**
     * The work moved the conversation into another workspace. Resume against the moved
     * conversation under the requester's re-admitted source, which follows the move.
     */
    resumeInMovedWorkspace?: true;
    /** Keep dependent work reachable until this handoff settles or is cancelled. */
    retainWork?: (scope: HandoffScope) => () => void;
    sessionId?: string;
    runId?: string;
    operation?: ReplyOperation;
    requestOwners?: readonly ExecRequestOwner[];
    onYield?: SessionsYieldCallback;
    signal?: AbortSignal;
    formatResult: (payload: Record<string, unknown>) => string;
    completedToolCall?: (payload: Record<string, unknown>) => InputProvenance["completedToolCall"];
  },
) {
  // A Code Mode handoff ends its cell at once, so it never skips unread async results.
  const valueDelivery = isToolResultValueDelivery();
  if (
    (valueDelivery || (!params.yield && !params.terminal)) &&
    getAgentToolExecutionContext()?.hasUnobservedAsyncToolResults
  ) {
    return jsonResult({
      status: "deferred",
      message: `Read earlier async results before handing off ${params.name}.`,
    });
  }
  const caller = getGatewayToolCallerIdentity();
  const operation = params.operation;
  // A one-shot automation run ends with this turn: no later turn could receive the result.
  if (isCronRunSessionKey(caller?.sessionKey)) {
    throw new ToolInputError(
      `${params.name} did not start. This automation run ends when this turn ends, so nothing could continue it with the result. Ask for it in a chat session instead.`,
    );
  }
  if (
    !caller ||
    !params.onYield ||
    !params.sessionId ||
    !operation?.hasOwnedSessionId(params.sessionId) ||
    !isCurrentSessionControllerOperation(operation) ||
    operation.result
  ) {
    throw new ToolInputError(
      `${params.name} requires an active Gateway conversation with turn yielding.`,
    );
  }
  if (pending.has(operation)) {
    throw new ToolInputError(`This turn already handed off a ${params.name.toLowerCase()}.`);
  }
  pending.add(operation);
  const handoffSettled = createDeferredCore();
  let continuation:
    | Awaited<ReturnType<typeof captureOperatorToolGatewayContinuationContext>>
    | Awaited<ReturnType<typeof captureOperatorToolGatewayRequestContinuationContext>> = undefined;
  let releaseWork: (() => void) | undefined;
  let runDeferred: ((scope: HandoffScope) => Promise<Record<string, unknown>>) | undefined;
  let enqueueDeferred:
    | ((
        ...args: Parameters<typeof enqueueSessionEventForHost>
      ) =>
        | ReturnType<typeof enqueueSessionEventForHost>
        | Promise<ReturnType<typeof enqueueSessionEventForHost>>)
    | undefined;
  try {
    const gatewayTarget = { agentId: caller.agentId, sessionKey: caller.sessionKey };
    if (params.request) {
      const captured = await captureOperatorToolGatewayRequestContinuationContext(
        gatewayTarget,
        params.request,
      );
      continuation = captured;
      runDeferred = captured ? (scope) => captured.dispatch(scope) : undefined;
      enqueueDeferred = captured
        ? (text, options) => captured.enqueueSessionEvent(text, options)
        : undefined;
    } else {
      const captured = await captureOperatorToolGatewayContinuationContext(
        gatewayTarget,
        params.retainRequester ? { retainRequester: true } : undefined,
      );
      const run = params.run;
      continuation = captured;
      runDeferred = captured ? (scope) => captured.runWithRequester(() => run(scope)) : undefined;
      enqueueDeferred = captured
        ? (text, options) =>
            captured.runWithRequester(async () => {
              if (!params.resumeInMovedWorkspace) {
                return runOutsidePluginRuntimeRegistryScope(() =>
                  enqueueSessionEventForHost(text, options),
                );
              }
              const original = options.expectedTarget;
              if (!original) {
                throw new Error("The moved conversation has no resume target.");
              }
              // Only the requester's source follows the move; the initiating turn's tool,
              // settings and delivery ceilings stay those captured before the handoff.
              const expectedTarget = await captureSessionEventTargetForHost(
                caller.agentId,
                caller.sessionKey,
                {
                  operatorAuthority: getGatewayToolCallerIdentity()?.operatorAuthority,
                  producerPolicy: { toolsAllow: original.toolsAllow, settings: original.settings },
                },
              );
              expectedTarget.deliver = original.deliver;
              expectedTarget.deliveryContext = original.deliveryContext;
              return runOutsidePluginRuntimeRegistryScope(() =>
                enqueueSessionEventForHost(text, { ...options, expectedTarget }),
              );
            })
        : undefined;
    }
    if (!continuation || !runDeferred || !enqueueDeferred) {
      throw new ToolInputError(`${params.name} requires its admitted Gateway.`);
    }
    const target = await captureSessionEventTargetForHost(caller.agentId, caller.sessionKey, {
      operatorAuthority: continuation.operatorAuthority,
    });
    const storePath = target.storePath;
    if (target.sessionId !== params.sessionId || !storePath) {
      throw new ToolInputError("The requesting session changed before handoff.");
    }
    // An internal turn without an external recipient of its own (Control UI, internal source
    // hints) has no external conversation to resume in; keep its resume from falling back to
    // the session's recorded external route.
    const resumeRoute =
      isInternalRouteContext({ channel: caller.turnSourceChannel }) &&
      (!caller.turnSourceTo || caller.turnSourceTo === caller.sessionKey) &&
      target.deliveryContext?.channel
        ? { channel: INTERNAL_MESSAGE_CHANNEL }
        : undefined;
    continuation.assertCurrent();
    assertSessionControllerOperation(operation);
    params.signal?.throwIfAborted();
    releaseWork = params.retainWork?.({
      assertCurrent: continuation.assertCurrent,
      signal: AbortSignal.any([
        continuation.signal,
        execRequestAbortSignal(params.requestOwners, operation.abortSignal) ??
          operation.abortSignal,
      ]),
    });
    if (params.fenceSuccessors) {
      registerReplyOperationSuccessorBarrier({
        operation,
        sessionId: params.sessionId,
        sessionKeys: [caller.sessionKey],
        start: () => handoffSettled.promise,
      });
    }
    const handoffReceipt = {
      status: "started",
      async: true,
      ...(params.yield ? {} : { yielded: true as const }),
      message: `${params.name} will run after turn cleanup. Started is not success: its result, which may be a refusal, resumes this session as the next turn.`,
    } as const;
    const handoffResult = jsonResult(handoffReceipt);
    const message = buildSessionToolHandoffNotice(params.name);
    if (params.terminal || valueDelivery) {
      await params.onYield(message, undefined, undefined, {
        terminal: createToolTurnHandoff(
          getAgentToolExecutionContext()?.toolCall.id,
          handoffReceipt,
        ),
      });
    } else if (params.yield === "conditional") {
      await params.onYield(message, undefined, undefined, { conditional: true });
    } else if (params.yield !== "after_turn") {
      await params.onYield(message);
    }
    const retained = continuation;
    const deferred = runDeferred;
    const enqueue = enqueueDeferred;
    const contextKey = "tool-handoff:" + randomUUID();
    let result: Record<string, unknown> | undefined;
    // Start from the context-free root: the yielded turn's caller identity, retired receipts and
    // aborted run signal must reach neither this work nor the resumed turn's tools. Every input is
    // captured above; no CLI child or prepared-generation borrow belongs to this work.
    // A process crash before delivery may lose this in-memory handoff; retry explicitly.
    void runInDetachedAsyncContext(() =>
      runWithGatewayDetachedWorkContinuation(
        () =>
          withExecRequestTurn(
            {
              identity: {
                runId: params.runId,
                sessionId: params.sessionId,
                sessionKey: caller.sessionKey,
                agentId: caller.agentId,
                storePath,
              },
              owners: params.requestOwners,
            },
            async () => {
              const signal =
                execRequestAbortSignal(params.requestOwners, operation.abortSignal) ??
                operation.abortSignal;
              await operation.ownerSettlement;
              if (signal.aborted) {
                return;
              }
              try {
                const destination = await prepareSessionEventTargetForHost(target);
                try {
                  result = await deferred({
                    assertCurrent: params.retainRequester
                      ? () => {
                          retained.assertCurrent();
                          destination.assertCurrent();
                          assertSessionEventSettingsCurrent(
                            target.settings,
                            destination.readSessionSettings(),
                          );
                        }
                      : destination.assertCurrent,
                    signal: AbortSignal.any([retained.signal, signal]),
                  });
                } finally {
                  destination.release();
                }
              } catch (error) {
                result = {
                  ok: false,
                  error: formatErrorMessage(error),
                  ...(error instanceof GatewayClientRequestError
                    ? { code: error.gatewayCode, details: error.details }
                    : {}),
                };
              }
              // A resumed turn must never wait behind its own source transition.
              handoffSettled.resolve(undefined);
              if (params.fenceSuccessors) {
                const released = await waitForReplyRunSuccessorAdmission(caller.sessionKey, null, {
                  signal: AbortSignal.any([retained.signal, signal]),
                  target: captureSessionTarget({
                    storeScope: storePath,
                    sessionKey: caller.sessionKey,
                    agentId: caller.agentId,
                    incarnation: params.sessionId,
                  }),
                });
                if (!released.settled) {
                  if (signal.aborted) {
                    return;
                  }
                  throw new Error("the conversation did not become ready to resume");
                }
              }
              if (signal.aborted) {
                return;
              }
              // The yielding turn often already told the person this outcome; the model judges
              // whether the result adds anything, so the resume prompt permits silence.
              const eventText =
                params.name +
                " result: " +
                params.formatResult(result) +
                "\nContinue the original task in this conversation. Do not repeat a completed operation." +
                "\nIf your earlier message in this conversation already told the person this outcome, reply NO_REPLY. If not, tell them the result. Always report a refusal or failure.";
              const completedToolCall = params.completedToolCall?.(result);
              // Retain the admitted Gateway, but let resume select the replacement plugin registry.
              const receipt = await enqueue(
                eventText,
                withExecRequestOwners(
                  {
                    agentId: caller.agentId,
                    sessionKey: caller.sessionKey,
                    source: "tool_handoff",
                    contextKey,
                    ...(completedToolCall ? { completedToolCall } : {}),
                    expectedTarget: target,
                    ...(resumeRoute ? { deliveryContext: resumeRoute } : {}),
                    assertCurrent: retained.assertCurrent,
                    replyExpectation: "optional",
                    abortSignal: signal,
                  },
                  params.requestOwners,
                ),
              );
              const accepted = await receipt.accepted;
              if (!accepted.ok) {
                throw new Error(accepted.error);
              }
              const outcome = await receipt.settled;
              // Once execution starts, the ordinary turn owns its failure.
              // It is no longer an undelivered tool result.
              if (outcome.status === "failed" && !outcome.executionStarted) {
                throw new Error(outcome.error ?? "Tool result resume failed");
              }
            },
          ),
        "agent:tool-handoff",
      )
        .catch(async (error: unknown) => {
          const reason = formatErrorMessage(error);
          log.error(params.name + " handoff failed: " + reason);
          // An undelivered result must not leave the conversation silent.
          const { appendAssistantMessageToSessionTranscript } =
            await import("../../config/sessions/transcript.js");
          const notice = await appendAssistantMessageToSessionTranscript({
            agentId: caller.agentId,
            sessionKey: caller.sessionKey,
            storePath,
            // The captured conversation only: a same-ID reset rotates the lifecycle revision.
            expectedSessionId: params.sessionId,
            expectedLifecycleRevision: target.lifecycleRevision ?? null,
            idempotencyKey: contextKey + ":undelivered",
            text:
              `${params.name} could not continue this conversation automatically: ${reason}. ` +
              (result
                ? `Its result: ${params.formatResult(result)}. Send a message to continue from it; do not repeat it.`
                : "Send a message to retry."),
          }).catch((noticeError: unknown) => ({
            ok: false,
            reason: formatErrorMessage(noticeError),
          }));
          if (!notice.ok) {
            log.error(params.name + " handoff notice failed: " + notice.reason);
          }
        })
        .finally(() => {
          handoffSettled.resolve(undefined);
          pending.delete(operation);
          releaseWork?.();
          retained.release();
        }),
    );
    // The shared async-result receipt is also the yield owner's continuation evidence.
    return handoffResult;
  } catch (error) {
    handoffSettled.resolve(undefined);
    pending.delete(operation);
    releaseWork?.();
    continuation?.release();
    throw error;
  }
}
