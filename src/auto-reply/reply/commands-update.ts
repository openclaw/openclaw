import { asRecord } from "@openclaw/normalization-core/record-coerce";
import { isGatewayProtocolResponseError } from "../../../packages/gateway-client/src/protocol-request.js";
import { resolveReplyCompletion } from "../../agents/reply-completion.js";
import {
  callInProcessGatewayTool,
  getInProcessGatewayToolContext,
} from "../../agents/tools/in-process-gateway.js";
import { readChannelContextGatewayContextResolver } from "../../channels/message-access/admission-evidence.js";
import { resolveUpdateNoticeDetails } from "../../gateway/update-run-notice-links.js";
import {
  DEFAULT_UPDATE_TIMEOUT_MS,
  summarizeUpdateRunResponse,
} from "../../gateway/update-run-summary.js";
import { logVerbose } from "../../globals.js";
import { formatErrorMessage } from "../../infra/errors.js";
import {
  renderUpdateAdmissionRefusal,
  renderUpdateRequestRefusal,
  renderUpdateRunConversationOutcome,
} from "../../infra/update-run-conversation-notice.js";
import type { UpdateRunRecord } from "../../infra/update-run-record.js";
import { isInternalMessageChannel } from "../../utils/message-channel.js";
import { commandReply, defineGatewayControlCommand } from "./command-gates.js";
import type { CommandHandler } from "./commands-types.js";
import { resolveReplyOperationRunState } from "./reply-operation-run-state.js";

export const handleUpdateCommand: CommandHandler = defineGatewayControlCommand(
  "/update",
  async (params) => {
    const channel = params.command.channel ?? params.ctx.Provider;
    const internal = isInternalMessageChannel(channel);
    const details = () => resolveUpdateNoticeDetails(params.cfg, internal ? "internal" : "channel");
    try {
      if (internal) {
        await params.opts?.userTurnTranscriptRecorder?.persistApproved();
      }
      const gatewayOptions = {
        resolveGatewayContext:
          readChannelContextGatewayContextResolver(params.ctx) ?? getInProcessGatewayToolContext,
        timeoutMs: DEFAULT_UPDATE_TIMEOUT_MS,
      };
      let response: Record<string, unknown>;
      try {
        response = await callInProcessGatewayTool(
          "update.run",
          {
            sessionKey: params.sessionKey,
            note: "/update",
            requester: {
              channel,
              accountId: params.ctx.AccountId,
              senderId: params.command.senderId,
            },
          },
          gatewayOptions,
        );
      } catch (err) {
        // Only the initial RPC can confirm admission refused to create a run.
        if (isGatewayProtocolResponseError(err) && err.code === "UNAVAILABLE" && !err.retryable) {
          const refusal = renderUpdateAdmissionRefusal(asRecord(err.details).reason);
          if (refusal) {
            return commandReply(refusal);
          }
        }
        throw err;
      }
      const summary = summarizeUpdateRunResponse(response);
      // The Gateway sends the acknowledgement before handing off its process;
      // its durable notice owner also delivers completion and failure reports.
      if (summary.noticeInApp || summary.ackDelivered || summary.ackQueued) {
        // This turn sends nothing itself, but the requester must not be told to retry a
        // running update because its reply tracking saw an empty turn.
        const runState = resolveReplyOperationRunState(params.opts);
        if (runState && runState.replyCompletion?.outcome !== "blocked") {
          runState.replyCompletion = resolveReplyCompletion(
            runState.replyCompletion?.expectation ?? "required",
            summary.ackDelivered ? "delivered" : "pending",
          );
        }
        return { shouldContinue: false };
      }
      if (summary.ok && summary.acknowledgement) {
        return commandReply(summary.acknowledgement);
      }
      if (summary.ok && summary.handoff?.status === "started") {
        return commandReply("OpenClaw is updating.");
      }
      if (
        response.runId === null &&
        response.ok === false &&
        summary.status === "skipped" &&
        summary.reason &&
        summary.handoff?.status !== "started"
      ) {
        return commandReply(renderUpdateRequestRefusal(summary.reason));
      }
      const run = summary.runId
        ? (
            await callInProcessGatewayTool<{ run: UpdateRunRecord | null }>(
              "update.runs.get",
              { runId: summary.runId },
              gatewayOptions,
            )
          ).run
        : undefined;
      if (!run) {
        throw new Error(
          summary.message ??
            summary.reason ??
            "Update run unavailable; run openclaw update status to inspect the outcome.",
        );
      }
      return commandReply(
        renderUpdateRunConversationOutcome(run, {
          ...details(),
          manualCommand:
            summary.handoff?.status === "unavailable" ? summary.handoff.command : undefined,
        }) ?? "OpenClaw is updating.",
      );
    } catch (err) {
      logVerbose(`Update request failed: ${formatErrorMessage(err)}`);
      return commandReply(renderUpdateRunConversationOutcome(undefined, details()) ?? undefined);
    }
  },
);
