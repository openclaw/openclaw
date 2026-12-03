import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { readToolStringParam } from "../../agents/tools/common.js";
import { normalizeConversationReadInvocationOrigin } from "../../channels/plugins/conversation-read-origin.js";
import { resolveChannelDefaultAccountId } from "../../channels/plugins/helpers.js";
import {
  prepareExternalMessageActionTargetForResolution,
  shouldDeferExternalMessageActionTargetResolution,
} from "../../channels/plugins/message-action-dispatch.js";
import type { AnyChannelPlugin as ChannelPlugin } from "../../channels/plugins/types.plugin.js";
import type {
  ChannelId,
  ChannelMessageActionName,
  ChannelThreadingToolContext,
} from "../../channels/plugins/types.public.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { readBooleanParam } from "../../plugin-sdk/boolean-param.js";
import { normalizeAccountId } from "../../routing/account-id.js";
import { readTrimmedStringAlias } from "../../utils/string-readers.js";
import { resolveMessageChannelSelection } from "./channel-selection.js";
import { resolveChannelNamespaceTargetError } from "./channel-target-prefix.js";
import { validateExplicitMessageAccountSelection } from "./message-account-selection.js";
import type { MessageActionInput } from "./message-action-contracts.js";
import { MessageActionDeniedError } from "./message-action-denial.js";
import {
  normalizeMessageActionInput,
  resolveImplicitMessageActionTarget,
} from "./message-action-normalization.js";
import { hasPotentialPluginActionParam } from "./message-action-param-keys.js";
import { actionRequiresTarget } from "./message-action-spec.js";
import { addTargetCandidates, resolveMessageAgentBinding } from "./message-agent-binding.js";
import { enforceCrossContextPolicy } from "./outbound-policy.js";
import {
  invalidMessageActionTargetError,
  missingMessageActionTargetError,
} from "./target-errors.js";
import { resolveChannelTarget, type ResolvedMessagingTarget } from "./target-resolver.js";

function hasExplicitSingularTargetParam(params: Record<string, unknown>): boolean {
  return readTrimmedStringAlias(params, ["target", "to", "channelId"]) !== undefined;
}

function hasExplicitTargetParam(params: Record<string, unknown>): boolean {
  return (
    hasExplicitSingularTargetParam(params) ||
    (Array.isArray(params.targets) &&
      params.targets.some((value) => normalizeOptionalString(value)))
  );
}

function hasPotentialActionTargetInput(
  input: MessageActionInput,
  params: Record<string, unknown>,
): boolean {
  return Boolean(
    hasExplicitSingularTargetParam(params) ||
    resolveImplicitMessageActionTarget(input.toolContext) ||
    hasPotentialPluginActionParam(params),
  );
}

function isCurrentSourceTargetParam(
  input: MessageActionInput,
  params: Record<string, unknown>,
): boolean {
  const currentChannelId = normalizeOptionalString(input.toolContext?.currentChannelId);
  const currentMessagingTarget = normalizeOptionalString(input.toolContext?.currentMessagingTarget);
  if (!currentChannelId && !currentMessagingTarget) {
    return false;
  }
  const currentChannelProvider = normalizeOptionalLowercaseString(
    input.toolContext?.currentChannelProvider,
  );
  const explicitChannel = normalizeOptionalLowercaseString(params.channel);
  if (explicitChannel && currentChannelProvider && explicitChannel !== currentChannelProvider) {
    return false;
  }

  const explicitTarget = readTrimmedStringAlias(params, ["target", "to", "channelId"]);
  if (!explicitTarget) {
    return false;
  }

  const provider = explicitChannel ?? currentChannelProvider;
  const currentCandidates = new Set<string>();
  for (const currentTarget of [currentMessagingTarget, currentChannelId]) {
    if (!currentTarget) {
      continue;
    }
    addTargetCandidates(currentCandidates, currentTarget, provider);
  }

  const explicitCandidates = new Set<string>();
  addTargetCandidates(explicitCandidates, explicitTarget, provider);
  return Array.from(explicitCandidates).some((candidate) => currentCandidates.has(candidate));
}

function hasExplicitNonCurrentChannelParam(
  input: MessageActionInput,
  params: Record<string, unknown>,
): boolean {
  const explicitChannel = normalizeOptionalLowercaseString(params.channel);
  if (!explicitChannel) {
    return false;
  }
  const currentChannelProvider = normalizeOptionalLowercaseString(
    input.toolContext?.currentChannelProvider,
  );
  return !currentChannelProvider || explicitChannel !== currentChannelProvider;
}

function applyImplicitSourceReplySendPolicy(
  input: MessageActionInput,
  params: Record<string, unknown>,
) {
  if (input.action !== "send" || input.sourceReplyDeliveryMode !== "message_tool_only") {
    return;
  }
  if (hasExplicitNonCurrentChannelParam(input, params)) {
    return;
  }
  if (hasExplicitTargetParam(params) && !isCurrentSourceTargetParam(input, params)) {
    return;
  }
  params.bestEffort = true;
}

