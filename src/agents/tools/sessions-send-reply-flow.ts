import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { isGatewayProtocolResponseError } from "../../../packages/gateway-client/src/protocol-request.js";
import { getRuntimeConfig } from "../../config/config.js";
import { runWithoutOwnedSessionTranscriptWrites } from "../../config/sessions/transcript-write-context-store.js";
import type { SessionAcpMeta, SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveGatewaySessionStoreTargetInWorker } from "../../gateway/session-utils-store-worker.js";
import type { GatewaySessionStoreTargetWithStore } from "../../gateway/session-utils-store.types.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { stringifyRouteThreadId } from "../../plugin-sdk/channel-route.js";
import { runWithGatewayDetachedWorkContinuation } from "../../process/gateway-work-admission.js";
import { chatRef } from "../../sessions/chat-ref.js";
import { annotateInterSessionPromptText } from "../../sessions/input-provenance.js";
import { getRpcSourceForGateway } from "../../sessions/session-controller.rpc-sources.js";
import { captureSessionTarget } from "../../sessions/session-controller.target.js";
import { recordSessionParticipantBestEffort } from "../../sessions/session-participant-recording.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../../utils/message-channel.js";
import { runOutsidePreparedModelRuntimePluginGenerationScope } from "../prepared-model-runtime-generation-scope.js";
import { isTerminalAgentWaitTimeout, waitForAgentRunReply } from "../run-wait.js";
import { wrapPromptDataBlock } from "../sanitize-for-prompt.js";
import { resolveSubagentAnnounceTimeoutMs } from "../subagents/announce/subagent-announce-delivery-retry.js";
import type { FollowupRequest } from "../subagents/completion/session-followup-completion.types.js";
import { watchSubagentTaskMailbox } from "../subagents/registry/subagent-task-capacity.js";
import {
  getGatewayToolCallerIdentity,
  readRetainedRequesterToolCaller,
  resolveGatewayToolOperatorSelection,
} from "./gateway-caller-context.js";
import {
  callAgentToolGatewayRequest,
  runWithGatewayToolContinuationContext,
} from "./in-process-gateway.js";
import { recordSessionToolActionFact } from "./sessions-access.js";
import { resolveSessionsSendReply, sendReplyResult } from "./sessions-send-helpers.js";
import { runSessionsSendA2AFlow } from "./sessions-send-tool.a2a.js";
import type { SessionsSendStart } from "./sessions-send-tool.delivery.js";
import { jsonResult } from "./tool-results.js";
const log = createSubsystemLogger("agents/sessions-send");

