import crypto from "node:crypto";
import { formatErrorMessage } from "@openclaw/normalization-core/error-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { SessionPermissionMode } from "../../../packages/gateway-protocol/src/schema/sessions-row.js";
import { appendSessionTranscriptReport } from "../../config/sessions/session-accessor.js";
import { preparePendingInputRequest } from "../../config/sessions/session-accessor.pending-input-request.js";
import { runWithoutOwnedSessionTranscriptWrites } from "../../config/sessions/transcript-write-context-store.js";
import { captureOwnedTranscriptSenderAssertion } from "../../config/sessions/transcript-write-context.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { readAgentSelfHeldRefusal } from "../../gateway/agent-turn/agent-admission-refusal.js";
import type { McpCurrentConversationOrigin } from "../../gateway/mcp-grant-store.js";
import { captureOrdinaryOperatorRecoverySource } from "../../gateway/operator-run-recovery-source.js";
import {
  queuedChatInputAdmission,
  withQueuedSessionsSendDelivery,
  type QueuedChatInputAdmission,
} from "../../gateway/queued-chat-input-admission.js";
import { runWithInProcessGatewaySessionMutation } from "../../gateway/server-plugin-in-process-dispatch.js";
import type { GatewaySessionStoreTarget } from "../../gateway/session-utils-store.types.js";
import { withSystemEventOwner } from "../../infra/system-event-ownership.js";
import { enqueueSystemEventEntry, SystemEventQueueFullError } from "../../infra/system-events.js";
import { stringifyRouteThreadId } from "../../plugin-sdk/channel-route.js";
import {
  buildAgentMainSessionKey,
  isUnscopedSessionKeySentinel,
  normalizeAgentId,
} from "../../routing/session-key.js";
import {
  annotateInterSessionPromptText,
  type InputProvenance,
} from "../../sessions/input-provenance.js";
import {
  getSessionControllerOperation,
  registerReplyOperationSuccessorBarrier,
} from "../../sessions/session-controller.js";
import {
  steerSessionControllerOperation,
  type SessionControllerSteerResult,
} from "../../sessions/session-controller.steer.js";
import { captureSessionTarget } from "../../sessions/session-controller.target.js";
import { isCronRunSessionKey, parseAgentSessionKey } from "../../sessions/session-key-utils.js";
import type { UserTurnInput } from "../../sessions/user-turn-input.types.js";
import { getUserTurnTranscriptAdmissionOwner } from "../../sessions/user-turn-transcript-admission.js";
import { settleUserTurnPendingInput } from "../../sessions/user-turn-transcript-processing.js";
import {
  buildPersistedUserTurnMessage,
  buildRunUserTurnIdempotencyKey,
  createUserTurnTranscriptRecorder,
  type UserTurnTranscriptRecorder,
} from "../../sessions/user-turn-transcript.js";
import { createDeferredCore } from "../../shared/deferred.js";
import type { DeliveryContext } from "../../utils/delivery-context.types.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../../utils/message-channel.js";
import { listAgentIds } from "../agent-scope.js";
import { runAgentHarnessBeforeMessageWriteHook } from "../harness/hook-helpers.js";
import { resolveNestedAgentLaneForSession } from "../lanes.js";
import { resolveSenderRestrictedSpawnError } from "../spawn-requester-policy.js";
import { jsonResult } from "./common.js";
import {
  getGatewayToolCallerIdentity,
  resolveGatewayToolOperatorSelection,
} from "./gateway-caller-context.js";
import {
  bindAgentToolGatewayRequest,
  callInProcessGatewayToolWithCreation,
  hasInProcessGatewayToolContext,
  type AgentToolGatewayRequestCaller,
} from "./in-process-gateway.js";
import { recordSessionToolActionFact } from "./sessions-access.js";
import type { SessionsSendReplyDestination } from "./sessions-send-tool.types.js";

export const callSessionsSendGateway: AgentToolGatewayRequestCaller = async <T>(
  request: Parameters<AgentToolGatewayRequestCaller>[0],
): Promise<T> => await bindAgentToolGatewayRequest({ forwardAbortSignal: false })<T>(request);

