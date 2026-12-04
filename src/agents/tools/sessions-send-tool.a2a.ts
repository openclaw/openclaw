import { HEARTBEAT_TOKEN } from "../../auto-reply/tokens.js";
import { bindInProcessSessionDeliveryGeneration } from "../../gateway/in-process-session-delivery.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { splitMediaFromOutput } from "../../media/parse.js";
import { stringifyRouteThreadId } from "../../plugin-sdk/channel-route.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import type { ChatRef } from "../../sessions/chat-ref.js";
import { parseAgentSessionKey } from "../../sessions/session-key-utils.js";
import type { SessionSendExecReply } from "../../sessions/session-send-exec-reply.js";
import { formatSessionsSendDeliveryFailureNotice } from "../../sessions/sessions-send-failure-notice.js";
import type { DeliveryContext } from "../../utils/delivery-context.types.js";
import { isInternalMessageChannel } from "../../utils/message-channel.js";
import {
  type AgentWaitResult,
  isTerminalAgentWaitTimeout,
  waitForAgentRunReply,
} from "../run-wait.js";
import { SUBAGENT_COMPLETION_OUTCOME_INSTRUCTION } from "../subagents/completion/subagent-completion-instructions.js";
import { runAgentStep } from "./agent-step.js";
import {
  callAgentToolGatewayRequest,
  type AgentToolGatewayRequestCaller,
} from "./in-process-gateway.js";
import { resolveSessionsSendReplyTarget } from "./sessions-delivery-target.js";
import {
  resolveSessionsSendReply,
  SESSIONS_SEND_TRUNCATION_NOTE,
} from "./sessions-send-helpers.js";
import type { AgentStepSession } from "./sessions-send-tool.types.js";

const log = createSubsystemLogger("agents/sessions-send");

