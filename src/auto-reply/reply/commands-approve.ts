import { expectDefined } from "@openclaw/normalization-core";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { readConversationBindingRouteFacts } from "../../channels/conversation-binding-route-facts.js";
import {
  getChannelPlugin,
  resolveChannelApprovalCapability,
} from "../../channels/plugins/index.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { logVerbose } from "../../globals.js";
import { canChannelEnforcePluginReviewerPolicy } from "../../infra/approval-channel-policy-support.js";
import { isApprovalNotFoundError } from "../../infra/approval-errors.js";
import {
  isPendingSystemAgentApprovalOverGateway,
  resolveApprovalOverGateway,
} from "../../infra/approval-gateway-resolver.js";
import type { ChannelApprovalKind } from "../../infra/approval-types.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { LOGIN_REVIEW_REQUIRED } from "../../infra/exec-approvals-core.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { isImplicitSameChatApprovalAuthorization } from "../../plugin-sdk/approval-auth-helpers.js";
import {
  INTERNAL_MESSAGE_CHANNEL,
  isInternalNonDeliveryChannel,
  normalizeMessageChannel,
} from "../../utils/message-channel.js";
import { resolveChannelAccountId } from "./channel-context.js";
import { commandReply, requireGatewayClientScope } from "./command-gates.js";
import type { CommandHandler } from "./commands-types.js";

type ApprovalCommandAuthorization = {
  authorized: boolean;
  reason?: string;
  explicit: boolean;
};

async function resolveApprovalCommandAuthorization(params: {
  cfg: OpenClawConfig;
  channel?: string | null;
  accountId?: string | null;
  senderId?: string | null;
  conversationId?: string;
  kind: ChannelApprovalKind;
}): Promise<ApprovalCommandAuthorization> {
  const channel = normalizeMessageChannel(params.channel);
  if (!channel) {
    return { authorized: true, explicit: false };
  }
  const approvalCapability = resolveChannelApprovalCapability(getChannelPlugin(channel));
  if (
    params.kind === "plugin" &&
    !canChannelEnforcePluginReviewerPolicy(params.cfg, channel, approvalCapability)
  ) {
    return {
      authorized: false,
      explicit: true,
      reason: `Plugin approvals on ${channel} require an updated channel plugin for the configured reviewer policy.`,
    };
  }
  const authorize =
    approvalCapability?.authorizeActorActionAsync ?? approvalCapability?.authorizeActorAction;
  const resolved = await authorize?.({
    cfg: params.cfg,
    accountId: params.accountId,
    senderId: params.senderId,
    conversationId: params.conversationId,
    action: "approve",
    approvalKind: params.kind,
  });
  if (!resolved) {
    return { authorized: true, explicit: false };
  }
  const implicitSameChatAuthorization = isImplicitSameChatApprovalAuthorization(resolved);
  const availability = await (
    approvalCapability?.getActionAvailabilityStateAsync ??
    approvalCapability?.getActionAvailabilityState
  )?.({
    cfg: params.cfg,
    accountId: params.accountId,
    action: "approve",
    approvalKind: params.kind,
  });
  return {
    authorized: resolved.authorized,
    reason: resolved.reason,
    explicit: resolved.authorized
      ? !implicitSameChatAuthorization && availability?.kind !== "disabled"
      : true,
  };
}

const log = createSubsystemLogger("auto-reply/commands-approve");

const COMMAND_REGEX = /^\/?approve(?:\s|$)/i;
const FOREIGN_COMMAND_MENTION_REGEX = /^\/approve@([^\s]+)(?:\s|$)/i;

const DECISION_ALIASES = new Map<string, "allow-once" | "allow-always" | "deny">([
  ["allow", "allow-once"],
  ["once", "allow-once"],
  ["allow-once", "allow-once"],
  ["allowonce", "allow-once"],
  ["always", "allow-always"],
  ["allow-always", "allow-always"],
  ["allowalways", "allow-always"],
  ["deny", "deny"],
  ["reject", "deny"],
  ["block", "deny"],
]);

type ParsedApproveCommand =
  | {
      ok: true;
      id: string;
      reviewedLogin: boolean;
      decision: "allow-once" | "allow-always" | "deny";
    }
  | { ok: false; error: string };

const APPROVE_USAGE_TEXT =
  "Usage: /approve <id> <decision> (see the pending approval message for available decisions)";