export function buildSessionsSendAgentParams(params: {
  message: string;
  agentId: string;
  sessionKey: string;
  idempotencyKey: string;
  nativeChild: boolean;
  inputProvenance: InputProvenance;
  replyDestination?: SessionsSendReplyDestination;
}) {
  const destination = params.replyDestination;
  return {
    message: params.message,
    agentId: params.agentId,
    sessionKey: params.sessionKey,
    idempotencyKey: params.idempotencyKey,
    deliver: destination !== undefined,
    sourceReplyDeliveryMode:
      params.nativeChild || destination || params.inputProvenance.kind === "external_user"
        ? ("automatic" as const)
        : ("message_tool_only" as const),
    channel: destination?.channel ?? INTERNAL_MESSAGE_CHANNEL,
    ...(destination
      ? {
          to: destination.to,
          ...(destination.accountId ? { accountId: destination.accountId } : {}),
          ...(destination.threadId ? { threadId: destination.threadId } : {}),
        }
      : {}),
    lane: resolveNestedAgentLaneForSession(params.sessionKey),
    inputProvenance: params.inputProvenance,
  };
}

export async function notifySessionsSendSession(params: {
  message: string;
  inputProvenance: InputProvenance;
  sessionKey: string;
  targetAgentId: string;
  runId: string;
  displayKey: string;
  assertCurrent?: () => void;
}): Promise<ReturnType<typeof jsonResult>> {
  const selection = resolveGatewayToolOperatorSelection();
  let error = "Notification was not queued.";
  const enqueue = () => {
    selection.assertCurrent();
    params.assertCurrent?.();
    try {
      return enqueueSystemEventEntry(
        annotateInterSessionPromptText(params.message, params.inputProvenance),
        withSystemEventOwner(
          {
            sessionKey: params.sessionKey,
            contextKey: `session-notify:${params.runId}`,
            inputProvenance: params.inputProvenance,
          },
          params.targetAgentId,
        ),
        { throwOnFull: true },
      );
    } catch (cause) {
      if (!(cause instanceof SystemEventQueueFullError)) {
        throw cause;
      }
      error = cause.message;
      return null;
    }
  };
  const event = selection.operatorAuthority
    ? await runWithInProcessGatewaySessionMutation(
        {
          sessionKey: params.sessionKey,
          agentId: params.targetAgentId,
          resolveGatewayContext: getGatewayToolCallerIdentity()?.gatewayContextResolver,
        },
        (assertCurrent) => {
          assertCurrent();
          return enqueue();
        },
      )
    : enqueue();
  if (!event?.id) {
    return jsonResult({
      runId: params.runId,
      status: "error",
      sessionKey: params.displayKey,
      error,
    });
  }
  return jsonResult({
    status: "queued",
    sessionKey: params.displayKey,
    notificationId: event.id,
    durability: "process",
    runStarted: false,
  });
}

function resolveCronRunScopedFallbackSessionKey(sessionKey: string): string | undefined {
  if (!isCronRunSessionKey(sessionKey)) {
    return undefined;
  }
  const parsed = parseAgentSessionKey(sessionKey);
  const fallbackRest = parsed?.rest.match(/^([\s\S]+):run:[^:]+$/)?.[1];
  return parsed && fallbackRest ? `agent:${parsed.agentId}:${fallbackRest}` : undefined;
}