type PreparedMessageRoute = {
  telegramPostingRestrictions?: MessageActionInput["telegramPostingRestrictions"];
  params: Record<string, unknown>;
  channel: ChannelId;
  channelPlugin: ChannelPlugin;
  accountId?: string | null;
  dryRun: boolean;
  defersExternalTargetResolution: boolean;
  assertReadAuthorityCurrent?: () => void;
  assertTargetAuthorityCurrent?: () => void;
};

export async function prepareMessageRoute(params: {
  input: MessageActionInput;
  actionParams: Record<string, unknown>;
  agentId?: string;
}): Promise<PreparedMessageRoute> {
  const { input, agentId } = params;
  const cfg = input.cfg;
  const action = input.action;
  let actionParams = params.actionParams;

  applyImplicitSourceReplySendPolicy(input, actionParams);
  // Missing targets must fail before channel discovery, which can bootstrap or
  // probe configured plugins. Non-standard params may still be owner aliases.
  if (actionRequiresTarget(action) && !hasPotentialActionTargetInput(input, actionParams)) {
    throw missingMessageActionTargetError(action, {
      hasCurrentSourceConversation: Boolean(
        resolveImplicitMessageActionTarget(input.toolContext, "send"),
      ),
    });
  }

  const requestedChannel = readToolStringParam(actionParams, "channel");
  const selection = await resolveMessageChannelSelection({
    cfg,
    channel: requestedChannel,
    // Explicit reads must never fall back to the source conversation's provider.
    fallbackChannel:
      action === "read" && requestedChannel ? undefined : input.toolContext?.currentChannelProvider,
    agentId,
  });
  const { channel, plugin: channelPlugin } = selection;
  actionParams.channel = channel;
  const explicitAccountId = await validateExplicitMessageAccountSelection({
    cfg,
    channel,
    accountId: readToolStringParam(actionParams, "accountId"),
    plugin: channelPlugin,
  });
  const pluginOwnedAction = action !== "send" && action !== "poll";
  if (
    pluginOwnedAction &&
    channelPlugin.actions?.supportsAction &&
    !channelPlugin.actions.supportsAction({ action })
  ) {
    throw new Error(`Message action ${action} not supported for channel ${channel}.`);
  }
  actionParams = normalizeMessageActionInput({
    action,
    args: actionParams,
    toolContext: input.toolContext,
    targetAliasSpec: channelPlugin.actions?.messageActionTargetAliases?.[action] ?? null,
    // Trusted direct operators retain opaque resource-id workflows. Native conversation
    // aliases still normalize above and remain subject to the shared cross-context policy.
    allowResourceOnly: input.conversationReadOrigin === "direct-operator",
  });
  if (selection.channelInferred) {
    for (const key of ["to", "channelId"] as const) {
      const error = resolveChannelNamespaceTargetError(actionParams[key], channelPlugin);
      if (error) {
        throw error;
      }
    }
  }
  let accountId = explicitAccountId ?? input.defaultAccountId;
  if (!accountId && agentId) {
    accountId = resolveMessageAgentBinding(
      cfg,
      agentId,
      channel,
      channelPlugin,
      readTrimmedStringAlias(actionParams, ["to", "channelId"]),
    );
  }
  const delegatesActionToGateway =
    Boolean(input.gateway) &&
    channelPlugin.actions?.resolveExecutionMode?.({ action }) === "gateway";
  // Resolve once for locally owned sends so formatting and delivery share an
  // identity. Remote calls must retain omitted input for the Gateway to resolve.
  if (
    !accountId &&
    action === "send" &&
    !delegatesActionToGateway &&
    (channelPlugin.outbound?.deliveryMode !== "gateway" || input.gatewayOwnedDelivery === true)
  ) {
    accountId = resolveChannelDefaultAccountId({ plugin: channelPlugin, cfg });
  }
  let telegramPostingRestrictions: PreparedMessageRoute["telegramPostingRestrictions"];
  if (
    channel === "telegram" &&
    input.telegramPostingRestrictions?.length &&
    (action === "send" || action === "poll" || action === "sticker")
  ) {
    accountId ??= resolveChannelDefaultAccountId({ plugin: channelPlugin, cfg });
    const sender = normalizeAccountId(accountId);
    telegramPostingRestrictions = input.telegramPostingRestrictions.filter(
      (rule) => rule.accountId === sender,
    );
  }
  if (accountId) {
    actionParams.accountId = accountId;
  }
  const dryRun = Boolean(input.dryRun ?? readBooleanParam(actionParams, "dryRun"));
  const currentProvider = input.toolContext?.currentChannelProvider;
  if (currentProvider && currentProvider !== channel) {
    // Cross-provider egress needs no target lookup, so reject it before provider I/O.
    // Same-provider aliases still wait for canonicalization below; direct operators
    // bypass conversation-read visibility, never the shared egress policy.
    enforceCrossContextPolicy({
      channel,
      action,
      args: actionParams,
      toolContext: input.toolContext,
      cfg,
      agentId,
    });
  }
  const defersExternalTargetResolution =
    delegatesActionToGateway &&
    !dryRun &&
    shouldDeferExternalMessageActionTargetResolution({
      channel,
      action,
      cfg,
      params: actionParams,
      accountId: accountId ?? undefined,
      conversationReadOrigin: normalizeConversationReadInvocationOrigin(
        input.conversationReadOrigin,
      ),
      messageActionAuthorization: input.messageActionAuthorization,
    });
  let assertReadAuthorityCurrent: (() => void) | undefined;
  let assertTargetAuthorityCurrent: (() => void) | undefined;
  if (!delegatesActionToGateway || dryRun) {
    const authorization = input.messageActionAuthorization;
    const preparedRead = await prepareExternalMessageActionTargetForResolution({
      channel,
      action,
      cfg,
      params: actionParams,
      accountId: accountId ?? undefined,
      agentId,
      sessionKey: input.sessionKey,
      sessionId: input.sessionId,
      requesterAccountId:
        authorization !== undefined
          ? authorization.requesterAccountId
          : (input.requesterAccountId ?? undefined),
      requesterSenderId:
        authorization !== undefined
          ? authorization.requesterSenderId
          : (input.requesterSenderId ?? undefined),
      senderIsOwner: input.senderIsOwner,
      conversationReadOrigin: normalizeConversationReadInvocationOrigin(
        input.conversationReadOrigin,
      ),
      toolContext: authorization !== undefined ? authorization.toolContext : input.toolContext,
      messageActionAuthorization: authorization,
      assertDirectAdapterHandoff: input.assertDirectAdapterHandoff,
    });
    actionParams = preparedRead.params;
    accountId = preparedRead.accountId ?? accountId;
    assertReadAuthorityCurrent = preparedRead.assertReadAuthorityCurrent;
    assertTargetAuthorityCurrent = preparedRead.assertTargetAuthorityCurrent;
  }

  return {
    params: actionParams,
    channel,
    channelPlugin,
    telegramPostingRestrictions,
    accountId,
    dryRun,
    defersExternalTargetResolution,
    assertReadAuthorityCurrent,
    assertTargetAuthorityCurrent,
  };
}

