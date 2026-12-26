import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  resolveEffectiveToolPolicy,
  resolveGroupToolPolicy,
  resolveInheritedToolPolicyForSession,
  resolveSubagentToolPolicyForSession,
} from "../../agents/agent-tools.policy.js";
import { sessionGroupConversationId } from "../../agents/requester-tool-policy.js";
import {
  isSubagentEnvelopeSession,
  resolveSubagentCapabilityStore,
} from "../../agents/subagents/spawn/subagent-capabilities.js";
import { withPreparedSessionCapabilityRead } from "../../agents/subagents/spawn/subagent-session-store.js";
import { isToolAllowedByPolicies } from "../../agents/tool-policy-match.js";
import { mergeAlsoAllowPolicy, resolveToolProfilePolicy } from "../../agents/tool-policy.js";
import { normalizeChatType } from "../../channels/chat-type.js";
import type { SessionEntry } from "../../config/sessions.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { PluginMetadataSnapshot } from "../../plugins/plugin-metadata-snapshot.types.js";
import {
  deliveryContextFromSession,
  sessionDeliveryChannel,
  sessionDeliveryOrigin,
} from "../../utils/delivery-context.read.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../../utils/message-channel.js";
import type { SourceReplyDeliveryMode } from "../get-reply-options.types.js";
import type { FinalizedMsgContext } from "../templating.js";
import { resolveVisibleRepliesPolicy } from "./dispatch-from-config.harness-defaults.js";
import { resolveOriginMessageProvider } from "./origin-routing.js";
import { resolveSourceReplyDeliveryMode } from "./source-reply-delivery-mode.js";

export async function resolveSessionStableReplyMode(params: {
  cfg: OpenClawConfig;
  ctx: FinalizedMsgContext;
  sessionEntry?: SessionEntry;
  sessionAgentId: string;
  sessionKey?: string;
  sessionStore?: Record<string, SessionEntry>;
  turnModelOverride?: string;
  metadataSnapshot?: PluginMetadataSnapshot;
}): Promise<SourceReplyDeliveryMode> {
  const { cfg, ctx, sessionEntry } = params;
  const chatType = normalizeChatType(ctx.ChatType) ?? normalizeChatType(sessionEntry?.chatType);
  const stableReplyContext = {
    CommandAuthorized: false,
    ChatType: chatType,
    Provider:
      normalizeOptionalString(ctx.Provider) ??
      sessionDeliveryOrigin(sessionEntry)?.provider ??
      INTERNAL_MESSAGE_CHANNEL,
    Surface: normalizeOptionalString(ctx.Surface) ?? sessionDeliveryChannel(sessionEntry),
    ExplicitDeliverRoute: ctx.ExplicitDeliverRoute,
  };
  const { harnessDefaultVisibleReplies } = await resolveVisibleRepliesPolicy({
    cfg,
    chatType,
    ctx,
    entry: sessionEntry,
    sessionAgentId: params.sessionAgentId,
    sessionKey: params.sessionKey,
    sessionStore: params.sessionStore,
    turnModelOverride: params.turnModelOverride,
    metadataSnapshot: params.metadataSnapshot,
  });
  const candidateMode = resolveSourceReplyDeliveryMode({
    cfg,
    ctx: stableReplyContext,
    defaultVisibleReplies: harnessDefaultVisibleReplies,
  });
  if (candidateMode !== "message_tool_only") {
    return candidateMode;
  }
  return (await withPreparedSessionCapabilityRead(() =>
    resolveStableMessageToolAvailability(params),
  ))
    ? candidateMode
    : "automatic";
}

export function resolveStableMessageToolAvailability(params: {
  cfg: OpenClawConfig;
  ctx: FinalizedMsgContext;
  sessionEntry?: SessionEntry;
  sessionAgentId: string;
  sessionKey?: string;
}): boolean {
  const { cfg, ctx, sessionEntry } = params;
  const groupPolicy = resolveGroupToolPolicy({
    config: cfg,
    sessionKey: params.sessionKey,
    messageProvider: resolveOriginMessageProvider({
      originatingChannel: ctx.OriginatingChannel ?? sessionDeliveryChannel(sessionEntry),
      provider:
        normalizeOptionalString(ctx.Provider ?? ctx.Surface) ??
        sessionDeliveryOrigin(sessionEntry)?.provider,
    }),
    conversationId: sessionGroupConversationId(params.sessionKey, sessionEntry) ?? ctx.ChatId,
    groupChannel:
      normalizeOptionalString(ctx.GroupChannel) ??
      normalizeOptionalString(ctx.GroupSubject) ??
      normalizeOptionalString(sessionEntry?.groupChannel) ??
      normalizeOptionalString(sessionEntry?.subject),
    groupSpace: normalizeOptionalString(ctx.GroupSpace),
    accountId: ctx.AccountId ?? deliveryContextFromSession(sessionEntry)?.accountId,
  });
  return resolveReplyMessageToolAvailability({
    ...params,
    groupPolicy,
    prefersMessageToolDelivery: true,
  });
}

export function resolveReplyMessageToolAvailability(params: {
  cfg: OpenClawConfig;
  sessionAgentId: string;
  sessionKey?: string;
  groupPolicy: ReturnType<typeof resolveGroupToolPolicy>;
  prefersMessageToolDelivery: boolean;
}): boolean {
  const { cfg, groupPolicy } = params;
  const {
    globalPolicy,
    globalProviderPolicy,
    agentPolicy,
    agentProviderPolicy,
    profile,
    providerProfile,
    profileAlsoAllow,
    providerProfileAlsoAllow,
  } = resolveEffectiveToolPolicy({
    config: cfg,
    sessionKey: params.sessionKey,
    agentId: params.sessionAgentId,
  });
  const profileAlsoAllowed = params.prefersMessageToolDelivery ? ["message"] : [];
  const resolveProfile = (profileId: string | undefined, alsoAllow?: string[]) =>
    mergeAlsoAllowPolicy(resolveToolProfilePolicy(profileId), [
      ...(alsoAllow ?? []),
      ...profileAlsoAllowed,
    ]);
  const profilePolicy = resolveProfile(profile, profileAlsoAllow);
  const providerProfilePolicy = resolveProfile(providerProfile, providerProfileAlsoAllow);
  const subagentStore = resolveSubagentCapabilityStore(params.sessionKey, { cfg });
  const subagentPolicy =
    params.sessionKey && isSubagentEnvelopeSession(params.sessionKey, { cfg, store: subagentStore })
      ? resolveSubagentToolPolicyForSession(cfg, params.sessionKey, { store: subagentStore })
      : undefined;
  const inheritedToolPolicy = resolveInheritedToolPolicyForSession(cfg, params.sessionKey, {
    store: subagentStore,
  });
  return isToolAllowedByPolicies("message", [
    profilePolicy,
    providerProfilePolicy,
    globalProviderPolicy,
    agentProviderPolicy,
    globalPolicy,
    agentPolicy,
    groupPolicy,
    subagentPolicy,
    inheritedToolPolicy,
  ]);
}