type SessionsSendDeliveryParams = {
  cfg: OpenClawConfig;
  callGateway: AgentToolGatewayRequestCaller;
  runId: string;
  sendParams: Record<string, unknown> & {
    message: string;
    agentId: string;
    inputProvenance: InputProvenance;
    sourceReplyDeliveryMode: "automatic" | "message_tool_only";
    deliver?: boolean;
    channel?: string;
    to?: string;
    accountId?: string;
    threadId?: string | number;
  };
  sessionKey: string;
  sessionStoreTarget: Pick<GatewaySessionStoreTarget, "agentId" | "canonicalKey" | "storePath">;
  requestedSessionKey?: string;
  workerMessageOwner?: string;
  peerDelivery?: boolean;
  allowActiveRunQueueDelivery?: boolean;
  expectedSessionId?: string;
  preparedTargetSessionId?: string;
  retainAcceptance?: boolean;
  assertDispatchCurrent?: () => void;
  assertSendCurrent?: () => void;
  sourceOrigin?: DeliveryContext;
  currentConversationOrigin?: McpCurrentConversationOrigin;
  prepareFallback?: (sessionKey: string) => Promise<{
    callGateway: AgentToolGatewayRequestCaller;
    assertCurrent: () => void;
    close: () => void;
  }>;
  mode?: "steer" | "followup";
  /** Mode of a restricted sender whose request the target must run within. */
  senderPermissionMode?: SessionPermissionMode;
  rejectedSteerInput?: QueuedChatInputAdmission;
};

export type SessionsSendStart =
  | {
      ok: true;
      runId: string;
      targetDisposition: "queued" | "steered";
      steeredRunId?: string;
      a2aSessionKey?: string;
    }
  | {
      ok: false;
      result: ReturnType<typeof jsonResult<Record<string, unknown>>>;
      selfHeld?: ReturnType<typeof readAgentSelfHeldRefusal>;
    };

const FALLBACK_STEER_REJECTIONS = new Set<
  Extract<SessionControllerSteerResult, { status: "rejected" }>["reason"]
>([
  "no_active_run",
  "not_running",
  "stale_run",
  "injection_unavailable",
  "guarded_injection_unsupported",
]);

export async function trySessionsSendActiveRunDelivery(
  params: SessionsSendDeliveryParams,
  ownChild: boolean,
  childReport?: true,
): Promise<
  SessionsSendStart | { fallbackSessionKey?: string; rejectedSteerInput?: QueuedChatInputAdmission }