function parseApproveCommand(raw: string): ParsedApproveCommand | null {
  const trimmed = raw.trim();
  if (FOREIGN_COMMAND_MENTION_REGEX.test(trimmed)) {
    return { ok: false, error: "❌ This /approve command targets a different Telegram bot." };
  }
  const commandMatch = trimmed.match(COMMAND_REGEX);
  if (!commandMatch) {
    return null;
  }
  const rest = trimmed.slice(commandMatch[0].length).trim();
  const tokens = rest.split(/\s+/);
  const reviewedLogin = tokens[0] === "--reviewed-login";
  if (reviewedLogin) {
    tokens.shift();
  }
  if (tokens.length < 2 || (reviewedLogin && tokens.length !== 2)) {
    return { ok: false, error: APPROVE_USAGE_TEXT };
  }

  const first = normalizeLowercaseStringOrEmpty(tokens[0]);
  const second = normalizeLowercaseStringOrEmpty(tokens[1]);

  const firstDecision = reviewedLogin ? undefined : DECISION_ALIASES.get(first);
  const decision = firstDecision ?? DECISION_ALIASES.get(second);
  if (decision) {
    return {
      ok: true,
      reviewedLogin,
      decision,
      id: firstDecision ? tokens.slice(1).join(" ") : expectDefined(tokens[0], "tokens entry at 0"),
    };
  }
  return { ok: false, error: APPROVE_USAGE_TEXT };
}

type ApproveCommandParams = Pick<Parameters<CommandHandler>[0], "cfg" | "command" | "ctx">;

type ApproveCommandBehavior =
  | { kind: "allow" }
  | { kind: "ignore" }
  | { kind: "reply"; text: string };