export async function runSessionsSendA2AFlow(params: {
  callGateway?: AgentToolGatewayRequestCaller;
  targetSessionKey: string;
  targetAgentId: string;
  targetSession?: AgentStepSession;
  replyAdmission?: Parameters<typeof runAgentStep>[0]["replyAdmission"];
  displayKey: string;
  runId: string;
  replyTimeoutMs: number;
  replyMode?: "peer" | "one-way";
  execReply?: SessionSendExecReply;
  initialReplyConsumed?: boolean;
  requesterSessionKey?: string;
  requesterAgentId?: string;
  requesterSession?: AgentStepSession;
  requesterDeliveryGeneration?: ChatRef;
  requesterOrigin?: DeliveryContext;
  requester?: Parameters<typeof runAgentStep>[0]["requester"];
  requesterChannel?: string;
  reply?: AgentWaitResult & { replyText?: string };
  notifyRequesterOnWaitFailure?: boolean;
  deliverRequesterReply?: (
    reply: Pick<Parameters<typeof runAgentStep>[0], "message" | "extraSystemPrompt" | "hideInput">,
  ) => Promise<void>;
}) {
  const gatewayCall = params.callGateway ?? callAgentToolGatewayRequest;
  const child = params.replyMode === "one-way";
  const requesterStepContext = {
    agentId: params.requesterAgentId,
    deliveryContext: params.requesterOrigin,
    requester: params.requester,
    expectedSession: params.requesterSession,
    expectedSourceSession: params.targetSession,
    replyAdmission: params.replyAdmission,
    timeoutMs: params.replyTimeoutMs,
    sourceSessionKey: params.targetSessionKey,
    ...(child ? {} : { sourceAgentId: params.targetAgentId }),
    callGateway: gatewayCall,
    sourceTool: child ? "subagent_announce" : "sessions_send",
    ...(child ? { sourceRole: "subagent" as const } : {}),
  };
  const deliverRequesterReply = params.deliverRequesterReply ?? runAgentStep;
  try {
    const wait =
      params.reply ??
      (await waitForAgentRunReply({
        runId: params.runId,
        timeoutMs: Math.min(params.replyTimeoutMs, 60_000),
        callGateway: gatewayCall,
        untilTerminal: true,
      }));
    if (wait.status !== "ok") {
      if (
        params.notifyRequesterOnWaitFailure === true &&
        params.requesterSessionKey &&
        ((wait.status === "error" && !wait.retryableTransportError) ||
          isTerminalAgentWaitTimeout(wait))
      ) {
        await deliverRequesterReply({
          ...requesterStepContext,
          sessionKey: params.requesterSessionKey,
          hideInput: true,
          message: formatSessionsSendDeliveryFailureNotice({
            displayKey: params.displayKey,
            error: wait.error,
            sourceReplyDelivered: wait.sourceReplyDelivered,
          }),
          extraSystemPrompt: wait.sourceReplyDelivered
            ? "The target run failed after its final source reply was delivered. Preserve the run error diagnosis. Do not resend the message or the reply."
            : "A previous sessions_send delivery failed after it was accepted. Inspect the accepted operation before retrying, or report the failure. Preserve attributed session-tool delivery; do not replace it with an operator CLI request. Do not assume the target received the message.",
        });
      }
      return;
    }
    const { replyText: initial, replyTruncated } =
      wait.terminalReply?.disposition === "visible" && !params.initialReplyConsumed
        ? await resolveSessionsSendReply(wait, {
            runId: params.runId,
            sessionKey: params.targetSessionKey,
            agentId: params.targetAgentId,
            callGateway: gatewayCall,
          })
        : {};
    const reply = initial?.trim() && initial.trim() !== HEARTBEAT_TOKEN ? initial : undefined;
    if (!reply && !params.execReply?.take()) {
      return;
    }

    // Self-sends deliver the original output under its captured session generation.
    const requesterAgentId =
      params.requesterAgentId ?? parseAgentSessionKey(params.requesterSessionKey)?.agentId;
    const sameSessionSourceReply = Boolean(
      params.requesterSessionKey &&
      params.requesterSessionKey === params.targetSessionKey &&
      requesterAgentId &&
      params.targetAgentId &&
      normalizeAgentId(requesterAgentId) === normalizeAgentId(params.targetAgentId),
    );
    if (sameSessionSourceReply) {
      if (!reply) return;
      if (wait.sourceReplyDelivered) {
        return;
      }
      const sourceOrigin = params.requesterOrigin;
      const sourceTarget =
        sourceOrigin?.channel && sourceOrigin.to && !isInternalMessageChannel(sourceOrigin.channel)
          ? {
              channel: sourceOrigin.channel,
              to: sourceOrigin.to,
              accountId: sourceOrigin.accountId,
              threadId: stringifyRouteThreadId(sourceOrigin.threadId),
            }
          : undefined;
      const resolvedTarget = sourceTarget
        ? undefined
        : await resolveSessionsSendReplyTarget({
            sessionKey: params.targetSessionKey,
            displayKey: params.displayKey,
            callGateway: gatewayCall,
            agentId: params.targetAgentId,
          });
      // Captured routes survive metadata changes; the delivery owner checks the
      // original session generation immediately before dispatch.
      const deliveryTarget = sourceTarget ?? resolvedTarget;
      const canDeliverSourceReply =
        deliveryTarget &&
        (sourceTarget ||
          !params.requesterChannel ||
          params.requesterChannel === deliveryTarget.channel);
      if (canDeliverSourceReply) {
        if (!params.requesterDeliveryGeneration) {
          log.warn(
            "sessions_send reply skipped because its original session generation is unavailable",
            {
              runId: params.runId,
            },
          );
          return;
        }
        // Gateway sends need the selected owner for text routing and media roots;
        // carry the admitted target instead of relying on an implicit default.
        const { text: message, mediaUrls, audioAsVoice } = splitMediaFromOutput(reply.trim());
        if (!message && !mediaUrls?.length) {
          return;
        }
        try {
          await gatewayCall({
            method: "send",
            params: bindInProcessSessionDeliveryGeneration(
              {
                to: deliveryTarget.to,
                message,
                ...(mediaUrls?.length ? { mediaUrls } : {}),
                agentId: params.targetAgentId,
                ...(audioAsVoice ? { asVoice: true } : {}),
                channel: deliveryTarget.channel,
                accountId: deliveryTarget.accountId,
                threadId: deliveryTarget.threadId,
                idempotencyKey: `sessions-send:${params.runId}`,
              },
              params.requesterDeliveryGeneration,
            ),
            timeoutMs: 10_000,
          });
        } catch (err) {
          log.warn("sessions_send source reply delivery failed", {
            runId: params.runId,
            channel: deliveryTarget.channel,
            to: deliveryTarget.to,
            error: formatErrorMessage(err),
          });
        }
      }
      return;
    }

    const requesterKey = params.requesterSessionKey;
    if (requesterKey) {
      const returnResult = (text: string, truncated?: true, admission = params.replyAdmission) =>
        deliverRequesterReply({
          ...requesterStepContext,
          sessionKey: requesterKey,
          message: text,
          replyAdmission: admission,
          extraSystemPrompt: `${child ? "A child session" : "Another session"} returned the result of your earlier sessions_send request. ${SUBAGENT_COMPLETION_OUTCOME_INSTRUCTION} This result is delivered once; your response will not be sent back to the ${child ? "child" : "target session"}.${truncated ? ` ${SESSIONS_SEND_TRUNCATION_NOTE}` : ""}`,
          sourceAgentId: params.targetAgentId,
        });
      if (reply) await returnResult(reply, replyTruncated);
      const exec = params.execReply;
      const admission = params.replyAdmission;
      const pending = exec?.take();
      if (pending && exec && admission) {
        return {
          pending,
          deliver: (text: string) =>
            returnResult(text, undefined, (source, target) => {
              exec.assertCurrent();
              admission(source, target);
            }),
        };
      }
    }
  } catch (err) {
    if (params.deliverRequesterReply) {
      throw err;
    }
    log.warn("sessions_send reply flow failed", {
      runId: params.runId,
      error: formatErrorMessage(err),
    });
  }
}