> {
  const caller = getGatewayToolCallerIdentity();
  const admittedCaller = Boolean(caller?.operationalRunInstance);
  let recorder: UserTurnTranscriptRecorder | undefined;
  let accepted = false;
  let releaseCleanup: (() => void) | undefined;
  let cleanupSignal: AbortSignal | undefined;
  let deliveryError: unknown;
  let retainSettlement: (() => void) | undefined;
  try {
    const selection = resolveGatewayToolOperatorSelection({ requireRequesterOrigin: true });
    selection.assertCurrent();
    let fallbackSessionKey: string | undefined;
    const activeOperation =
      params.mode === "steer" || (params.mode !== "followup" && params.allowActiveRunQueueDelivery)
        ? getSessionControllerOperation(
            params.sessionStoreTarget.canonicalKey,
            captureSessionTarget({
              storeScope: params.sessionStoreTarget.storePath,
              sessionKey: params.sessionStoreTarget.canonicalKey,
              agentId: params.sessionStoreTarget.agentId,
            }),
          )
        : undefined;
    const activeRunSessionId = activeOperation?.sessionId;
    const expectedActiveSessionId = params.expectedSessionId ?? params.preparedTargetSessionId;
    if (
      activeRunSessionId &&
      expectedActiveSessionId &&
      activeRunSessionId !== expectedActiveSessionId
    ) {
      throw new Error("active run session incarnation changed");
    }
    const { inputProvenance, message: messageText } = params.sendParams;
    if (activeOperation && activeRunSessionId && messageText) {
      const requesterOrigin = selection.requesterOrigin;
      if (!requesterOrigin && params.currentConversationOrigin !== "server-session") {
        return {};
      }
      let assertSenderWrite = captureOwnedTranscriptSenderAssertion(
        params.sessionStoreTarget.canonicalKey,
      );
      let assertSessionWrite: (() => void) | undefined;
      const assertInputCurrent = () => {
        if (!accepted) {
          selection.assertCurrent();
          params.assertSendCurrent?.();
          assertSenderWrite?.();
          assertSessionWrite?.();
        }
      };
      const guarded = Boolean(
        selection.operatorAuthority ||
        admittedCaller ||
        params.assertSendCurrent ||
        assertSenderWrite,
      );
      assertInputCurrent();
      const durablePeer =
        !childReport &&
        inputProvenance.kind === "inter_session" &&
        inputProvenance.sourceTool === "sessions_send";
      const input: UserTurnInput = {
        text: messageText,
        provenance: inputProvenance,
        ...(params.workerMessageOwner
          ? {
              sender: {
                id: params.workerMessageOwner,
                identity: { type: "profile", id: params.workerMessageOwner },
              },
            }
          : {}),
        ...(requesterOrigin ? { requesterOrigin } : {}),
        ...(inputProvenance.sourceRole === "subagent" ? { display: false as const } : {}),
        idempotencyKey: buildRunUserTurnIdempotencyKey(params.runId),
      };
      const originalMessage = buildPersistedUserTurnMessage(input);
      const message = durablePeer
        ? withQueuedSessionsSendDelivery(
            originalMessage,
            params.sendParams,
            caller?.agentId,
            params.peerDelivery === true,
          )
        : originalMessage;
      const inputRecorder = createUserTurnTranscriptRecorder({
        assertOriginalInputCommit: assertInputCurrent,
        input,
        ...(durablePeer
          ? {
              message,
              beforeMessageWrite: (
                context: Parameters<typeof runAgentHarnessBeforeMessageWriteHook>[0],
              ) => {
                const prepared = runAgentHarnessBeforeMessageWriteHook(context);
                assertInputCurrent();
                return prepared;
              },
            }
          : {}),
        target: {
          sessionId: activeRunSessionId,
          expectedSessionId: activeRunSessionId,
          sessionKey: params.sessionStoreTarget.canonicalKey,
          sessionEntry: undefined,
          agentId: params.sessionStoreTarget.agentId,
          storePath: params.sessionStoreTarget.storePath,
          config: params.cfg,
        },
      });
      if (durablePeer) {
        recorder = inputRecorder;
        cleanupSignal = activeOperation.abortSignal;
      }
      const steerTarget = async (): Promise<SessionControllerSteerResult> => {
        if (durablePeer) {
          const recoverySource = captureOrdinaryOperatorRecoverySource(selection.operatorAuthority);
          if (
            !(await inputRecorder.stageApproved!({
              runId: params.runId,
              recoverySource:
                recoverySource && params.senderPermissionMode
                  ? { ...recoverySource, permissionCeiling: params.senderPermissionMode }
                  : recoverySource,
              assertCurrent: assertInputCurrent,
              assertAdmittedCurrent: () => activeOperation.abortSignal.throwIfAborted(),
            }))
          ) {
            if (inputRecorder.isPendingInputConsumed?.()) {
              await settleUserTurnPendingInput(inputRecorder);
              return { status: "accepted" as const };
            }
            throw new Error("Peer steering input was not durably admitted");
          }
          let settlement: Promise<void> | undefined;
          const settle = () =>
            (settlement ??= settleUserTurnPendingInput(
              inputRecorder,
              activeOperation.abortSignal,
              activeOperation.result?.kind === "failed" ? activeOperation.result.cause : undefined,
              false,
              "cancelled",
              accepted,
            ));
          if (!activeOperation.result) {
            releaseCleanup = activeOperation.registerExecutionCleanup(settle);
            retainSettlement = () =>
              registerReplyOperationSuccessorBarrier({
                operation: activeOperation,
                sessionId: activeRunSessionId,
                sessionKeys: [params.sessionStoreTarget.canonicalKey],
                deferUntilClear: true,
                start: async () => {
                  await settle();
                  releaseCleanup?.();
                },
              });
          }
        }
        return steerSessionControllerOperation({
          operation: activeOperation,
          text: messageText,
          abortOnUnconfirmedTranscript: false,
          options: {
            steeringMode: "all",
            debounceMs: 0,
            ...(childReport ? { childReport } : {}),
            onQueueAccepted: (value) => {
              if (value) {
                accepted = true;
                assertSenderWrite = undefined;
              }
            },
            ...(guarded ? { assertCurrent: assertInputCurrent } : {}),
            waitForTranscriptCommit: false,
            userTurnTranscriptRecorder: inputRecorder,
          },
        });
      };
      const queue = () =>
        assertSenderWrite ? runWithoutOwnedSessionTranscriptWrites(steerTarget) : steerTarget();
      const steer = selection.operatorAuthority
        ? await runWithInProcessGatewaySessionMutation(
            {
              sessionKey: params.sessionKey,
              agentId: params.sendParams.agentId,
              resolveGatewayContext: caller?.gatewayContextResolver,
            },
            (assertMutationCurrent) => {
              assertSessionWrite = assertMutationCurrent;
              assertInputCurrent();
              return queue();
            },
          )
        : await queue();
      if (steer.status === "accepted") {
        accepted = true;
        return {
          ok: true,
          runId: params.runId,
          targetDisposition: "steered",
          steeredRunId: steer.targetRunId,
        };
      }
      if (steer.status === "indeterminate") {
        accepted = true;
        throw new Error(steer.errorMessage);
      }
      const pendingInput = durablePeer
        ? getUserTurnTranscriptAdmissionOwner(inputRecorder)?.pendingInput()
        : undefined;
      const rejectedSteerInput: QueuedChatInputAdmission | undefined = pendingInput && {
        target: {
          agentId: params.sessionStoreTarget.agentId,
          storePath: params.sessionStoreTarget.storePath,
          sessionKey: params.sessionStoreTarget.canonicalKey,
          sessionId: activeRunSessionId,
          inputId: pendingInput.inputId,
          runId: params.runId,
          message,
          requestHash: preparePendingInputRequest({ message, runId: params.runId }).requestHash,
        },
        reclaimCancelledSourceTurn: true,
      };
      if (
        params.allowActiveRunQueueDelivery &&
        !isCronRunSessionKey(params.requestedSessionKey ?? params.sessionKey) &&
        FALLBACK_STEER_REJECTIONS.has(steer.reason)
      ) {
        return { rejectedSteerInput };
      }
      fallbackSessionKey = ownChild
        ? undefined
        : resolveCronRunScopedFallbackSessionKey(params.sessionKey);
      if (
        (!ownChild && (params.expectedSessionId || !fallbackSessionKey)) ||
        (!ownChild && !FALLBACK_STEER_REJECTIONS.has(steer.reason))
      ) {
        const errorPart = steer.errorMessage ? ` error=${steer.errorMessage}` : "";
        throw new Error(
          `queue_message_failed reason=${steer.reason} sessionId=${activeRunSessionId} gatewayHealth=live${errorPart}`,
        );
      }
      return { fallbackSessionKey, ...(fallbackSessionKey ? {} : { rejectedSteerInput }) };
    }
    return { fallbackSessionKey };
  } catch (error) {
    deliveryError = error;
    return deliveryFailure(params, error);
  } finally {
    if (accepted) {
      retainSettlement?.();
    } else {
      releaseCleanup?.();
      await settleUserTurnPendingInput(recorder, cleanupSignal, deliveryError);
    }
  }
}

