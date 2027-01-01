import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { readToolStringParam } from "../../agents/tools/common.js";
import { normalizeConversationReadInvocationOrigin } from "../../channels/plugins/conversation-read-origin.js";
import { resolveChannelDefaultAccountId } from "../../channels/plugins/helpers.js";
import { resolveAccountMessageActions } from "../../channels/plugins/message-action-discovery.js";
import {
  isFencedProviderReadAction,
  isScheduledMessageWriteAction,
  prepareExternalMessageActionTargetForResolution,
  shouldDeferExternalMessageActionTargetResolution,
} from "../../channels/plugins/message-action-dispatch.js";
import { isBoundThreadControl } from "../../channels/plugins/message-action-names.js";
import { applyMessageThreadId, isCliThreadAction } from "../../channels/plugins/thread-actions.js";
import type { AnyChannelPlugin as ChannelPlugin } from "../../channels/plugins/types.plugin.js";
import type {
  ChannelId,
  ChannelMessageActionName,
  ChannelThreadingToolContext,
} from "../../channels/plugins/types.public.js";
import {
  composeSessionSourceAssertion,
  type SessionSourceAssertion,
} from "../../config/sessions/session-source-authority.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { readBooleanParam } from "../../plugin-sdk/boolean-param.js";
import { normalizeAccountId } from "../../routing/account-id.js";
import { withChannelReadAuthority } from "../../shared/channel-read-authority.js";
import { readTrimmedStringAlias } from "../../utils/string-readers.js";
import { throwIfAborted } from "./abort.js";
import { resolveMessageChannelSelection } from "./channel-selection.js";
import { assertOutboundHandoffCurrent } from "./deliver-handoff.js";
import { validateExplicitMessageAccountSelection } from "./message-account-selection.js";
import {
  requiresCoreMessageDelivery,
  type MessageActionInput,
} from "./message-action-contracts.js";
import { MessageActionDeniedError } from "./message-action-denial.js";
import {
  normalizeMessageActionInput,
  resolveImplicitMessageActionTarget,
} from "./message-action-normalization.js";
import { hasPotentialPluginActionParam } from "./message-action-param-keys.js";
import { applySendMediaPrecedence } from "./message-action-params.js";
import { actionRequiresTarget, resolveActionThreadTarget } from "./message-action-spec.js";
import { resolveAndApplyOutboundThreadId } from "./message-action-threading.js";
import { addTargetCandidates, resolveMessageAgentBinding } from "./message-agent-binding.js";
import { enforceCrossContextPolicy, resolveActionContextTarget } from "./outbound-policy.js";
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
    (isBoundThreadControl(input.action) &&
      ["target", "to", "channelId"].some((key) => typeof params[key] === "number")) ||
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

export function captureMessageDeliveryAuthority(input: MessageActionInput): SessionSourceAssertion {
  return composeSessionSourceAssertion(
    [
      input.assertDirectAdapterHandoff,
      input.messageActionAuthorization?.scheduled?.assertCurrent,
      input.messageActionAuthorization?.deliveryAttempt?.assertCurrent,
    ],
    (assertSources) => {
      throwIfAborted(input.abortSignal);
      assertSources();
    },
  );
}

export function withMessageTargetPreparation<T>(
  assertCallerCurrent: (() => void) | undefined,
  prepare: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const assertCurrent = signal
    ? () => {
        throwIfAborted(signal);
        assertCallerCurrent?.();
      }
    : assertCallerCurrent;
  return withChannelReadAuthority(assertCurrent, prepare, signal).catch((error: unknown) => {
    assertOutboundHandoffCurrent(assertCurrent);
    throw error;
  });
}

export async function prepareMessageAgentBinding(params: {
  normalized: ReturnType<typeof normalizeMessageActionInput>;
  cfg: OpenClawConfig;
  agentId: string;
  channel: ChannelId;
  action: ChannelMessageActionName;
  plugin: ChannelPlugin;
  deferTarget?: boolean;
  telegramPostingRestrictions?: PreparedMessageRoute["telegramPostingRestrictions"];
  assertCurrent?: () => void;
  signal?: AbortSignal;
}) {
  const { cfg, agentId, channel, action, plugin, normalized } = params;
  const { args, threadRecipient } = normalized;
  let preparedThreadTarget: ResolvedMessagingTarget | undefined;
  if (threadRecipient && !params.deferTarget && !isFencedProviderReadAction(action)) {
    const { target, toolContext } = threadRecipient;
    if (toolContext?.currentChannelProvider && toolContext.currentChannelProvider !== channel) {
      enforceCrossContextPolicy({ cfg, agentId, channel, action, args, plugin, toolContext });
    }
    preparedThreadTarget = await withMessageTargetPreparation(
      params.assertCurrent,
      () =>
        resolveMessageTarget({
          cfg,
          agentId,
          channel,
          action,
          args,
          plugin,
          toolContext,
          // A thread can be an independent address. Look up the requested
          // recipient in its own directory before projecting the final sender.
          directoryAccountId: resolveMessageAgentBinding(cfg, agentId, channel, plugin, { target }),
          lookupRestrictions: params.telegramPostingRestrictions,
          threadRecipient,
        }),
      params.signal,
    );
  }
  const accountId = resolveMessageAgentBinding(
    cfg,
    agentId,
    channel,
    plugin,
    resolveActionContextTarget({ action, args, channel, plugin }),
  );
  return { accountId, preparedThreadTarget };
}

