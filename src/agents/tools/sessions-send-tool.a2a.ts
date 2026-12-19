import { HEARTBEAT_TOKEN } from "../../auto-reply/tokens.js";
import { getRuntimeConfig } from "../../config/config.js";
import { bindInProcessSessionDeliveryGeneration } from "../../gateway/in-process-session-delivery.js";
import type { TrustedAgentToolCaller } from "../../gateway/server-methods/client-types.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { splitMediaFromOutput } from "../../media/parse.js";
import { stringifyRouteThreadId } from "../../plugin-sdk/channel-route.js";
import { pluginInvocationContext } from "../../plugins/plugin-instance-scope.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import type { ChatRef } from "../../sessions/chat-ref.js";
import { parseAgentSessionKey } from "../../sessions/session-key-utils.js";
import { formatSessionsSendDeliveryFailureNotice } from "../../sessions/sessions-send-failure-notice.js";
import type { DeliveryContext } from "../../utils/delivery-context.types.js";
import { isInternalMessageChannel } from "../../utils/message-channel.js";
import { resolveAgentWorkspaceDir } from "../agent-scope.js";
import {
  type AgentWaitResult,
  isTerminalAgentWaitTimeout,
  waitForAgentRunReply,
} from "../run-wait.js";
import { SUBAGENT_COMPLETION_OUTCOME_INSTRUCTION } from "../subagents/completion/subagent-completion-instructions.js";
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

/**
 * Observe one accepted send's reply. A self-send posts it to its own chat; a child's
 * result goes to its requester's completion owner. Peer replies are never copied back.
 */
export async function runSessionsSendA2AFlow(params: {
  callGateway?: AgentToolGatewayRequestCaller;
  targetSessionKey: string;
  targetAgentId: string;
  displayKey: string;
  runId: string;
  replyTimeoutMs: number;
  replyMode?: "self" | "one-way";
  requesterSessionKey?: string;
  requesterAgentId?: string;
  requesterSession?: AgentStepSession;
  requesterDeliveryGeneration?: ChatRef;
  requesterOrigin?: DeliveryContext;
  requester?: TrustedAgentToolCaller;
  requesterChannel?: string;
  reply?: AgentWaitResult & { replyText?: string };
  notifyRequesterOnWaitFailure?: boolean;
  deliverRequesterReply?: (reply: { message: string; extraSystemPrompt?: string }) => Promise<void>;
}) {
  const gatewayCall = params.callGateway ?? callAgentToolGatewayRequest;
  const deliverRequesterReply = params.deliverRequesterReply;
  try {
    // The detached reply flow owns fresh plugin calls, not the sending turn's finite scope.
    await pluginInvocationContext.exit(async () => {
      const wait =
        params.reply ??
        (await waitForAgentRunReply({
          runId: params.runId,
          timeoutMs: Math.min(params.replyTimeoutMs, 60_000),
          callGateway: gatewayCall,
          untilTerminal: true,
        }));
      let reply: string | undefined;
      let replyTruncated = false;
      let failure = false;
      if (wait.status !== "ok") {
        if (
          params.notifyRequesterOnWaitFailure !== true ||
          !(
            (wait.status === "error" && !wait.retryableTransportError) ||
            isTerminalAgentWaitTimeout(wait)
          )
        ) {
          return;
        }
        failure = true;
        reply = formatSessionsSendDeliveryFailureNotice({
          displayKey: params.displayKey,
          error: wait.error,
          sourceReplyDelivered: wait.sourceReplyDelivered,
        });
      } else {
        if (wait.terminalReply?.disposition !== "visible") {
          return;
        }
        ({ replyText: reply, replyTruncated = false } = await resolveSessionsSendReply(wait, {
          runId: params.runId,
          sessionKey: params.targetSessionKey,
          agentId: params.targetAgentId,
          callGateway: gatewayCall,
        }));
        if (!reply?.trim() || reply.trim() === HEARTBEAT_TOKEN) {
          return;
        }
      }

      // Self-sends deliver the original output, or its failure notice, under the captured
      // session generation.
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
        if (wait.sourceReplyDelivered && !failure) {
          return;
        }
        const sourceOrigin = params.requesterOrigin;
        const sourceTarget =
          sourceOrigin?.channel &&
          sourceOrigin.to &&
          !isInternalMessageChannel(sourceOrigin.channel)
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
          const split = splitMediaFromOutput(reply.trim());
          const { audioAsVoice } = split;
          let { text: message, mediaUrls } = split;
          const requesterOrigin = params.requester?.requesterOrigin;
          if (mediaUrls?.length && requesterOrigin) {
            // The Gateway `send` sees no requester, so read the reply's files under the turn's access here.
            const { createReplyMediaPathNormalizer } =
              await import("../../auto-reply/reply/reply-media-paths.js");
            const cfg = getRuntimeConfig();
            const normalized = await createReplyMediaPathNormalizer({
              cfg,
              agentId: params.targetAgentId,
              sessionKey: params.targetSessionKey,
              workspaceDir: resolveAgentWorkspaceDir(cfg, params.targetAgentId),
              messageProvider: deliveryTarget.channel,
              accountId: deliveryTarget.accountId,
              requesterOrigin,
            })({ text: message, mediaUrls });
            message = normalized.text ?? "";
            mediaUrls = normalized.mediaUrls;
          }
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

      if (deliverRequesterReply) {
        await deliverRequesterReply(
          failure
            ? { message: reply }
            : {
                message: reply,
                extraSystemPrompt: `A child session returned the result of your earlier sessions_send request. ${SUBAGENT_COMPLETION_OUTCOME_INSTRUCTION} This result is delivered once; your response will not be sent back to the child.${replyTruncated ? ` ${SESSIONS_SEND_TRUNCATION_NOTE}` : ""}`,
              },
        );
      }
    });
  } catch (err) {
    if (deliverRequesterReply) {
      throw err;
    }
    log.warn("sessions_send reply flow failed", {
      runId: params.runId,
      error: formatErrorMessage(err),
    });
  }
}