const REQUESTER_MESSAGE_CUSTOM_TYPE = "sessions-send-child-message";

export async function recordSessionsSendForRequester(
  params: SessionsSendDeliveryParams & { displayKey: string },
) {
  const accepted = (targetDisposition: "queued" | "steered") =>
    jsonResult({
      runId: params.runId,
      status: "accepted",
      sessionKey: params.displayKey,
      targetDisposition,
      delivery: { status: "skipped" },
    });
  const active = await trySessionsSendActiveRunDelivery(
    { ...params, mode: undefined, allowActiveRunQueueDelivery: true },
    true,
    true,
  );
  if ("ok" in active) {
    return active.ok ? accepted("steered") : active.result;
  }
  params.assertSendCurrent?.();
  const { agentId, canonicalKey, storePath } = params.sessionStoreTarget;
  const appended = await runWithoutOwnedSessionTranscriptWrites(() =>
    appendSessionTranscriptReport(
      { agentId, sessionKey: canonicalKey, storePath, sessionId: params.preparedTargetSessionId },
      {
        kind: "custom",
        customTypes: [REQUESTER_MESSAGE_CUSTOM_TYPE],
        selectReport: () => ({
          customType: REQUESTER_MESSAGE_CUSTOM_TYPE,
          content: params.sendParams.message,
          display: false,
        }),
      },
    ),
  );
  if (!appended.ok) {
    return deliveryFailure(params, `Message was not recorded: ${appended.error.code}`).result;
  }
  recordSessionToolActionFact({
    operation: "send",
    fact: "committed",
    targetAgentId: agentId,
    targetSessionKey: canonicalKey,
  });
  return accepted("queued");
}