export function startSessionsSendReplyFlow(
  params: Parameters<typeof runSessionsSendA2AFlow>[0] & {
    skip: boolean;
    completion?: FollowupRequest["completion"];
  },
) {
  if (params.skip) {
    return Promise.resolve();
  }
  const { completion } = params;
  const continueOwned = async <T>(run: () => Promise<T>) =>
    params.replyMode === "self"
      ? runWithGatewayToolContinuationContext(run, {
          retainRequester: true,
          agentId: params.requesterAgentId,
        })
      : completion
        ? completion.request.custody.runWithRequester(run)
        : runWithGatewayToolContinuationContext(run, { agentId: params.requesterAgentId });
  const run = async () => {
    const settledReply = params.reply ?? (await completion?.take());
    const requesterCompletion = params.replyMode === "self" ? undefined : completion;
    const deliverRequesterReply: Parameters<
      typeof runSessionsSendA2AFlow
    >[0]["deliverRequesterReply"] = requesterCompletion
      ? async ({ message, extraSystemPrompt }) => {
          const {
            runAnnounceAgentCall,
            isGatewayAgentRunPending,
            resolvePrivateCompletionDeliveryResult,
          } = await import("../subagents/announce/subagent-announce-completion-delivery.js");
          requesterCompletion.assertCurrent();
          const request = requesterCompletion.request;
          const idempotencyKey = `announce:sessions-send:${request.runId}:completion`;
          const timeoutMs = resolveSubagentAnnounceTimeoutMs(getRuntimeConfig());
          let accepted = false;
          const inputProvenance = {
            kind: "inter_session" as const,
            sourceSessionKey: request.targetSessionKey,
            sourceTool: "subagent_announce",
            sourceRole: "subagent" as const,
          };
          const isCurrent = () => {
            try {
              request.custody.assertCurrent();
              return true;
            } catch {
              return false;
            }
          };
          const dispatch = () =>
            runAnnounceAgentCall({
              agentParams: {
                message: annotateInterSessionPromptText(message, inputProvenance),
                ...(extraSystemPrompt !== undefined && { extraSystemPrompt }),
                agentId: request.requesterAgentId,
                sessionKey: request.requesterSessionKey,
                expectedExistingSessionId: request.requesterSessionId,
                expectedExistingSessionLifecycleRevision:
                  params.requesterSession?.lifecycleRevision ?? null,
                idempotencyKey,
                inputProvenance,
                deliver: false,
                sourceReplyDeliveryMode: "message_tool_only",
                channel: params.requesterOrigin?.channel ?? INTERNAL_MESSAGE_CHANNEL,
                accountId: params.requesterOrigin?.accountId,
                to: params.requesterOrigin?.to,
                threadId: stringifyRouteThreadId(params.requesterOrigin?.threadId),
              },
              privateCompletion: true,
              agentToolCaller: params.requester ?? readRetainedRequesterToolCaller(),
              expectFinal: true,
              onAccepted: (payload) => {
                const receipt = asOptionalRecord(payload);
                if (receipt?.runId !== idempotencyKey) {
                  throw new Error("Private completion acceptance does not identify its input.");
                }
                accepted ||= receipt.admissionPending !== true;
              },
              signal: request.custody.signal,
              isExecutionAllowed: isCurrent,
              isSourceSessionAdmissionAllowed: isCurrent,
            });
          const deliver = async () => {
            let response: unknown;
            let responseLost = false;
            try {
              response = await dispatch();
            } catch (error) {
              if (!accepted || isGatewayProtocolResponseError(error)) {
                throw error;
              }
              request.custody.assertCurrent();
              responseLost = true;
            }
            const readReceipt = () => {
              const receipt = asOptionalRecord(response);
              if (receipt?.runId !== idempotencyKey) {
                throw new Error("Private completion response belongs to another input.");
              }
              return receipt;
            };
            let receipt = responseLost ? undefined : readReceipt();
            if (responseLost || isGatewayAgentRunPending(receipt)) {
              const result = await waitForAgentRunReply({
                runId: idempotencyKey,
                timeoutMs,
                untilTerminal: true,
                callGateway: <T>(options: Parameters<typeof callAgentToolGatewayRequest>[0]) =>
                  callAgentToolGatewayRequest<T>({
                    ...options,
                    signal: options.signal
                      ? AbortSignal.any([request.custody.signal, options.signal])
                      : request.custody.signal,
                    assertDispatchCurrent: () => {
                      request.custody.assertCurrent();
                      options.assertDispatchCurrent?.();
                    },
                  }),
              });
              request.custody.assertCurrent();
              if (result.status !== "ok") {
                throw new Error(
                  result.error ?? `Private requester turn ended with ${result.status}.`,
                );
              }
              response = await dispatch();
              receipt = readReceipt();
            }
            const delivery = resolvePrivateCompletionDeliveryResult(receipt);
            if (!delivery.delivered) {
              throw new Error(delivery.error ?? "Private requester input was not processed.");
            }
          };
          const promptedAt = Date.now();
          await (request.requesterAuthority
            ? request.requesterAuthority.run(idempotencyKey, deliver)
            : deliver());
          const requester = params.requesterDeliveryGeneration;
          if (requester) {
            recordSessionParticipantBestEffort({
              agentId: requester.agentId,
              sessionKey: requester.sessionKey,
              storePath: requester.storePath,
              identity: { type: "agent", id: request.targetAgentId },
              promptedAt,
            });
          }
        }
      : undefined;
    return runSessionsSendA2AFlow({
      ...params,
      deliverRequesterReply,
      reply: settledReply,
    });
  };
  const admitted = createDeferredCore();
  void continueOwned(() => {
    admitted.resolve();
    return runWithGatewayDetachedWorkContinuation(
      () =>
        runOutsidePreparedModelRuntimePluginGenerationScope(() =>
          runWithoutOwnedSessionTranscriptWrites(run),
        ),
      "session:a2a-send",
    );
  })
    .then(() => completion?.close())
    .catch((error: unknown) => {
      completion?.close(error);
      admitted.resolve();
      log.warn("sessions_send reply flow admission failed", {
        runId: params.runId,
        error: formatErrorMessage(error),
      });
    });
  return admitted.promise;
}

