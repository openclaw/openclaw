import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { sanitizePendingFinalDeliveryText } from "../../../auto-reply/reply/pending-final-delivery-state.js";
import { runOutsideAdmittedTurnScopes } from "../../../auto-reply/reply/queue/drain-admission-scope.js";
import { createReplyMediaPathNormalizer } from "../../../auto-reply/reply/reply-media-paths.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { runOutsideOperatorToolGatewayAuthority } from "../../../gateway/operator-tool-gateway-authority.js";
import { waitForGatewayDispatch } from "../../../gateway/server-in-process-dispatch.js";
import type { GatewayLifecycleTypingParams } from "../../../gateway/server-instance-runtime.types.js";
import { getGatewayLifecycleRuntime } from "../../../gateway/server-lifecycle-runtime-context.js";
import { materializeErrorStack } from "../../../infra/error-graph-internal.js";
import { sendMessage as sendSubagentAnnounceMessage } from "../../../infra/outbound/message.js";
import { normalizeOutboundReplyPayloadCore } from "../../../infra/outbound/reply-payload-normalize.js";
import { splitMediaFromOutput } from "../../../media/parse.js";
import {
  getCanonicalGatewayContextResolver,
  getGatewayContextLifetime,
} from "../../../plugins/runtime/gateway-request-scope.js";
import { shouldPreserveUserFacingSessionStateForInputProvenance } from "../../../sessions/input-provenance.js";
import type { SessionControllerInput } from "../../../sessions/session-controller.mailbox.js";
import { withChannelReadAuthority } from "../../../shared/channel-read-authority.js";
import type { SubagentCompletion } from "../../../shared/subagent-completion.js";
import { resolveAgentWorkspaceDir } from "../../agent-scope.js";
import { hasVisibleAgentPayload } from "../../embedded-agent-runner/message-visibility.js";
import { hasVisibleCompletionResult } from "../../internal-event-contract.js";
import { collectAgentInternalEventMedia, type AgentInternalEvent } from "../../internal-events.js";
import type { ReplyExpectation } from "../../reply-completion.js";
import { createAgentRunDirectAbortError } from "../../run-termination.js";
import { resolveSubagentChildAgentId } from "../registry/subagent-child-owner-match.js";
import {
  SourceOwnerChangedError,
  summarizeDeliveryError,
} from "./subagent-announce-delivery-retry.js";
import { tryResolveSubagentRequesterAgentId } from "./subagent-announce-delivery.runtime.js";
import type { SubagentAnnounceDeliveryResult } from "./subagent-announce-dispatch.js";
import type { SubagentCompletionToolHandoffRegistration } from "./subagent-announce-handoff.js";
import { isDirectMessageDeliveryTarget } from "./subagent-announce-obligation.js";
import { dispatchGatewayMethodInProcess } from "./subagent-announce.runtime.js";

export class SubagentAnnounceDeadlineError extends Error {
  constructor() {
    super("gateway request timeout for agent");
  }
}