function resolveSendMutationGuards(
  params: Pick<SessionsSendDeliveryParams, "assertDispatchCurrent" | "assertSendCurrent">,
) {
  if (params.assertSendCurrent && !hasInProcessGatewayToolContext()) {
    return {
      assertDispatchCurrent: () => {
        params.assertDispatchCurrent?.();
        params.assertSendCurrent?.();
      },
    };
  }
  return {
    assertDispatchCurrent: params.assertDispatchCurrent,
    ...(params.assertSendCurrent ? { sessionMutationCommitGuard: params.assertSendCurrent } : {}),
  };
}

export async function startSessionsSendAgentRun(
  params: SessionsSendDeliveryParams & { fallbackSessionKey?: string },
): Promise<SessionsSendStart> {
  const { fallbackSessionKey } = params;
  const caller = getGatewayToolCallerIdentity();
  let fallback:
    | Awaited<ReturnType<NonNullable<SessionsSendDeliveryParams["prepareFallback"]>>>
    | undefined;
  try {
    const selection = resolveGatewayToolOperatorSelection({ requireRequesterOrigin: true });
    if (fallbackSessionKey) {
      fallback = await params.prepareFallback?.(fallbackSessionKey);
    }
    const sourceOrigin = fallbackSessionKey ? undefined : params.sourceOrigin;
    const sendParams = sourceOrigin
      ? {
          ...params.sendParams,
          channel: sourceOrigin.channel ?? params.sendParams.channel,
          accountId: sourceOrigin.accountId,
          to: sourceOrigin.to,
          threadId: stringifyRouteThreadId(sourceOrigin.threadId),
        }
      : params.sendParams;
    const accepted = params.retainAcceptance
      ? createDeferredCore<{ runId: string; admissionPending?: boolean }>()
      : undefined;
    const assertSendCurrent = fallback?.assertCurrent ?? params.assertSendCurrent;
    assertSendCurrent?.();
    const request: Parameters<AgentToolGatewayRequestCaller>[0] = {
      method: "agent",
      ...(caller && (selection.requesterOrigin || params.workerMessageOwner)
        ? {
            agentToolCaller: {
              agentId: caller.agentId,
              sessionKey: caller.sessionKey,
              runtimePolicySessionKey: caller.runtimePolicySessionKey,
              requesterOrigin: selection.requesterOrigin,
              workerMessageOwner: params.workerMessageOwner,
              ...(params.senderPermissionMode
                ? { senderPermissionMode: params.senderPermissionMode }
                : {}),
            },
          }
        : {}),
      params: fallbackSessionKey
        ? {
            ...sendParams,
            sessionKey: fallbackSessionKey,
            idempotencyKey: crypto.randomUUID(),
          }
        : sendParams,
      timeoutMs: 10_000,
      ...resolveSendMutationGuards({ ...params, assertSendCurrent }),
      ...(accepted
        ? {
            expectFinal: true,
            onAccepted: (payload: unknown) => {
              const receipt = asOptionalRecord(payload);
              if (
                receipt?.status === "accepted" &&
                typeof receipt.runId === "string" &&
                receipt.admissionPending !== true
              ) {
                accepted.resolve({ runId: receipt.runId });
              }
            },
          }
        : {}),
    };
    const dispatch = () =>
      (fallback?.callGateway ?? params.callGateway)<{
        runId: string;
        admissionPending?: boolean;
      }>(request);
    const responsePromise =
      params.rejectedSteerInput && !fallbackSessionKey
        ? queuedChatInputAdmission.run(params.rejectedSteerInput, dispatch)
        : dispatch();
    const response = await (accepted
      ? Promise.race([accepted.promise, responsePromise])
      : responsePromise);
    const responseRunId =
      typeof response?.runId === "string" && response.runId ? response.runId : params.runId;
    if (response?.admissionPending === true) {
      return {
        ok: false,
        result: jsonResult({
          runId: responseRunId,
          status: "error",
          error: "Gateway admission is still pending; inspect this run before retrying.",
          sentBeforeError: true,
          sessionKey: fallbackSessionKey ?? params.requestedSessionKey ?? params.sessionKey,
        }),
      };
    }
    return {
      ok: true,
      runId: responseRunId,
      targetDisposition: "queued",
      ...(fallbackSessionKey ? { a2aSessionKey: fallbackSessionKey } : {}),
    };
  } catch (err) {
    const failure = deliveryFailure(params, err);
    return fallbackSessionKey ? { ok: false, result: failure.result } : failure;
  } finally {
    fallback?.close();
  }
}