type SessionsSendReplyContext = Omit<
  Parameters<typeof startSessionsSendReplyFlow>[0],
  "runId" | "skip" | "completion" | "reply"
>;

export function prepareSessionsSendReplyContext(params: {
  callerOwnsCompletion: boolean;
  requesterIsSubagent: boolean;
  ownedTask: boolean;
  isIsolatedCronRequester: boolean;
  targetIsSubagent: boolean;
  targetAcpMode?: SessionAcpMeta["mode"];
  requesterSessionKey: string;
  sameSession: boolean;
  targetSession: Pick<SessionEntry, "spawnedBy" | "parentSessionKey"> | undefined;
  requesterTarget: GatewaySessionStoreTargetWithStore;
  requesterSessionId?: string;
  context: Omit<
    SessionsSendReplyContext,
    "replyMode" | "requesterSession" | "requesterDeliveryGeneration"
  >;
}): SessionsSendReplyContext {
  const caller = getGatewayToolCallerIdentity();
  const { requesterOrigin } = resolveGatewayToolOperatorSelection({ requireRequesterOrigin: true });
  const requester =
    caller && requesterOrigin
      ? {
          agentId: caller.agentId,
          sessionKey: caller.sessionKey,
          runtimePolicySessionKey: caller.runtimePolicySessionKey,
          requesterOrigin,
        }
      : undefined;
  const requesterSessionEntry = params.requesterTarget.store[params.requesterTarget.canonicalKey];
  const requesterSessionId = params.requesterSessionId ?? requesterSessionEntry?.sessionId;
  const requesterSession = requesterSessionId
    ? {
        sessionId: requesterSessionId,
        lifecycleRevision: requesterSessionEntry?.lifecycleRevision,
      }
    : undefined;
  const requesterDeliveryGeneration =
    requesterSessionEntry && requesterSession
      ? chatRef({
          agentId: params.requesterTarget.agentId,
          storePath: params.requesterTarget.storePath,
          sessionKey: params.requesterTarget.canonicalKey,
        })
      : undefined;
  const persistentParent =
    params.targetAcpMode === "persistent" &&
    (params.targetSession?.spawnedBy === params.requesterSessionKey ||
      params.targetSession?.parentSessionKey === params.requesterSessionKey);
  const taskOwned =
    params.callerOwnsCompletion ||
    params.requesterIsSubagent ||
    params.ownedTask ||
    params.isIsolatedCronRequester ||
    persistentParent;
  return {
    ...params.context,
    requester,
    requesterSession,
    requesterDeliveryGeneration,
    replyMode: taskOwned
      ? undefined
      : params.targetIsSubagent
        ? "one-way"
        : params.sameSession
          ? "self"
          : undefined,
  };
}