export async function resolveMessageTarget(params: {
  cfg: OpenClawConfig;
  channel: ChannelId;
  action: ChannelMessageActionName;
  args: Record<string, unknown>;
  accountId?: string | null;
  toolContext?: ChannelThreadingToolContext;
  agentId?: string | null;
  deferExternalTargetResolution?: boolean;
  telegramPostingRestrictions?: PreparedMessageRoute["telegramPostingRestrictions"];
  plugin?: ChannelPlugin;
}): Promise<ResolvedMessagingTarget | undefined> {
  let resolvedTarget: ResolvedMessagingTarget | undefined;
  const restrictions = params.telegramPostingRestrictions;
  // An account-wide denial needs no directory lookup.
  if (!params.deferExternalTargetResolution && !restrictions?.some((rule) => !rule.conversations)) {
    for (const key of ["to", "channelId"] as const) {
      const input = normalizeOptionalString(params.args[key]);
      if (!input) {
        continue;
      }
      const resolved = await resolveChannelTarget({
        cfg: params.cfg,
        channel: params.channel,
        input,
        accountId: params.accountId ?? undefined,
        plugin: params.plugin,
        ...(key === "channelId" ? { preferredKind: "group" as const } : {}),
      });
      if (!resolved.ok) {
        throw resolved.error;
      }
      const target = resolved.target;
      if (key === "channelId" && target.kind === "user") {
        throw invalidMessageActionTargetError(`Channel id "${input}" resolved to a user target.`);
      }
      if (key === "to") {
        resolvedTarget = target;
      }
      params.args[key] = key === "to" ? target.to : target.to.replace(/^(channel|group):/i, "");
    }
  }

  if (restrictions?.length) {
    const keys =
      resolvedTarget &&
      params.plugin?.messaging?.prepareOutboundConversationPermissionKeys?.({
        to: resolvedTarget.to,
        params: params.args,
        toolContext: params.toolContext,
      });
    if (
      !resolvedTarget ||
      !keys ||
      !restrictions.every(({ conversations }) => {
        const key = keys.find((id) => conversations && Object.hasOwn(conversations, id));
        return key !== undefined && conversations?.[key] === true;
      })
    ) {
      throw new MessageActionDeniedError(
        `This scheduled run cannot post to this destination through Telegram account "${params.accountId}". Choose a chat or topic bound to this agent, its own bot, or a shared bot.`,
        "message_account_mismatch",
        "message-account:scheduled-telegram",
      );
    }
    // Gateway dispatch normalizes target again. Carry the exact destination we authorized.
    params.args.target = resolvedTarget.to;
  }

  enforceCrossContextPolicy({
    channel: params.channel,
    action: params.action,
    args: params.args,
    toolContext: params.toolContext,
    cfg: params.cfg,
    agentId: params.agentId,
  });
  return resolvedTarget;
}
