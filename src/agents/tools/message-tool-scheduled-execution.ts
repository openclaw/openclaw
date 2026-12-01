import type { ChannelMessageActionName } from "../../channels/plugins/types.public.js";
import { scheduledDestinationReadAccount } from "../../channels/scheduled-read-destination.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { MessageActionAuthorization } from "../../gateway/message-action-turn-capability.js";
import { resolveMessageChannelSelection } from "../../infra/outbound/channel-selection.js";
import type { MessageActionResult } from "../../infra/outbound/message-action-contracts.js";
import { projectMessageActionPartialDelivery } from "../../infra/outbound/message-action-execution.js";
import { normalizeMessageChannel } from "../../utils/message-channel.js";
import { readToolStringParam } from "./common.js";

/** Select the same provider for secret resolution, destination-read admission, and dispatch. */
export async function prepareMessageActionAccount(input: {
  grant?: MessageActionAuthorization["scheduled"];
  cfg: OpenClawConfig;
  params: Record<string, unknown>;
  action: ChannelMessageActionName;
  requestedChannel?: string;
  fallbackChannel?: string;
  agentId?: string;
}): Promise<string | undefined> {
  const { grant, cfg, params, action, requestedChannel, fallbackChannel, agentId } = input;
  const destinationRead = action === "read" && grant?.readDestination !== undefined;
  if (
    destinationRead ||
    (action === "broadcast" && requestedChannel && requestedChannel !== "all")
  ) {
    const selected = await resolveMessageChannelSelection({
      cfg,
      channel: requestedChannel,
      // An explicitly addressed read may not fall back to the source conversation's provider.
      fallbackChannel: destinationRead && requestedChannel ? undefined : fallbackChannel,
      ...(destinationRead ? { agentId, accountResolution: "read_only" as const } : {}),
    });
    params.channel = selected.channel;
  }
  return grant?.policy.mode === "account"
    ? (scheduledDestinationReadAccount(
        grant.readDestination,
        action,
        params.channel,
        params.channelId ?? params.to ?? params.target,
      ) ?? grant.policy.ownerAccountId)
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