type PreparedMessageRoute = {
  scopedThreadId?: string;
  preparedThreadTarget?: ResolvedMessagingTarget;
  threadRecipient?: ReturnType<typeof normalizeMessageActionInput>["threadRecipient"];
  telegramPostingRestrictions?: MessageActionInput["telegramPostingRestrictions"];
  params: Record<string, unknown>;
  channel: ChannelId;
  channelPlugin: ChannelPlugin;
  accountId?: string | null;
  dryRun: boolean;
  threadDirectoryGateway?: MessageActionInput["gateway"];
  gatewaySelectsAccount: boolean;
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
  if (actionRequiresTarget(action) && !hasPotentialActionTargetInput(input, actionParams)) {
    throw missingMessageActionTargetError(action, {
      hasCurrentSourceConversation: Boolean(
        resolveImplicitMessageActionTarget(input.toolContext, "send"),
      ),
    });
  }

  const requestedChannel = readToolStringParam(actionParams, "channel");
  const { channel, plugin: channelPlugin } = await resolveMessageChannelSelection({
    cfg,
    channel: requestedChannel,
    fallbackChannel:
      action === "read" && requestedChannel ? undefined : input.toolContext?.currentChannelProvider,
    agentId,
  });
  actionParams.channel = channel;
  const dryRun = Boolean(input.dryRun ?? readBooleanParam(actionParams, "dryRun"));
  const explicitAccountId = await validateExplicitMessageAccountSelection({
    cfg,
    channel,
    accountId: readToolStringParam(actionParams, "accountId"),
    plugin: channelPlugin,
    operatorGatewayAction:
      input.conversationReadOrigin === "direct-operator" && input.gateway && !dryRun
        ? { action, args: actionParams, gateway: input.gateway }
        : undefined,
  });
  let accountId = explicitAccountId ?? input.defaultAccountId;
  const normalized = normalizeMessageActionInput({
    action,
    args: actionParams,
    threadAlreadySelected: input.preparedThreadTarget !== undefined,
    toolContext: input.toolContext,
    targetAliasSpec: channelPlugin.actions?.messageActionTargetAliases?.[action] ?? null,
    plugin: channelPlugin,
    allowResourceOnly: input.conversationReadOrigin === "direct-operator",
  });
  actionParams = normalized.args;
  if (input.threadImport && !normalizeOptionalString(actionParams.to)) {
    throw new Error("Select a parent chat before importing threads.");
  }
  const directOperator =
    input.conversationReadOrigin === "direct-operator" &&
    !input.toolContext &&
    !input.messageActionAuthorization;
  // A scoped operator read belongs to the Gateway directory. Native action
  // support still governs guild queries and delegated reads.
  const threadDirectoryGateway =
    action === "thread-list" &&
    directOperator &&
    normalizeOptionalString(actionParams.to) &&
    channelPlugin.directory?.prepareThreadListing
      ? input.gateway
      : undefined;
  if (input.threadImport) {
    if (dryRun) {
      throw new Error("Omit both --apply and --dry-run to preview a thread import.");
    }
    if (!input.gateway) {
      throw new Error("Connect to the Gateway to import threads.");
    }
    // The Gateway calls the directory's resolveImport for both preview and apply.
    if (!threadDirectoryGateway) {
      throw new Error(
        "Import requires a Gateway, a supported thread directory and a direct operator request.",
      );
    }
  }
  const pluginOwnedAction = action !== "send" && action !== "poll";
  if (
    !threadDirectoryGateway &&
    pluginOwnedAction &&
    channelPlugin.actions?.supportsAction &&
    !channelPlugin.actions.supportsAction({ action })
  ) {
    throw new Error(`Message action ${action} not supported for channel ${channel}.`);
  }
  // Some adapters delegate buffers but send public URLs locally. Resolve the
  // primary source before delegation decides who selects the account and prefix.
  if (action === "send" && actionParams.buffer != null) {
    applySendMediaPrecedence(actionParams);
  }
  const delegatesActionToGateway =
    Boolean(threadDirectoryGateway) ||
    (Boolean(input.gateway) &&
      (action !== "send" || !requiresCoreMessageDelivery(input)) &&
      channelPlugin.actions?.resolveExecutionMode?.({ action, args: actionParams }) === "gateway");
  const gatewaySelectsAccount =
    delegatesActionToGateway &&
    !dryRun &&
    directOperator &&
    (action === "send" || isBoundThreadControl(action));
  const postingRestrictions =
    channel === "telegram" && (action === "send" || action === "poll" || action === "sticker")
      ? input.telegramPostingRestrictions
      : undefined;
  let preparedThreadTarget = input.preparedThreadTarget;
  if (preparedThreadTarget && actionParams.to !== preparedThreadTarget.to) {
    throw invalidMessageActionTargetError("The recipient changed after thread selection.");
  }
  if (!preparedThreadTarget && !accountId && agentId && !gatewaySelectsAccount) {
    const binding = await prepareMessageAgentBinding({
      cfg,
      agentId,
      channel,
      action,
      normalized,
      plugin: channelPlugin,
      deferTarget: Boolean(
        input.messageActionAuthorization?.scheduled && isScheduledMessageWriteAction(action),
      ),
      telegramPostingRestrictions: postingRestrictions,
      assertCurrent: input.messageActionAuthorization?.scheduled
        ? captureMessageDeliveryAuthority(input)
        : input.assertDirectAdapterHandoff,
      signal: input.abortSignal,
    });
    accountId = binding.accountId;
    preparedThreadTarget = binding.preparedThreadTarget;
  }
  if (
    !accountId &&
    action === "send" &&
    !delegatesActionToGateway &&
    (channelPlugin.outbound?.deliveryMode !== "gateway" || input.gatewayOwnedDelivery === true)
  ) {
    accountId = resolveChannelDefaultAccountId({ plugin: channelPlugin, cfg });
  }
  let telegramPostingRestrictions: PreparedMessageRoute["telegramPostingRestrictions"];
  if (postingRestrictions?.length) {
    accountId ??= resolveChannelDefaultAccountId({ plugin: channelPlugin, cfg });
    const sender = normalizeAccountId(accountId);
    telegramPostingRestrictions = postingRestrictions.filter((rule) => rule.accountId === sender);
    if (preparedThreadTarget) {
      assertTelegramPostingAllowed(
        {
          accountId,
          args: actionParams,
          plugin: channelPlugin,
          toolContext: input.toolContext,
          telegramPostingRestrictions,
        },
        preparedThreadTarget,
      );
    }
  }
  if (
    dryRun &&
    (isCliThreadAction(input.cliThreadAction ?? action) ||
      action === "topic-create" ||
      (action === "reply" && channelPlugin.threading?.operations?.reply?.action === "reply"))
  ) {
    if (!threadDirectoryGateway && action !== "send" && !channelPlugin.actions?.handleAction) {
      throw new Error(`Message action ${action} not supported for channel ${channel}.`);
    }
    accountId ??= resolveChannelDefaultAccountId({ plugin: channelPlugin, cfg });
    const { actions: available } = await resolveAccountMessageActions(
      channelPlugin,
      {
        cfg,
        accountId,
        channel,
        agentId,
        currentChannelId: input.toolContext?.currentChannelId,
        currentThreadTs: input.toolContext?.currentThreadTs,
        chatType: input.toolContext?.currentChatType,
        currentMessageId: input.toolContext?.currentMessageId,
        sessionKey: input.sessionKey,
        sessionId: input.sessionId,
        requesterSenderId: input.requesterSenderId,
        senderIsOwner: input.senderIsOwner,
      },
      directOperator ? { includeThreadDirectory: Boolean(threadDirectoryGateway) } : undefined,
    );
    if (!available.includes(action)) {
      throw new Error(
        `Message action ${action} is unavailable on this ${channel} account. Check channels capabilities.`,
      );
    }
  }
  if (accountId) {
    actionParams.accountId = accountId;
  }
  const currentProvider = input.toolContext?.currentChannelProvider;
  if (currentProvider && currentProvider !== channel) {
    enforceCrossContextPolicy({
      channel,
      action,
      args: actionParams,
      toolContext: input.toolContext,
      cfg,
      agentId,
    });
  }
  // Every Gateway send re-enters the runner with the selected account.
  // Native controls only get that lookup when preparing a thread recipient.
  const gatewayBindsRecipient = Boolean(
    gatewaySelectsAccount &&
    !accountId &&
    agentId &&
    (action === "send" || normalized.threadRecipient),
  );
  const defersExternalTargetResolution =
    gatewayBindsRecipient ||
    (delegatesActionToGateway &&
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
      }));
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
    preparedThreadTarget,
    threadRecipient: normalized.threadRecipient,
    scopedThreadId: normalized.scopedThreadId,
    channel,
    channelPlugin,
    telegramPostingRestrictions,
    accountId,
    dryRun,
    threadDirectoryGateway,
    gatewaySelectsAccount,
    defersExternalTargetResolution,
    assertReadAuthorityCurrent,
    assertTargetAuthorityCurrent,
  };
}

