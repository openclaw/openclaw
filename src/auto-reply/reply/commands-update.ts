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
import { renderUpdateRunConversationOutcome } from "../../infra/update-run-notice.js";
import type { UpdateRunRecord } from "../../infra/update-run-record.js";
import { isInternalMessageChannel } from "../../utils/message-channel.js";
import { commandReply, defineGatewayControlCommand } from "./command-gates.js";
import type { CommandHandler } from "./commands-types.js";
import { resolveReplyOperationRunState } from "./reply-operation-run-state.js";

export const handleUpdateCommand: CommandHandler = defineGatewayControlCommand(
  "/update",
  async (params) => {
    const details = () =>
      resolveUpdateNoticeDetails(
        params.cfg,
        isInternalMessageChannel(params.command.channel ?? params.ctx.Provider)
          ? "internal"
          : "channel",
      );
    try {
      const gatewayOptions = {
        resolveGatewayContext:
          readChannelContextGatewayContextResolver(params.ctx) ?? getInProcessGatewayToolContext,
        timeoutMs: DEFAULT_UPDATE_TIMEOUT_MS,
      };
      const response = await callInProcessGatewayTool(
        "update.run",
        {
          sessionKey: params.sessionKey,
          note: "/update",
          requester: {
            channel: params.command.channel ?? params.ctx.Provider,
            accountId: params.ctx.AccountId,
            senderId: params.command.senderId,
          },
        },
        gatewayOptions,
      );
      const summary = summarizeUpdateRunResponse(response);
      if (summary.noticeInApp || summary.ackDelivered || summary.ackQueued) {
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
      const run = summary.runId
        ? (
            await callInProcessGatewayTool<{ run: UpdateRunRecord | null }>(
              "update.runs.get",
              { runId: summary.runId },
              gatewayOptions,
            )
          ).run
        : summary.status === "skipped" && !summary.ok && summary.reason
          ? { status: "skipped" as const, reason: summary.reason }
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