export async function runAnnounceAgentCall(params: {
  agentParams: Record<string, unknown>;
  controllerInput?: SessionControllerInput;
  subagentCompletions?: readonly SubagentCompletion[];
  privateCompletion?: true;
  replyExpectation?: ReplyExpectation;
  agentToolCaller?: import("../../../gateway/server-methods/client-types.js").TrustedAgentToolCaller;
  typing?: Omit<GatewayLifecycleTypingParams, "isCurrent">;
  settleWakeSourceSessionKeys?: readonly string[];
  delegatedToolPolicyHandoff?: SubagentCompletionToolHandoffRegistration;
  expectFinal?: boolean;
  onAccepted?: (payload: unknown) => void;
  onExecutionStarted?: () => void;
  onBeforeDispatch?: () => void | Promise<void>;
  signal?: AbortSignal;
  timeoutMs?: number;
  isExecutionAllowed: () => boolean;
  isSourceSessionAdmissionAllowed?: () => boolean;
  resolveGatewayContext?: import("../../../gateway/server-methods/types.js").GatewayContextResolver;
}): Promise<unknown> {
  const typingRuntime = params.typing
    ? params.resolveGatewayContext
      ? params.resolveGatewayContext()?.lifecycleRuntime
      : getGatewayLifecycleRuntime()
    : undefined;
  let stopTyping: (() => void) | undefined;
  const deadline = new AbortController();
  const sourceLifecycle = new AbortController();
  const isSourceSessionAdmissionAllowed = params.isSourceSessionAdmissionAllowed;
  const gatewayOwner =
    params.resolveGatewayContext &&
    getCanonicalGatewayContextResolver(params.resolveGatewayContext);
  const lifecycleSignal = AbortSignal.any([
    sourceLifecycle.signal,
    ...(params.signal ? [params.signal] : []),
    ...(gatewayOwner ? [getGatewayContextLifetime(gatewayOwner).signal] : []),
  ]);
  const signal = AbortSignal.any([lifecycleSignal, deadline.signal]);
  // A private input stays owned by Gateway admission when an observer times out.
  // Caller or source lifecycle cancellation still stops that underlying turn.
  const executionSignal = params.privateCompletion ? lifecycleSignal : signal;
  const timer =
    params.timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
          const reason = new SubagentAnnounceDeadlineError();
          materializeErrorStack(reason);
          deadline.abort(reason);
        }, params.timeoutMs);
  timer?.unref();
  try {
    signal.throwIfAborted();
    const dispatch = () =>
      runOutsideAdmittedTurnScopes(async () => {
        if (params.onBeforeDispatch) {
          await params.onBeforeDispatch();
        }
        signal.throwIfAborted();
        if (!params.isExecutionAllowed() || params.isSourceSessionAdmissionAllowed?.() === false) {
          throw new SourceOwnerChangedError();
        }
        return dispatchGatewayMethodInProcess("agent", params.agentParams, {
          controllerInput: params.controllerInput,
          subagentCompletions: params.subagentCompletions,
          cancelOnDeadline: true,
          privateCompletion: params.privateCompletion,
          replyExpectation: params.replyExpectation,
          agentToolCaller: params.agentToolCaller,
          settleWakeReplay: params.settleWakeSourceSessionKeys
            ? {
                sourceSessionKeys: params.settleWakeSourceSessionKeys,
                assertCurrent: () => {
                  if (!params.isExecutionAllowed()) {
                    throw new SourceOwnerChangedError();
                  }
                },
              }
            : undefined,
          expectFinal: params.expectFinal,
          forceSyntheticClient: shouldPreserveUserFacingSessionStateForInputProvenance(
            params.agentParams.inputProvenance,
          ),
          operatorRoleActor: { kind: "system" },
          delegatedToolPolicyHandoff: params.delegatedToolPolicyHandoff,
          signal: executionSignal,
          ...(isSourceSessionAdmissionAllowed
            ? {
                sessionMutationCommitGuard: () => {
                  if (!isSourceSessionAdmissionAllowed()) {
                    const error = new SourceOwnerChangedError();
                    materializeErrorStack(error);
                    sourceLifecycle.abort(error);
                    throw error;
                  }
                },
              }
            : {}),
          // Accepted queue waits belong to session admission; execution belongs to
          // the requester runtime budget, not the announcement handoff deadline.
          onAccepted: (payload) => {
            clearTimeout(timer);
            params.onAccepted?.(payload);
          },
          onStartOwner: (owner) => {
            // Private callers still time out their observation while admission keeps custody.
            // Public handoffs transfer their cancelling deadline at source registration.
            if (!params.privateCompletion && owner.observe()) {
              clearTimeout(timer);
            }
          },
          onExecutionStarted: () => {
            executionSignal.throwIfAborted();
            if (!params.isExecutionAllowed()) {
              const reason = new SourceOwnerChangedError();
              materializeErrorStack(reason);
              sourceLifecycle.abort(reason);
              // Classify execution immediately, before Gateway observes cancellation.
              throw createAgentRunDirectAbortError("source-changed");
            }
            // Execution can be observed before acceptance on an already-running replay.
            clearTimeout(timer);
            params.onExecutionStarted?.();
            if (params.typing) {
              stopTyping ??= typingRuntime?.startTyping?.({
                ...params.typing,
                isCurrent: () =>
                  !executionSignal.aborted &&
                  params.isExecutionAllowed() &&
                  (params.resolveGatewayContext
                    ? params.resolveGatewayContext()?.lifecycleRuntime === typingRuntime
                    : getGatewayLifecycleRuntime() === typingRuntime),
              });
            }
          },
          resolveGatewayContext: params.resolveGatewayContext,
        });
      });
    const continuationCaller = params.controllerInput?.continuationCaller;
    const dispatched = runOutsideOperatorToolGatewayAuthority(() =>
      continuationCaller ? continuationCaller.run(dispatch) : dispatch(),
    );
    return params.privateCompletion
      ? await waitForGatewayDispatch("agent", dispatched, undefined, signal)
      : await dispatched;
  } catch (error) {
    sourceLifecycle.signal.throwIfAborted();
    throw error;
  } finally {
    clearTimeout(timer);
    stopTyping?.();
  }
}

export {
  isGatewayAgentRunPending,
  resolvePrivateCompletionDeliveryResult,
} from "./subagent-announce-obligation.js";

type DirectCompletionContent = {
  content: string;
  mediaUrls: string[];
  audioAsVoice?: boolean;
  sourceSessionKey?: string;
};