export async function handleApproveCommandFromContext(
  params: ApproveCommandParams,
  allowTextCommands: boolean,
) {
  if (!allowTextCommands) {
    return null;
  }
  const normalized = params.command.commandBodyNormalized;
  const parsed = parseApproveCommand(normalized);
  if (!parsed) {
    return null;
  }
  if (!parsed.ok) {
    return commandReply(parsed.error);
  }

  const effectiveAccountId = resolveChannelAccountId(params);
  const conversationId =
    readConversationBindingRouteFacts(params.ctx)?.conversation.conversationId ??
    params.ctx.OriginatingTo ??
    params.ctx.NativeChannelId ??
    params.command.to;
  const approvalCapability = resolveChannelApprovalCapability(
    getChannelPlugin(params.command.channel),
  );
  const pluginReviewerSenderId =
    approvalCapability?.resolveReviewerSenderId?.({
      cfg: params.cfg,
      accountId: effectiveAccountId,
      senderId: params.command.senderId,
      spaceId: params.ctx.GroupSpace,
    }) ?? params.command.senderId;
  const approvalKinds = ["exec", "plugin", "system-agent"] as const;
  const authorize = (kind: ChannelApprovalKind) =>
    resolveApprovalCommandAuthorization({
      cfg: params.cfg,
      channel: params.command.channel,
      accountId: effectiveAccountId,
      senderId: kind === "plugin" ? pluginReviewerSenderId : params.command.senderId,
      conversationId,
      kind,
    });
  const [exec, plugin, systemAgent] = await Promise.all([
    authorize("exec"),
    authorize("plugin"),
    authorize("system-agent"),
  ]);
  const authorizations: Record<(typeof approvalKinds)[number], ApprovalCommandAuthorization> = {
    exec,
    plugin,
    "system-agent": systemAgent,
  };
  const hasExplicitApprovalAuthorization = Object.values(authorizations).some(
    (authorization) => authorization.explicit && authorization.authorized,
  );
  if (!params.command.isAuthorizedSender && !hasExplicitApprovalAuthorization) {
    logVerbose(
      `Ignoring /approve from unauthorized sender: ${params.command.senderId || "<unknown>"}`,
    );
    return { shouldContinue: false };
  }

  const missingScope = requireGatewayClientScope(params, {
    label: "/approve",
    allowedScopes: ["operator.approvals", "operator.admin"],
    missingText: "❌ /approve requires operator.approvals for gateway clients.",
  });
  if (missingScope) {
    return missingScope;
  }

  const normalizedChannel = normalizeMessageChannel(params.command.channel);
  const isExternalChannelSender =
    normalizedChannel !== undefined &&
    normalizedChannel !== INTERNAL_MESSAGE_CHANNEL &&
    !isInternalNonDeliveryChannel(normalizedChannel) &&
    !Array.isArray(params.ctx.GatewayClientScopes);
  const hasChannelApprovalAuth = Boolean(
    approvalCapability?.authorizeActorActionAsync || approvalCapability?.authorizeActorAction,
  );
  // Channels with reviewer custody let the Gateway judge the actor; elsewhere a
  // chat channel sender needs the admitted command owner, and Gateway clients
  // remain authorized by their operator scopes.
  const channelNeedsOwner = isExternalChannelSender && !hasChannelApprovalAuth;
  const systemAgentNeedsOwner = !hasChannelApprovalAuth;
  const commandBehaviors = new Map<ChannelApprovalKind, ApproveCommandBehavior | undefined>();
  for (const approvalKind of approvalKinds) {
    commandBehaviors.set(
      approvalKind,
      approvalCapability?.resolveApproveCommandBehavior?.({
        cfg: params.cfg,
        accountId: effectiveAccountId,
        senderId: params.command.senderId,
        approvalKind,
      }),
    );
  }
  const blockedCommandResult = (): Awaited<ReturnType<CommandHandler>> => {
    const replyBehavior = Array.from(commandBehaviors.values()).find(
      (behavior) => behavior?.kind === "reply",
    );
    if (replyBehavior?.kind === "reply") {
      return commandReply(replyBehavior.text);
    }
    if (Array.from(commandBehaviors.values()).some((behavior) => behavior?.kind === "ignore")) {
      return { shouldContinue: false };
    }
    return channelRefusedForOwner || systemAgentRefusedForOwner ? ownerOnlyResult : null;
  };

  const resolvedBy = `${params.command.channel}:${params.command.senderId ?? "unknown"}`;
  const callApprovalMethod = async (approvalKind: ChannelApprovalKind): Promise<void> => {
    // Carry chat identity into Gateway custody admission, including fallback channels.
    const reviewer =
      hasChannelApprovalAuth ||
      isExternalChannelSender ||
      (approvalKind === "system-agent" && !Array.isArray(params.ctx.GatewayClientScopes))
        ? {
            channel: params.command.channel,
            accountId: effectiveAccountId,
            senderId: approvalKind === "plugin" ? pluginReviewerSenderId : params.command.senderId,
            conversationId,
          }
        : {};
    const clientDisplayName = `Chat approval (${resolvedBy})`;
    if (approvalKind === "system-agent") {
      const isSystemAgentApproval = await isPendingSystemAgentApprovalOverGateway({
        cfg: params.cfg,
        approvalId: parsed.id,
        clientDisplayName,
      });
      if (!isSystemAgentApproval) {
        throw new Error("unknown or expired approval id");
      }
    }
    const request = {
      cfg: params.cfg,
      approvalId: parsed.id,
      decision: parsed.decision,
      ...(parsed.reviewedLogin && parsed.decision !== "deny" && approvalKind === "exec"
        ? { reviewedOperation: "dynamic-login" as const }
        : {}),
      ...reviewer,
      clientDisplayName,
    };
    await (approvalKind === "system-agent"
      ? resolveApprovalOverGateway({ ...request, approvalKind })
      : resolveApprovalOverGateway({ ...request, resolveMethod: approvalKind }));
  };

  const channelRefusedForOwner = channelNeedsOwner && !params.command.senderIsOwner;
  const systemAgentRefusedForOwner =
    systemAgentNeedsOwner &&
    !params.command.senderIsOwner &&
    authorizations["system-agent"].authorized;
  const ownerOnlyResult = commandReply(
    parsed.id.startsWith("system-agent:") || !channelRefusedForOwner
      ? "❌ Only the owner can approve OpenClaw changes in this chat."
      : "❌ Only the owner can approve requests in this chat. Ask an owner to review the pending request.",
  );
  const methods = approvalKinds.filter((approvalKind) => {
    if (channelRefusedForOwner || (parsed.reviewedLogin && approvalKind !== "exec")) {
      return false;
    }
    if (approvalKind === "system-agent" && systemAgentRefusedForOwner) {
      return false;
    }
    const behavior = commandBehaviors.get(approvalKind);
    return authorizations[approvalKind].authorized && (!behavior || behavior.kind === "allow");
  });
  if (methods.length === 0) {
    const blocked = blockedCommandResult();
    if (blocked) {
      return blocked;
    }
    return commandReply(
      Object.values(authorizations).find((authorization) => authorization.reason)?.reason ??
        "❌ You are not authorized to approve this request.",
    );
  }

  for (const [index, method] of methods.entries()) {
    try {
      await callApprovalMethod(method);
      break;
    } catch (error) {
      if (isApprovalNotFoundError(error)) {
        if (index < methods.length - 1) {
          continue;
        }
        const blocked = blockedCommandResult();
        if (blocked) {
          return blocked;
        }
        return commandReply(
          "That approval is no longer available. Check the request in the OpenClaw app.",
        );
      }
      if (method === "exec" && error instanceof Error && error.message === LOGIN_REVIEW_REQUIRED) {
        return commandReply(
          "This request is still pending. Review the full login startup warning in the approval message. To approve, use /approve --reviewed-login <id> <decision> or a supported approval view.",
        );
      }
      log.warn(`Approval submission failed: ${formatErrorMessage(error)}`);
      return commandReply(
        "⚠️ Couldn't confirm that approval. Check the request in the OpenClaw app before trying again.",
      );
    }
  }

  return commandReply(`✅ Approval ${parsed.decision} submitted for ${parsed.id}.`);
}