function telegramPostingDenied(accountId?: string | null) {
  return new MessageActionDeniedError(
    `This scheduled run cannot post to this destination through Telegram account "${accountId}". Choose a chat or topic bound to this agent, its own bot, or a shared bot.`,
    "message_account_mismatch",
    "message-account:scheduled-telegram",
  );
}

function assertTelegramPostingAllowed(
  params: {
    args: Record<string, unknown>;
    accountId?: string | null;
    toolContext?: ChannelThreadingToolContext;
    plugin?: ChannelPlugin;
    telegramPostingRestrictions?: PreparedMessageRoute["telegramPostingRestrictions"];
  },
  resolvedTarget?: ResolvedMessagingTarget,
) {
  const restrictions = params.telegramPostingRestrictions;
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
      throw telegramPostingDenied(params.accountId);
    }
  }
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
  directoryAccountId?: string;
  lookupRestrictions?: PreparedMessageRoute["telegramPostingRestrictions"];
  threadRecipient?: PreparedMessageRoute["threadRecipient"];
  telegramPostingRestrictions?: PreparedMessageRoute["telegramPostingRestrictions"];
  plugin?: ChannelPlugin;
}): Promise<ResolvedMessagingTarget | undefined> {
  let resolvedTarget: ResolvedMessagingTarget | undefined;
  const restrictions = params.telegramPostingRestrictions;
  if (!params.deferExternalTargetResolution && !restrictions?.some((rule) => !rule.conversations)) {
    // A numeric parent can select a different bot after local thread resolution.
    // Guard account-backed reads here and check the selected sender separately.
    const directoryAccountId = params.directoryAccountId ?? params.accountId ?? undefined;
    const assertAccountLookup = (plugin: ChannelPlugin) => {
      if (params.channel !== "telegram" || !params.lookupRestrictions?.length) {
        return;
      }
      const sender = normalizeAccountId(
        directoryAccountId ?? resolveChannelDefaultAccountId({ plugin, cfg: params.cfg }),
      );
      if (
        params.lookupRestrictions.some((rule) => rule.accountId === sender && !rule.conversations)
      ) {
        throw telegramPostingDenied(sender);
      }
    };
    for (const key of ["to", "channelId"] as const) {
      const input = normalizeOptionalString(params.args[key]);
      if (!input) {
        continue;
      }
      const resolved = await resolveChannelTarget({
        cfg: params.cfg,
        channel: params.channel,
        input,
        accountId: directoryAccountId,
        assertAccountLookup,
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

  // A second normalization at the Gateway must see the resolved recipient.
  if (
    resolvedTarget &&
    (params.threadRecipient ||
      restrictions?.length ||
      resolveActionThreadTarget(params.action, params.plugin?.threading).mode === "explicit")
  ) {
    params.args.target = resolvedTarget.to;
  }

  if (resolvedTarget && params.threadRecipient?.selectAfterLookup) {
    applyMessageThreadId(
      params.args,
      params.threadRecipient.selectAfterLookup(resolvedTarget.to),
      params.threadRecipient.delivery,
      params.plugin,
    );
  }
  if (resolvedTarget && params.threadRecipient?.inherit) {
    const { toolContext, nativeTarget } = params.threadRecipient;
    resolveAndApplyOutboundThreadId(params.args, {
      cfg: params.cfg,
      accountId: params.accountId,
      to: nativeTarget ?? resolvedTarget.to,
      toolContext,
      autoThreadPlugin: params.plugin,
      delivery: params.threadRecipient.delivery,
    });
  }

  assertTelegramPostingAllowed(params, resolvedTarget);
  enforceCrossContextPolicy({
    channel: params.channel,
    plugin: params.plugin,
    action: params.action,
    args: params.args,
    toolContext: params.toolContext,
    cfg: params.cfg,
    agentId: params.agentId,
  });
  return resolvedTarget;
}