function collectDirectCompletionContent(params: {
  agentResult?: { payloads?: unknown };
  events: readonly AgentInternalEvent[] | undefined;
}): DirectCompletionContent | undefined {
  const collect = (payloads: readonly unknown[]): DirectCompletionContent | undefined => {
    const textParts: string[] = [];
    const mediaUrls = new Set<string>();
    let audioAsVoice = false;
    for (const record of payloads) {
      if (!isRecord(record)) {
        continue;
      }
      if (
        !hasVisibleAgentPayload(
          { payloads: [record] },
          {
            includeErrorPayloads: false,
            includeReasoningPayloads: false,
            requireTerminalContent: true,
          },
        )
      ) {
        continue;
      }
      const normalized = normalizeOutboundReplyPayloadCore(record);
      // Hidden runtime context must not contribute media directives: strip the
      // protected block before extraction so a MEDIA reference it carries can
      // never become an attachment; visible directives still deliver.
      const parsed = splitMediaFromOutput(sanitizePendingFinalDeliveryText(normalized.text ?? ""));
      if (parsed.audioAsVoice === true || record.audioAsVoice === true) {
        audioAsVoice = true;
      }
      const text = sanitizePendingFinalDeliveryText(parsed.text);
      // A result that only reads like the producer's placeholder is still a real
      // result: absence is recorded on the event fact, never matched here.
      if (text) {
        textParts.push(text);
      }
      for (const mediaUrl of [
        ...(normalized.mediaUrl ? [normalized.mediaUrl] : []),
        ...(normalized.mediaUrls ?? []),
        ...(parsed.mediaUrls ?? []),
      ]) {
        mediaUrls.add(mediaUrl);
      }
    }
    return textParts.length > 0 || mediaUrls.size > 0
      ? {
          content: textParts.join("\n\n"),
          mediaUrls: [...mediaUrls],
          ...(audioAsVoice ? { audioAsVoice: true as const } : {}),
        }
      : undefined;
  };

  const payloadContent = Array.isArray(params.agentResult?.payloads)
    ? collect(params.agentResult.payloads)
    : undefined;
  if (payloadContent && payloadContent.mediaUrls.length > 0) {
    return payloadContent;
  }
  for (let index = (params.events?.length ?? 0) - 1; index >= 0; index -= 1) {
    const event = params.events?.[index];
    if (event?.type !== "task_completion" || event.source !== "subagent" || event.status !== "ok") {
      continue;
    }
    // Placeholder copy for an absent child result is not deliverable content.
    if (!hasVisibleCompletionResult(event)) {
      continue;
    }
    const parsedEvent = collect([{ text: event.result }]);
    const eventMediaUrls = collectAgentInternalEventMedia([event]).mediaUrls;
    const mediaUrls = new Set([...(parsedEvent?.mediaUrls ?? []), ...eventMediaUrls]);
    if (parsedEvent || mediaUrls.size > 0) {
      return {
        content: parsedEvent?.content ?? "",
        mediaUrls: [...mediaUrls],
        sourceSessionKey: event.childSessionKey,
        ...(parsedEvent?.audioAsVoice ? { audioAsVoice: true as const } : {}),
      };
    }
  }
  return undefined;
}

