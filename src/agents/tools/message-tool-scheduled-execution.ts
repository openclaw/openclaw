import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeTrimmedStringList,
  uniqueStrings,
} from "@openclaw/normalization-core/string-normalization";
import type {
  ChannelMessageActionName,
  ChannelThreadingToolContext,
} from "../../channels/plugins/types.public.js";
import { scheduledDiscordReadAccount } from "../../channels/scheduled-discord-read.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { MessageActionAuthorization } from "../../gateway/message-action-turn-capability.js";
import { resolveMessageChannelSelection } from "../../infra/outbound/channel-selection.js";
import { hasExternalRouteParam } from "../../infra/outbound/internal-source-reply.js";
import type { MessageActionResult } from "../../infra/outbound/message-action-contracts.js";
import {
  projectGatewayQueuedDeliveryResult,
  projectMessageActionPartialDelivery,
} from "../../infra/outbound/message-action-execution.js";
import { normalizeMessageActionInput } from "../../infra/outbound/message-action-normalization.js";
import { normalizeMessageChannel } from "../../utils/message-channel.js";
import {
  attachEmbeddedMessageDeliveryFact,
  projectPluginMessageDeliveryFact,
} from "../embedded-agent-message-delivery.js";
import type { AgentToolResult } from "../runtime/index.js";
import { jsonResult, readToolStringParam } from "./common.js";

export async function prepareMessageActionAccount(input: {
  grant?: MessageActionAuthorization["scheduled"];
  cfg: OpenClawConfig;
  params: Record<string, unknown>;
  action: ChannelMessageActionName;
  requestedChannel?: string;
  requestedAccountId?: string;
  hasChannelTurnContext?: boolean;
  sessionKey?: string;
  toolContext?: ChannelThreadingToolContext;
  agentId?: string;
}): Promise<string | undefined> {
  const { grant, cfg, params, action, requestedChannel, toolContext, agentId } = input;
  let accountParams = params;
  const routedRead = action === "read" && grant?.discordReadAccountFor !== undefined;
  const routedTurnAccount =
    action !== "broadcast" &&
    input.requestedAccountId &&
    input.hasChannelTurnContext &&
    hasExternalRouteParam(input, params);
  if (
    routedRead ||
    routedTurnAccount ||
    (action === "broadcast" && requestedChannel && requestedChannel !== "all")
  ) {
    const selection = await resolveMessageChannelSelection({
      cfg,
      channel: requestedChannel,
      fallbackChannel:
        action === "read" && requestedChannel ? undefined : toolContext?.currentChannelProvider,
      agentId,
      ...(routedRead ? { accountResolution: "read_only" as const } : {}),
    });
    params.channel = selection.channel;
    if (routedRead && selection.channel === "discord") {
      accountParams = normalizeMessageActionInput({
        action,
        args: params,
        toolContext,
        targetAliasSpec: selection.plugin.actions?.messageActionTargetAliases?.[action] ?? null,
      });
    }
  }
  return grant?.policy.mode === "account"
    ? (scheduledDiscordReadAccount(grant, action, params.channel, accountParams) ??
        grant.policy.ownerAccountId)
    : undefined;
}

export function projectScheduledMessageActionPartialResult(params: {
  error: unknown;
  action: ChannelMessageActionName;
  actionParams: Record<string, unknown>;
  scopeChannel?: unknown;
  hasScheduledAuthority: boolean;
}): MessageActionResult | undefined {
  if (!params.hasScheduledAuthority || params.action === "broadcast") {
    return undefined;
  }
  const partialDelivery = projectMessageActionPartialDelivery(params.error);
  if (!partialDelivery) {
    return undefined;
  }
  const channel =
    normalizeMessageChannel(
      typeof params.actionParams.channel === "string" ? params.actionParams.channel : undefined,
    ) ??
    normalizeMessageChannel(
      typeof params.scopeChannel === "string" ? params.scopeChannel : undefined,
    ) ??
    "unknown";
  const target =
    readToolStringParam(params.actionParams, "to") ??
    readToolStringParam(params.actionParams, "target") ??
    "unknown";

  return {
    ...(params.action === "send"
      ? { kind: "send" as const, channel, action: "send" as const, to: target }
      : params.action === "poll"
        ? { kind: "poll" as const, channel, action: "poll" as const, to: target }
        : { kind: "action" as const, channel, action: params.action }),
    handledBy: "plugin",
    payload: partialDelivery,
    dryRun: false,
  };
}

export function projectMessageActionFailureResult(
  error: unknown,
  action: ChannelMessageActionName,
): AgentToolResult<unknown> | undefined {
  const queued = projectGatewayQueuedDeliveryResult(error);
  if (queued) {
    return jsonResult(queued);
  }
  const partial = projectMessageActionPartialDelivery(error);
  if (!partial) {
    return undefined;
  }
  const { result, ...failure } = partial;
  const delivery = asOptionalRecord(result);
  const acceptedMessageIds = uniqueStrings([
    ...normalizeTrimmedStringList(delivery?.messageIds),
    ...normalizeTrimmedStringList(asOptionalRecord(delivery?.receipt)?.platformMessageIds),
  ]);
  const accepted = acceptedMessageIds.length
    ? `${acceptedMessageIds.length} message(s)`
    : "some content";
  return attachEmbeddedMessageDeliveryFact(
    jsonResult({
      ...failure,
      action,
      acceptedMessageIds,
      remainderUnconfirmed: true,
      message: `Delivered ${accepted} before the send failed. Do not resend what was delivered. Delivery of the rest is unconfirmed.`,
    }),
    projectPluginMessageDeliveryFact(failure),
  );
}

export function shouldRevalidateCompletedMessageAction(params: {
  hasScheduledAuthority: boolean;
  scheduledRead: boolean;
  dryRun: boolean;
  acceptedResult: boolean;
}): boolean {
  return (
    !params.hasScheduledAuthority || params.scheduledRead || params.dryRun || !params.acceptedResult
  );
}