function deliveryFailure(params: SessionsSendDeliveryParams, error: unknown) {
  const sessionKey = params.requestedSessionKey ?? params.sessionKey;
  const message =
    error instanceof Error ? error.message : typeof error === "string" ? error : "error";
  return {
    selfHeld: readAgentSelfHeldRefusal(error),
    ok: false as const,
    result: jsonResult({
      runId: params.runId,
      status: "error",
      error:
        sessionKey === params.sessionKey
          ? message
          : message.replaceAll(params.sessionKey, () => sessionKey),
      sessionKey,
    }),
  };
}

export function resolveConfiguredAgentMainSessionKey(params: {
  cfg: OpenClawConfig;
  agentId: string;
  mainKey: string;
}): string | undefined {
  const agentId = normalizeAgentId(params.agentId);
  if (!listAgentIds(params.cfg).includes(agentId)) {
    return undefined;
  }
  return buildAgentMainSessionKey({ agentId, mainKey: params.mainKey });
}

export function isConfiguredAgentMainSessionKey(params: {
  cfg: OpenClawConfig;
  sessionKey: string;
  mainKey: string;
}): boolean {
  if (isUnscopedSessionKeySentinel(params.sessionKey)) {
    return false;
  }
  if (params.sessionKey === params.mainKey) {
    return true;
  }
  const agentId = parseAgentSessionKey(params.sessionKey)?.agentId;
  return agentId
    ? params.sessionKey ===
        resolveConfiguredAgentMainSessionKey({
          cfg: params.cfg,
          agentId,
          mainKey: params.mainKey,
        })
    : false;
}

export async function createConfiguredAgentMainSession(params: {
  mode?: "followup" | "steer" | "notify" | "resume";
  inheritedToolPolicySource?: "sender";
  callGateway: AgentToolGatewayRequestCaller;
  agentId: string;
  sessionKey: string;
  requesterSessionKey?: string;
  useTrustedInProcessCreation: boolean;
  assertCurrent?: () => void;
}): Promise<void> {
  const requesterPolicyError = resolveSenderRestrictedSpawnError({ ...params, visible: true });
  if (requesterPolicyError) {
    throw new Error(requesterPolicyError);
  }
  if (params.mode === "notify" || params.mode === "resume") {
    throw new Error(
      "Cannot notify or resume a missing session. Use mode=followup to start a new turn.",
    );
  }
  try {
    params.assertCurrent?.();
    const createParams = {
      key: params.sessionKey,
      agentId: params.agentId,
    };
    if (
      params.useTrustedInProcessCreation &&
      params.requesterSessionKey &&
      hasInProcessGatewayToolContext()
    ) {
      await callInProcessGatewayToolWithCreation(
        "sessions.create",
        createParams,
        {
          via: "internal",
          actor: { type: "agent", id: params.requesterSessionKey },
        },
        { sessionMutationCommitGuard: params.assertCurrent },
      );
    } else {
      await params.callGateway({
        method: "sessions.create",
        params: createParams,
        ...resolveSendMutationGuards({ assertSendCurrent: params.assertCurrent }),
        timeoutMs: 10_000,
      });
    }
  } catch (err) {
    throw new Error(formatErrorMessage(err), { cause: err });
  }
}
