import { setTimeout } from "node:timers/promises";
import { formatErrorMessage } from "@openclaw/normalization-core/error-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { SessionPermissionMode } from "../../../packages/gateway-protocol/src/schema/sessions-row.js";
import { resolveEnvelopeFormatOptions } from "../../auto-reply/envelope.js";
import { buildInboundUserContext } from "../../auto-reply/reply/inbound-meta.js";
import {
  MessageInjectionAcceptedUnconfirmedError,
  MessageInjectionWithdrawnError,
} from "../../auto-reply/reply/message-injection-authority.js";
import { resolveInboundReplyToolAuthorityOverlay } from "../../auto-reply/reply/reply-tool-authority-inbound.js";
import {
  prepareSteeringDelivery,
  shouldWaitForAutomation,
} from "../../auto-reply/reply/steering-delivery-preparation.js";
import { bindRequesterProfile } from "../../auto-reply/requester-profile.js";
import {
  appendSessionTranscriptReport,
  loadExactSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { readSessionSubmittedInput } from "../../config/sessions/session-pending-input-source.js";
import { runWithoutOwnedSessionTranscriptWrites } from "../../config/sessions/transcript-write-context-store.js";
import { captureOwnedTranscriptSenderAssertion } from "../../config/sessions/transcript-write-context.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { readAgentSelfHeldRefusal } from "../../gateway/agent-turn/agent-admission-refusal.js";
import type { McpCurrentConversationOrigin } from "../../gateway/mcp-grant-store.js";
import {
  captureOrdinaryOperatorRecoverySource,
  captureOwnerRelaySource,
} from "../../gateway/operator-run-recovery-source.js";
import { runWithInProcessGatewaySessionMutation } from "../../gateway/server-plugin-in-process-dispatch.js";
import type { GatewaySessionStoreTarget } from "../../gateway/session-utils-store.types.js";
import { isGatewayTransportError } from "../../gateway/transport-error.js";
import { waitForAbortSignal } from "../../infra/abort-signal.js";
import { getAgentRunContext } from "../../infra/agent-run-registry.js";
import { createExecRequestOwner, holdExecRequestOwners } from "../../infra/exec-request-context.js";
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
import type {
  ReplyMessageInjectionOptions,
  ReplyOperation,
  ReplyToolAuthorityOverlay,
} from "../../sessions/session-controller.contracts.js";
import { captureReplySessionExecutionSelection } from "../../sessions/session-controller.execution-selection.js";
import { getSessionControllerOperation } from "../../sessions/session-controller.js";
import { captureReplyMessageInjectionTarget } from "../../sessions/session-controller.message-injection.js";
import { getRpcSource } from "../../sessions/session-controller.rpc-sources.js";
import {
  steerSessionControllerOperation,
  type SessionControllerSteerResult,
} from "../../sessions/session-controller.steer.js";
import { captureSessionTarget } from "../../sessions/session-controller.target.js";
import { isCronRunSessionKey, parseAgentSessionKey } from "../../sessions/session-key-utils.js";
import {
  buildRunUserTurnIdempotencyKey,
  createUserTurnTranscriptRecorder,
} from "../../sessions/user-turn-transcript.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { getResidentUserProfileDisplay } from "../../state/user-profile-list.js";
import type { DeliveryContext } from "../../utils/delivery-context.types.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../../utils/message-channel.js";
import type { AdmittedRunOperatorAuthority } from "../admitted-run-context.js";
import { listAgentIds } from "../agent-scope.js";
import { bindWorkerToolPreparation } from "../harness/host-private-capabilities.js";
import { bindPreparedToolAuthority } from "../harness/tool-authority-preparation.js";
import { resolveNestedAgentLaneForSession } from "../lanes.js";
import { resolveRequesterPrincipalKey } from "../requester-origin.js";
import { readAgentRunAbortCause } from "../run-termination.js";
import { resolveSenderRestrictedSpawnError } from "../spawn-requester-policy.js";
import { jsonResult } from "./common.js";
import {
  getGatewayToolCallerIdentity,
  resolveGatewayToolOperatorSelection,
} from "./gateway-caller-context.js";
import {
  bindAgentToolGatewayRequest,
  callInProcessGatewayToolWithCreation,
  getInProcessGatewayToolContext,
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
  };
  sessionKey: string;
  sessionStoreTarget: Pick<GatewaySessionStoreTarget, "agentId" | "canonicalKey" | "storePath">;
  requestedSessionKey?: string;
  workerMessageOwner?: string;
  workerMessageAuthority?: AdmittedRunOperatorAuthority;
  /** The sender is the target itself or its own child. */
  mayCutStep?: boolean;
  targetSessionEntry?: SessionEntry;
  allowActiveRunQueueDelivery?: boolean;
  onSteerPending?: (pending: boolean) => void;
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

async function prepareOwnerSteer(
  params: SessionsSendDeliveryParams,
  operation: ReplyOperation,
  target: NonNullable<ReturnType<typeof captureReplyMessageInjectionTarget>>,
  caller: ReplyToolAuthorityOverlay,
  inboundContext: { text: string },
  assertCurrent: () => void,
  collaborative: boolean,
): Promise<
  { options: Partial<ReplyMessageInjectionOptions>; release: () => void } | "queue" | undefined
> {
  const peerOwned =
    target.runId !== undefined &&
    getAgentRunContext(target.runId)?.replyOwnedByPeerSession === true;
  if (peerOwned) {
    const source = getGatewayToolCallerIdentity();
    const peer = getRpcSource(target.runId)?.adapter.questionRequester;
    if (peer?.agentId !== source?.agentId || peer?.sessionKey !== source?.sessionKey) {
      return undefined;
    }
  }
  const { prepareReplyMessageContinuation } =
    await import("../../sessions/session-controller.message-join.js");
  const { agentId, canonicalKey: sessionKey, storePath } = params.sessionStoreTarget;
  const entry = params.targetSessionEntry;
  const delivery = prepareSteeringDelivery({
    agentId,
    sessionKey,
    storePath,
    entry,
    assertCurrent,
  });
  let retained = false;
  try {
    const joined = await prepareReplyMessageContinuation({
      target,
      delivery,
      assertCurrent,
      input: {
        kind: "continuation",
        caller,
        config: params.cfg,
        executionSelection: captureReplySessionExecutionSelection({
          config: params.cfg,
          agentId,
          sessionEntry: entry,
        }),
      },
    });
    const prepared = joined.kind === "prepared" ? joined : undefined;
    if (joined.kind === "deferred") {
      return "queue";
    }
    if (
      !prepared &&
      !collaborative &&
      operation.requesterPrincipalKey !== resolveRequesterPrincipalKey(caller)
    ) {
      return undefined;
    }
    retained = true;
    return {
      options: {
        toolAuthorityPreparation: bindPreparedToolAuthority(
          bindWorkerToolPreparation({
            authorityKind: "source-bound" as const,
            assertCurrent,
            compatAssertCurrent: () => {
              assertCurrent();
              prepared?.read();
            },
            prepareCurrent: async () => {
              await prepared?.prepareCurrent();
              await delivery.prepareCurrent();
            },
          }),
        ),
        ...(peerOwned || (!prepared && !collaborative)
          ? {}
          : {
              isInboundUserMessage: true,
              allowPendingUserInputAnswer: false,
              steeringTiming: "after-tool" as const,
              currentInboundContext: inboundContext,
              ...(prepared
                ? {
                    toolAuthorityFingerprint: prepared.fingerprint,
                    personalToolParticipant: caller,
                  }
                : { toolAuthorityOverlay: caller, allowCollaborativeSteering: true }),
            }),
      },
      release: () => {
        prepared?.release();
        delivery.release();
      },
    };
  } finally {
    if (!retained) {
      delivery.release();
    }
  }
}

export async function trySessionsSendActiveRunDelivery(
  params: SessionsSendDeliveryParams,
  ownChild: boolean,
  childReport?: true,
): Promise<SessionsSendStart | { fallbackSessionKey?: string }> {
  const caller = getGatewayToolCallerIdentity();
  const admittedCaller = Boolean(caller?.operationalRunInstance);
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
      const context = getInProcessGatewayToolContext(caller?.gatewayContextResolver);
      const acceptedAt = Date.now();
      let accepted = false;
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
      const operatorAuthority = params.workerMessageAuthority;
      const ownerContext = {
        SessionKey: params.sessionStoreTarget.canonicalKey,
        SenderId: operatorAuthority?.profileId,
        Provider: INTERNAL_MESSAGE_CHANNEL,
        Surface: INTERNAL_MESSAGE_CHANNEL,
        OriginatingChannel: INTERNAL_MESSAGE_CHANNEL,
        ChatType: "direct",
      };
      if (operatorAuthority) {
        bindRequesterProfile(ownerContext, {
          id: operatorAuthority.profileId,
          displayName: getResidentUserProfileDisplay(operatorAuthority.profileId).displayName,
          isCurrent: () => {
            try {
              assertInputCurrent();
              return true;
            } catch {
              return false;
            }
          },
        });
      }
      const ownerInput = operatorAuthority
        ? resolveInboundReplyToolAuthorityOverlay({
            ctx: ownerContext,
            sessionEntry: params.targetSessionEntry,
            senderIsOwner: operatorAuthority.grant.owner,
            operatorAuthority,
            disableTools: false,
          })
        : undefined;
      const ownerConfig = context?.getCommittedRuntimeConfig?.() ?? params.cfg;
      const queuePolicy = ownerConfig.messages?.queue;
      const otherPerson =
        ownerInput &&
        activeOperation.requesterPrincipalKey !== undefined &&
        activeOperation.requesterPrincipalKey !== resolveRequesterPrincipalKey(ownerInput);
      const collaborative = Boolean(otherPerson && queuePolicy?.allowCollaborativeSteering);
      const target = ownerInput && captureReplyMessageInjectionTarget(activeOperation);
      if (
        ownerInput &&
        (!target ||
          shouldWaitForAutomation(target.runId, INTERNAL_MESSAGE_CHANNEL, activeOperation))
      ) {
        return {};
      }
      const ownerSteer =
        ownerInput &&
        target &&
        (await prepareOwnerSteer(
          { ...params, cfg: ownerConfig },
          activeOperation,
          target,
          ownerInput,
          {
            text: buildInboundUserContext(
              ownerContext,
              resolveEnvelopeFormatOptions(ownerConfig),
              params.targetSessionEntry,
            ).text,
          },
          assertInputCurrent,
          collaborative,
        ));
      if (ownerSteer === "queue") {
        return {};
      }
      if (ownerInput && !ownerSteer) {
        if (
          otherPerson &&
          !collaborative &&
          queuePolicy?.collaborativeSteeringFallback === "reject"
        ) {
          throw new Error(
            "Collaborative steering is disabled. Wait for the other person's turn to finish.",
          );
        }
        return {};
      }
      const access =
        otherPerson && operatorAuthority
          ? createExecRequestOwner({
              agentId: params.sessionStoreTarget.agentId,
              sessionKey: params.sessionStoreTarget.canonicalKey,
              sessionId: activeRunSessionId,
              storePath: params.sessionStoreTarget.storePath,
              initiatingPersonalOperator: operatorAuthority,
            })
          : undefined;
      const releaseAccess = access && holdExecRequestOwners([access], async () => {});
      const recorder = createUserTurnTranscriptRecorder({
        assertOriginalInputCommit: assertInputCurrent,
        onMessagePersisted: () => {
          recorder.relinquishPendingInput?.();
        },
        input: {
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
        },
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
      const ordinarySource = captureOrdinaryOperatorRecoverySource(selection.operatorAuthority);
      const recoverySource = access
        ? undefined
        : params.workerMessageOwner && caller
          ? captureOwnerRelaySource(params.workerMessageAuthority, {
              ...caller,
              workerMessageOwner: params.workerMessageOwner,
              senderPermissionMode: params.senderPermissionMode,
            })
          : ordinarySource && params.senderPermissionMode
            ? { ...ordinarySource, permissionCeiling: params.senderPermissionMode }
            : ordinarySource;
      const stored = createDeferredCore<boolean>();
      if (!childReport) {
        recorder.prepareQueuedMessage = async (signal) => {
          await waitForAbortSignal(signal, stored.promise);
          return undefined;
        };
      }
      const steerTarget = () =>
        steerSessionControllerOperation({
          operation: activeOperation,
          text: messageText,
          abortOnUnconfirmedTranscript: false,
          options: {
            steeringMode: "all",
            debounceMs: 0,
            ...(childReport ? { childReport } : {}),
            ...ownerSteer?.options,
            // Another session waits for the step. A session's own child doesn't: it may need an answer.
            ...(childReport || params.mayCutStep ? {} : { steeringTiming: "after-step" as const }),
            withdrawalSignal: access?.signal,
            onInputSubmitted: () => params.onSteerPending?.(true),
            onQueueAccepted: (value) => {
              params.onSteerPending?.(false);
              if (value) {
                accepted = true;
                assertSenderWrite = undefined;
              }
            },
            onQueueSettled: (error, closeReason) => {
              releaseAccess?.();
              const restarted = readAgentRunAbortCause(closeReason) === "restart";
              const unconfirmed =
                restarted && error instanceof MessageInjectionAcceptedUnconfirmedError;
              if (
                !context ||
                childReport ||
                !accepted ||
                (!unconfirmed && !(error instanceof MessageInjectionWithdrawnError))
              ) {
                return;
              }
              const release = activeOperation.retainExecution();
              void import("../../gateway/queued-chat-inputs.js")
                .then(async ({ deliverUnreadSend, noticeUndeliveredSend }) => {
                  const { canonicalKey: sessionKey, ...store } = params.sessionStoreTarget;
                  const receiver = { ...store, sessionKey, sessionId: activeRunSessionId };
                  if (await stored.promise) {
                    if (!restarted) {
                      release();
                      await activeOperation.ownerSettlement;
                    }
                    recorder.relinquishPendingInput?.();
                    await recorder.waitForPendingInputSettlement?.();
                    if (restarted || (await deliverUnreadSend(context, receiver, params.runId))) {
                      return;
                    }
                  }
                  await noticeUndeliveredSend(context, receiver, {
                    provenance:
                      access || inputProvenance.kind === "external_user"
                        ? {
                            kind: "inter_session",
                            sourceSessionKey: caller?.sessionKey,
                            sourceTool: "sessions_send",
                          }
                        : inputProvenance,
                    ...(params.workerMessageOwner &&
                      caller && {
                        ownerRelay: { agentId: caller.agentId, sessionKey: caller.sessionKey },
                      }),
                    turnStopped: !restarted,
                    unconfirmed,
                    sourceAgentId: caller?.agentId,
                    inputId: buildRunUserTurnIdempotencyKey(params.runId),
                    runId: params.runId,
                    acceptedAt,
                  });
                })
                .catch((cause: unknown) =>
                  context.logGateway.warn(`Could not record a steering notice: ${String(cause)}`),
                )
                .finally(release);
            },
            ...(guarded ? { assertCurrent: assertInputCurrent } : {}),
            waitForTranscriptCommit: false,
            userTurnTranscriptRecorder: recorder,
          },
        });
      const queue = () =>
        assertSenderWrite ? runWithoutOwnedSessionTranscriptWrites(steerTarget) : steerTarget();
      let steer: Awaited<ReturnType<typeof steerTarget>> | undefined;
      try {
        steer = await (selection.operatorAuthority
          ? runWithInProcessGatewaySessionMutation(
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
          : queue());
      } finally {
        if (steer?.status !== "accepted") {
          stored.resolve(false);
        }
        ownerSteer?.release();
        if (!accepted) {
          releaseAccess?.();
        }
      }
      if (steer.status === "accepted") {
        const staged =
          !childReport &&
          (await recorder
            .stageApproved?.({ runId: params.runId, recoverySource, assertCurrent: () => {} })
            .catch((error: unknown) =>
              context?.logGateway.warn(`Could not store an unread message: ${String(error)}`),
            ));
        if (recorder.hasPersisted()) {
          recorder.relinquishPendingInput?.();
        }
        stored.resolve(staged === true);
        return {
          ok: true,
          runId: params.runId,
          targetDisposition: "steered",
          steeredRunId: steer.targetRunId,
        };
      }
      if (steer.status === "indeterminate") {
        if (await hasReceivedMessage(params)) {
          return { ok: true, runId: params.runId, targetDisposition: "steered" };
        }
        throw new Error(steer.errorMessage);
      }
      if (
        ownerInput ||
        (params.allowActiveRunQueueDelivery &&
          !isCronRunSessionKey(params.requestedSessionKey ?? params.sessionKey) &&
          FALLBACK_STEER_REJECTIONS.has(steer.reason))
      ) {
        return {};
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
    }
    return { fallbackSessionKey };
  } catch (error) {
    return deliveryFailure(params, error);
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

async function hasReceivedMessage(params: SessionsSendDeliveryParams, fallbackKey?: string) {
  const { agentId, canonicalKey, storePath } = params.sessionStoreTarget;
  const sessionKey = fallbackKey ?? canonicalKey;
  const sessionId = loadExactSessionEntry({ agentId, sessionKey, storePath })?.entry.sessionId;
  const received =
    sessionId &&
    (await readSessionSubmittedInput(
      { agentId, sessionKey, sessionId, storePath },
      buildRunUserTurnIdempotencyKey(params.runId),
      { includeSource: true },
    ));
  return Boolean(received && received.state !== "cancelled");
}

export async function startSessionsSendAgentRun(
  params: SessionsSendDeliveryParams & { fallbackSessionKey?: string },
): Promise<SessionsSendStart> {
  const { fallbackSessionKey } = params;
  const caller = getGatewayToolCallerIdentity();
  let unchecked = false;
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
          }
        : sendParams,
      timeoutMs: null,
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
    const send = async () => {
      const pending = (fallback?.callGateway ?? params.callGateway)<{
        runId: string;
        admissionPending?: boolean;
      }>(request);
      try {
        return await (accepted ? Promise.race([accepted.promise, pending]) : pending);
      } catch (error) {
        const received = await hasReceivedMessage(params, fallbackSessionKey).catch(
          () => undefined,
        );
        unchecked = received === undefined;
        if (received) {
          return { runId: params.runId, admissionPending: false };
        }
        throw error;
      }
    };
    let response = await send().catch((error: unknown) => {
      if (!isGatewayTransportError(error)) {
        throw error;
      }
      assertSendCurrent?.();
      return send();
    });
    while (response?.admissionPending === true) {
      await setTimeout(250);
      assertSendCurrent?.();
      response = await send();
    }
    const responseRunId =
      typeof response?.runId === "string" && response.runId ? response.runId : params.runId;
    return {
      ok: true,
      runId: responseRunId,
      targetDisposition: "queued",
      ...(fallbackSessionKey ? { a2aSessionKey: fallbackSessionKey } : {}),
    };
  } catch (err) {
    const failure = deliveryFailure(
      params,
      err,
      !fallbackSessionKey && !unchecked && !isGatewayTransportError(err),
    );
    return fallbackSessionKey ? { ok: false, result: failure.result } : failure;
  } finally {
    fallback?.close();
  }
}

function deliveryFailure(params: SessionsSendDeliveryParams, error: unknown, notSent = false) {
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
      ...(notSent ? { notSent } : {}),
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
      "Cannot notify or resume a missing session. Use mode=separate-turn to start a new turn.",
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