export async function deliverCompletionDirect(params: {
  cfg: OpenClawConfig;
  requesterSessionKey: string;
  runtimePolicySessionKey?: string;
  sourceSessionKey?: string;
  sourceAgentId?: string;
  requesterSessionId?: string;
  requesterAgentId?: string;
  directIdempotencyKey: string;
  deliveryTarget: {
    deliver: boolean;
    channel?: string;
    to?: string;
    accountId?: string;
    threadId?: string;
  };
  internalEvents?: readonly AgentInternalEvent[];
  signal?: AbortSignal;
  agentResult?: { payloads?: unknown };
  onDeliveryResult?: (delivery: SubagentAnnounceDeliveryResult) => void | Promise<void>;
  onDeliveryError?: (error: unknown) => void;
  isSourceSessionEffectsAllowed?: () => boolean;
}): Promise<SubagentAnnounceDeliveryResult | undefined> {
  const completionContent = collectDirectCompletionContent({
    agentResult: params.agentResult,
    events: params.internalEvents,
  });
  let content = completionContent?.content;
  let mediaUrls = completionContent?.mediaUrls ?? [];
  const audioAsVoice = completionContent?.audioAsVoice === true;
  if (
    (!content && mediaUrls.length === 0) ||
    !params.deliveryTarget.deliver ||
    !params.deliveryTarget.channel ||
    !params.deliveryTarget.to ||
    !isDirectMessageDeliveryTarget(params.deliveryTarget, params.requesterSessionKey)
  ) {
    return undefined;
  }
  const agentId = tryResolveSubagentRequesterAgentId(
    params.cfg,
    params.requesterSessionKey,
    params.requesterAgentId,
  );
  if (!agentId) {
    return undefined;
  }
  const idempotencyKey = `${params.directIdempotencyKey}:text-direct`;
  let committedDelivery: SubagentAnnounceDeliveryResult | undefined;
  let deliveryResultReported: Promise<void> | undefined;
  const assertDeliveryCurrent = () => {
    params.signal?.throwIfAborted();
    if (params.isSourceSessionEffectsAllowed?.() === false) {
      throw new SourceOwnerChangedError();
    }
  };
  try {
    if (params.isSourceSessionEffectsAllowed?.() === false) {
      return { delivered: false, path: "none", reason: "source_owner_changed" };
    }
    if (params.signal?.aborted) {
      return { delivered: false, path: "none" };
    }
    if (mediaUrls.length > 0) {
      const sourceSessionKey = completionContent?.sourceSessionKey;
      const sourceAgentId = sourceSessionKey
        ? resolveSubagentChildAgentId({
            childSessionKey: sourceSessionKey,
            childAgentId:
              sourceSessionKey === params.sourceSessionKey ? params.sourceAgentId : undefined,
          })
        : agentId;
      // Historical unqualified child keys need their recorded owner; never borrow the requester.
      if (!sourceAgentId) {
        return undefined;
      }
      const normalized = await withChannelReadAuthority(
        assertDeliveryCurrent,
        () =>
          createReplyMediaPathNormalizer({
            cfg: params.cfg,
            agentId: sourceAgentId,
            sessionKey:
              sourceSessionKey ?? params.runtimePolicySessionKey ?? params.requesterSessionKey,
            workspaceDir: resolveAgentWorkspaceDir(params.cfg, sourceAgentId),
            messageProvider: params.deliveryTarget.channel,
            accountId: params.deliveryTarget.accountId,
          })({ text: content, mediaUrls, audioAsVoice }),
        params.signal,
      );
      content = normalized.text;
      mediaUrls = normalized.mediaUrls ?? [];
    }
    const sendResult = await sendSubagentAnnounceMessage({
      cfg: params.cfg,
      channel: params.deliveryTarget.channel,
      to: params.deliveryTarget.to,
      accountId: params.deliveryTarget.accountId,
      threadId: params.deliveryTarget.threadId,
      requesterSessionKey: params.requesterSessionKey,
      // Source media is prepared above; the requester scopes destination policy only.
      session: { agentId, policyKey: params.runtimePolicySessionKey ?? params.requesterSessionKey },
      agentId,
      conversationType: "direct",
      content: content ?? "",
      ...(mediaUrls.length > 0 ? { mediaUrls } : {}),
      ...(audioAsVoice ? { asVoice: true } : {}),
      idempotencyKey,
      skipQueue: true,
      abortSignal: params.signal,
      onPlatformSendDispatch: async () => assertDeliveryCurrent(),
      assertDirectAdapterHandoff: assertDeliveryCurrent,
      onDeliveredPayload: () => {
        if (committedDelivery) {
          return;
        }
        // This single payload must finish every chunk and attachment before settling,
        // still ahead of potentially blocked conversation history.
        committedDelivery = { delivered: true, path: "direct", deliveredAt: Date.now() };
        deliveryResultReported = Promise.resolve(
          params.onDeliveryResult?.(committedDelivery),
        ).catch(() => {
          // Bookkeeping failure cannot make a fully sent result retryable.
        });
      },
      // Pin history to the requester generation that spawned the child.
      ...(params.requesterSessionId
        ? {
            transcriptExpectedGeneration: {
              sessionKey: params.requesterSessionKey,
            },
          }
        : {}),
      transcriptProvenance: { kind: "subagent-completion" },
    });
    if (committedDelivery) {
      return committedDelivery;
    }
    if (sendResult.deliveryStatus === "suppressed") {
      return {
        delivered: false,
        path: "direct",
        reason: "delivery_suppressed",
        error: `text completion direct delivery was suppressed: ${sendResult.suppressionReason ?? "unknown reason"}`,
      };
    }
    return { delivered: true, path: "direct" };
  } catch (err) {
    if (committedDelivery) {
      // Post-send bookkeeping must never turn an identified delivery into a
      // failure and send the same completion twice.
      return committedDelivery;
    }
    if (err instanceof SourceOwnerChangedError) {
      return { delivered: false, path: "none", reason: "source_owner_changed" };
    }
    if (params.signal?.aborted) {
      return { delivered: false, path: "none" };
    }
    params.onDeliveryError?.(err);
    return {
      delivered: false,
      path: "direct",
      error: `text completion direct delivery failed: ${summarizeDeliveryError(err)}`,
    };
  } finally {
    await deliveryResultReported;
  }
}
