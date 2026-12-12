import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { normalizeAnyChannelId } from "../../channels/registry.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { CommandAuthorization } from "../command-auth.js";
import { projectChannelCommandText, readChannelCommandSource } from "../command-source.js";
import { normalizeCommandBody } from "../commands-registry-normalize.js";
import type { MsgContext } from "../templating.js";
import type { CommandContext, HandleCommandsParams } from "./commands-types.js";
import { stripMentions } from "./mentions.js";

/** Selection and execution must bind to the same channel, including origin-routed turns. */
export function resolveCommandChannel(ctx: MsgContext): string {
  return normalizeLowercaseStringOrEmpty(ctx.OriginatingChannel ?? ctx.Provider ?? ctx.Surface);
}

/** Select on executable text, then restore the selected plugin's original argument bytes. */
export function resolveOriginalCommandInvocation(
  ctx: MsgContext,
  commandBody: string,
  cfg: OpenClawConfig,
  agentId?: string,
): string {
  if (ctx.CommandSource === "native" || ctx.CommandTurn?.kind === "native") {
    return commandBody;
  }
  const raw = ctx.ChannelContext?.chat?.commandInvocationText;
  const source = readChannelCommandSource(ctx);
  if (typeof raw !== "string" || !source) {
    return commandBody;
  }
  const isGroup = ctx.ChatType === "group" || ctx.ChatType === "channel";
  const normalizeOriginal = (text: string) =>
    normalizeCommandBody(isGroup ? stripMentions(text, ctx, cfg, agentId) : text, {
      botUsername: ctx.BotUsername,
    });
  const command = /^\/[^\s:]+/u.exec(commandBody)?.[0].toLowerCase();
  const matches = (text: string) =>
    command && /^\/[^\s:]+/u.exec(text)?.[0].toLowerCase() === command;
  const original = normalizeOriginal(raw);
  if (matches(original)) {
    return original;
  }
  // A removed leading mention may expose a typed command. Its offset comes from
  // the channel projection, so the original argument tail is never searched by label.
  const projected = projectChannelCommandText(source);
  const invocation = normalizeOriginal(
    source.text.slice(projected.length - projected.trimStart().length),
  );
  return matches(invocation) ? invocation : commandBody;
}

export function buildPluginCommandContext(params: HandleCommandsParams) {
  const { command, ctx } = params;
  return {
    senderId: command.senderId,
    channel: command.channel,
    channelId: command.channelId,
    isAuthorizedSender: command.isAuthorizedSender,
    senderIsOwner: command.senderIsOwner,
    gatewayClientScopes: ctx.GatewayClientScopes,
    agentId: params.agentId,
    sessionKey: params.sessionKey,
    config: params.cfg,
    from: command.from,
    to: command.to,
    originatingTo: normalizeOptionalString(ctx.OriginatingTo),
    accountId: ctx.AccountId,
    messageThreadId: ctx.MessageThreadId,
    threadParentId: normalizeOptionalString(ctx.ThreadParentId),
  };
}

export function normalizeCommandForDispatch(
  body: string,
  params: { ctx: MsgContext; cfg: OpenClawConfig; agentId?: string; isGroup: boolean },
): string {
  const { ctx, cfg, agentId, isGroup } = params;
  return normalizeCommandBody(isGroup ? stripMentions(body, ctx, cfg, agentId) : body, {
    botUsername: ctx.BotUsername,
  });
}

export function buildCommandContext(
  params: {
    ctx: MsgContext;
    cfg: OpenClawConfig;
    agentId?: string;
    sessionKey?: string;
    isGroup: boolean;
    triggerBodyNormalized: string;
  },
  auth: CommandAuthorization,
): CommandContext {
  const { ctx, sessionKey, triggerBodyNormalized } = params;
  const surface = normalizeLowercaseStringOrEmpty(ctx.Surface ?? ctx.Provider);
  const channel = resolveCommandChannel(ctx);
  const from = auth.from ?? normalizeOptionalString(ctx.SenderId);
  const to = auth.to ?? normalizeOptionalString(ctx.OriginatingTo);
  const abortKey = sessionKey ?? from ?? to;
  const channelId =
    normalizeAnyChannelId(channel) ??
    (channel ? (channel as CommandContext["channelId"]) : undefined);
  const rawBodyNormalized = triggerBodyNormalized;
  const commandBodyNormalized = normalizeCommandForDispatch(rawBodyNormalized, params);

  return {
    surface,
    channel,
    channelId: channelId ?? auth.providerId,
    accountId: normalizeOptionalString(ctx.AccountId),
    ownerList: auth.ownerList,
    senderIsOwner: auth.senderIsOwner,
    isAuthorizedSender: auth.isAuthorizedSender,
    ...(auth.assertAuthorizedCurrent
      ? { assertAuthorizedCurrent: auth.assertAuthorizedCurrent }
      : {}),
    senderId: auth.senderId,
    abortKey,
    rawBodyNormalized,
    commandBodyNormalized,
    from,
    to,
  };
}
