import { isGatewayProtocolResponseError } from "../../../packages/gateway-client/src/protocol-request.js";
import { ErrorCodes } from "../../../packages/gateway-protocol/src/gateway-error-codes.js";
import type {
  ConversationListParams,
  ConversationListResult,
} from "../../../packages/gateway-protocol/src/schema/agent.js";
import { readPositiveIntegerParam, readToolStringParam } from "../../agents/tools/common.js";
import { resolveChannelDefaultAccountId } from "../../channels/plugins/helpers.js";
import { assertOutboundHandoffCurrent } from "./deliver-handoff.js";
import type { MessageActionResult, ResolvedActionContext } from "./message-action-contracts.js";
import { executeMessagePlugin } from "./message-action-execution.js";
import {
  loadMessageGatewayRuntime,
  resolveOutboundMessageGatewayOptions,
} from "./message-gateway-options.js";

export async function listKnownThreads(
  ctx: ResolvedActionContext & { gateway: NonNullable<ResolvedActionContext["gateway"]> },
): Promise<MessageActionResult> {
  const { gateway, params, agentId, channel, cfg } = ctx;
  const batch = ctx.input.threadImport;
  if (!agentId) {
    throw new Error("Select an agent before listing known threads.");
  }
  const accountId =
    ctx.accountId ?? resolveChannelDefaultAccountId({ plugin: ctx.channelPlugin, cfg });
  const parent = readToolStringParam(params, "to", { required: true });
  const limit =
    readPositiveIntegerParam(params, "limit", {
      max: 100,
      message: "Choose a thread limit between 1 and 100.",
    }) ?? 50;
  const pageToken = readToolStringParam(params, "pageToken");
  // Validate the same request for previews, then return the standard action
  // preview before a directory read can show or acknowledge a notice.
  if (ctx.dryRun) {
    return executeMessagePlugin(ctx);
  }
  const { callGatewayLeastPrivilege } = await loadMessageGatewayRuntime();
  const call = async (notice?: "show" | "acknowledge") => {
    const request: ConversationListParams = {
      channel,
      agentId,
      limit: notice === "acknowledge" ? 1 : limit,
      threads: {
        ...(batch ? { import: batch } : {}),
        accountId,
        parent,
        ...(pageToken && notice !== "acknowledge" ? { pageToken } : {}),
        ...(notice ? { notice } : {}),
      },
    };
    const options = {
      ...resolveOutboundMessageGatewayOptions(gateway),
      method: "conversations.list",
      params: request,
      signal: ctx.input.abortSignal,
    };
    assertOutboundHandoffCurrent(ctx.input.assertDirectAdapterHandoff);
    let result: ConversationListResult;
    try {
      result = await (gateway.request
        ? gateway.request<ConversationListResult>(options, {})
        : callGatewayLeastPrivilege<ConversationListResult>(options));
    } catch (error) {
      if (
        isGatewayProtocolResponseError(error) &&
        error.gatewayCode === ErrorCodes.INVALID_REQUEST &&
        (error.message ===
          "invalid conversations.list params: at root: unexpected property 'threads'" ||
          (batch &&
            error.message ===
              "invalid conversations.list params: at /threads: unexpected property 'import'"))
      ) {
        error.message += ". Update the Gateway and retry.";
      }
      throw error;
    }
    assertOutboundHandoffCurrent(ctx.input.assertDirectAdapterHandoff);
    if (notice !== "acknowledge" && (!result.threads || (batch && !result.threads.import))) {
      throw new Error(
        "This Gateway did not return a scoped thread page. Update the Gateway and retry.",
      );
    }
    return result;
  };
  const result = await call(!batch && ctx.input.interactiveThreadListing ? "show" : undefined);
  return {
    kind: "action",
    action: "thread-list",
    channel,
    accountId,
    to: parent,
    handledBy: "plugin",
    dryRun: false,
    payload: { threads: result.conversations, ...result.threads },
    ...(!batch && ctx.input.interactiveThreadListing && result.threads?.notice
      ? {
          acknowledgeThreadNotice: async () => {
            await call("acknowledge");
          },
        }
      : {}),
  };
}