export async function finishSessionsSendReply(params: {
  start: SessionsSendStart;
  completion?: FollowupRequest["completion"];
  registryCompletion: boolean;
  requesterTurnRunId?: string;
  replyContext: SessionsSendReplyContext;
  targetSession: GatewaySessionStoreTargetWithStore;
  cfg: OpenClawConfig;
  requesterAgentId: string;
  workerMessageOwner?: string;
  promptedAt: number;
  timeoutSeconds: number;
  deadlineAtMs: number;
  signal?: AbortSignal;
  targetIsSubagent: boolean;
  isIsolatedCronRequester: boolean;
}) {
  const {
    start,
    completion,
    registryCompletion,
    replyContext,
    targetSession,
    cfg,
    requesterAgentId,
    promptedAt,
    timeoutSeconds,
    targetIsSubagent,
    isIsolatedCronRequester,
  } = params;
  if (!start.ok) {
    return start.result;
  }
  const acceptedTargetSessionKey = start.a2aSessionKey ?? replyContext.targetSessionKey;
  const delayedDelivery = {
    status:
      registryCompletion ||
      (start.targetDisposition === "queued" &&
        (replyContext.replyMode === "self" || (replyContext.replyMode && completion)))
        ? "pending"
        : "skipped",
  } as const;
  recordSessionToolActionFact({
    operation: "send",
    fact: "committed",
    targetAgentId: replyContext.targetAgentId,
    targetSessionKey: acceptedTargetSessionKey,
  });
  try {
    const acceptedTarget = start.a2aSessionKey
      ? await resolveGatewaySessionStoreTargetInWorker({
          cfg,
          key: acceptedTargetSessionKey,
          agentId: replyContext.targetAgentId,
          projection: "full",
        })
      : targetSession;
    if (start.a2aSessionKey && !acceptedTarget.store[acceptedTarget.canonicalKey]) {
      throw new Error("Accepted Cron parent has no stored session entry.");
    }
    recordSessionParticipantBestEffort({
      identity: params.workerMessageOwner
        ? { type: "profile", id: params.workerMessageOwner }
        : { type: "agent", id: requesterAgentId },
      promptedAt,
      agentId: acceptedTarget.agentId,
      sessionKey: acceptedTarget.canonicalKey,
      storePath: acceptedTarget.storePath,
      onError: (error) => log.warn("failed to record session participant", { error }),
    });
  } catch (error) {
    log.warn("failed to record session participant", { error });
  }
  const runId = start.runId;
  const caller =
    timeoutSeconds > 0 &&
    start.targetDisposition === "queued" &&
    cfg.agents?.defaults?.subagents?.maxConcurrentPerTask
      ? getGatewayToolCallerIdentity()
      : undefined;
  const sessionId = caller && targetSession.store[acceptedTargetSessionKey]?.sessionId;
  using wait =
    caller?.operationalRunInstance && sessionId
      ? watchSubagentTaskMailbox(
          caller.operationalRunInstance,
          getRpcSourceForGateway(
            runId,
            caller.gatewayContextResolver,
            captureSessionTarget({
              storeScope: targetSession.storePath,
              agentId: replyContext.targetAgentId,
              sessionKey: acceptedTargetSessionKey,
            }),
          ),
          sessionId,
        )
      : undefined;
  const accepted = () =>
    jsonResult({
      runId,
      status: "accepted",
      sessionKey: replyContext.displayKey,
      targetDisposition: start.targetDisposition,
      delivery: delayedDelivery,
      ...(wait?.signal.aborted
        ? {
            note: "The message is queued behind work waiting for an execution slot this turn holds. End this turn to free the slot. Do not resend.",
          }
        : {}),
    });
  const startReplyFlow = (
    notifyRequesterOnWaitFailure: boolean,
    reply?: Parameters<typeof startSessionsSendReplyFlow>[0]["reply"],
  ) =>
    startSessionsSendReplyFlow({
      ...replyContext,
      runId,
      completion,
      reply,
      skip: registryCompletion || delayedDelivery.status === "skipped",
      targetSessionKey: acceptedTargetSessionKey,
      displayKey: start.a2aSessionKey ?? replyContext.displayKey,
      notifyRequesterOnWaitFailure: notifyRequesterOnWaitFailure && !isIsolatedCronRequester,
    });
  const remainingMs = Math.max(0, params.deadlineAtMs - Date.now());
  const gateway = replyContext.callGateway;
  const result =
    timeoutSeconds === 0 ||
    start.targetDisposition === "steered" ||
    remainingMs === 0 ||
    wait?.signal.aborted
      ? undefined
      : completion
        ? await completion.take(remainingMs)
        : await waitForAgentRunReply({
            runId,
            timeoutMs: remainingMs,
            callGateway:
              wait && gateway ? (request) => gateway({ ...request, signal: wait.signal }) : gateway,
          });
  if (wait?.signal.aborted || !result || result.yielded === true || result.status === "pending") {
    await startReplyFlow(true);
    return accepted();
  }
  let acknowledgeInline: (() => Promise<void>) | undefined;
  const finishInline = async (
    response: ReturnType<typeof jsonResult>,
    reply: NonNullable<typeof result> = result,
  ) => {
    if (acknowledgeInline) {
      if (params.signal?.aborted) {
        return accepted();
      }
      await acknowledgeInline();
    }
    if (params.signal?.aborted && delayedDelivery.status === "pending" && !registryCompletion) {
      await startReplyFlow(true, reply);
    } else {
      completion?.close();
    }
    return response;
  };

  if (result.status === "timeout") {
    if (result.pendingError === true && result.error?.trim()) {
      completion?.close();
      await startReplyFlow(targetIsSubagent);
      return jsonResult({
        runId,
        status: "timeout",
        error: result.error,
        sentBeforeError: true,
        sessionKey: replyContext.displayKey,
        delivery: delayedDelivery,
      });
    }
    if (!isTerminalAgentWaitTimeout(result)) {
      completion?.close();
      await startReplyFlow(true);
      return accepted();
    }
  }
  let readCommandNotice: (() => string | undefined) | undefined;
  if (
    registryCompletion &&
    params.requesterTurnRunId &&
    (result.status === "ok" ||
      isTerminalAgentWaitTimeout(result) ||
      (result.status === "error" && result.endedAt !== undefined))
  ) {
    const requesterSessionKey = replyContext.requesterSessionKey;
    const requesterTurnRunId = params.requesterTurnRunId;
    if (!requesterSessionKey) {
      throw new Error("Inline child result is missing its requester session.");
    }
    const { acknowledgeSubagentResultForRequesterTurn } =
      await import("../subagents/registry/subagent-registry-requester-claim.js");
    const { describeReadyEndedSubagentCommands, pendingDescendantReview } =
      await import("../subagents/registry/subagent-registry-execution-cleanup.js");
    const { subagentRuns } = await import("../subagents/registry/subagent-registry-memory.js");
    const entry = subagentRuns.get(runId);
    if (
      !entry ||
      pendingDescendantReview(entry, result.status === "ok") ||
      params.signal?.aborted
    ) {
      return accepted();
    }
    acknowledgeInline = () =>
      acknowledgeSubagentResultForRequesterTurn({
        runId,
        requesterSessionKey,
        requesterAgentId,
        requesterTurnRunId,
        assertCurrent: () => params.signal?.throwIfAborted(),
      });
    const endedAt = result.endedAt ?? Date.now();
    readCommandNotice = () => {
      const commands = describeReadyEndedSubagentCommands(entry, endedAt);
      return commands
        ? wrapPromptDataBlock({ label: "Commands left behind", text: commands })
        : undefined;
    };
  }
  if (result.missingScope) {
    return finishInline(
      jsonResult({
        runId,
        status: "accepted",
        sessionKey: replyContext.displayKey,
        targetDisposition: start.targetDisposition,
        delivery: { status: "skipped" },
        replyWait: {
          status: "unavailable",
          reason:
            "The message was delivered, but this session cannot wait for the target's reply. Do not send it again; read the reply later with sessions_history for this sessionKey.",
        },
      }),
    );
  }
  if (result.status === "timeout" || result.status === "error") {
    return finishInline(
      jsonResult({
        runId,
        status: result.status,
        error: [
          result.error ?? (result.status === "timeout" ? "agent run timed out" : "agent error"),
          readCommandNotice?.(),
        ]
          .filter(Boolean)
          .join("\n\n"),
        sentBeforeError: true,
        sessionKey: replyContext.displayKey,
      }),
    );
  }
  const reply = await resolveSessionsSendReply(result, {
    runId,
    sessionKey: acceptedTargetSessionKey,
    agentId: replyContext.targetAgentId,
    callGateway: replyContext.callGateway,
  });
  const response = sendReplyResult(
    { runId, sessionKey: replyContext.displayKey },
    { ...result, ...reply },
  );
  const commandNotice = readCommandNotice?.();
  if (!commandNotice) {
    return finishInline(response, { ...result, ...reply });
  }
  const details = response.details;
  return finishInline(
    jsonResult(
      details.status === "no_reply"
        ? { ...details, message: [details.message, commandNotice].join("\n\n") }
        : { ...details, note: [details.note, commandNotice].filter(Boolean).join("\n\n") },
    ),
    { ...result, ...reply },
  );
}
