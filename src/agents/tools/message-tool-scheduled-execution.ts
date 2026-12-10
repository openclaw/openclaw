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
import { projectMessageActionPartialDelivery } from "../../infra/outbound/message-action-execution.js";
import { normalizeMessageActionInput } from "../../infra/outbound/message-action-normalization.js";
import { normalizeMessageChannel } from "../../utils/message-channel.js";
import { readToolStringParam } from "./common.js";

/** Select one provider for scoped secret resolution and the adapter. */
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
    // Account admission, secret resolution, and execution must select the same
    // provider. Keep implicit current-source sends eligible for the private sink.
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
