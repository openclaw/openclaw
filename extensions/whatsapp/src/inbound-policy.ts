import { parseAccessGroupAllowFromEntry } from "openclaw/plugin-sdk/access-groups";
import type { ChannelIngressContextBinding } from "openclaw/plugin-sdk/channel-ingress-runtime";
import {
  resolveChannelGroupPolicy,
  resolveChannelGroupRequireMention,
} from "openclaw/plugin-sdk/channel-policy";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  resolveDefaultGroupPolicy,
  resolveOpenProviderRuntimeGroupPolicy,
} from "openclaw/plugin-sdk/runtime-group-policy";
import { normalizeE164 } from "openclaw/plugin-sdk/text-utility-runtime";
import { resolveWhatsAppAccount } from "./accounts.js";
import { getSelfIdentity, getSenderIdentity } from "./identity.js";
import { resolveWhatsAppGroupConversationId } from "./inbound/group-conversation.js";
import type { AdmittedWebInboundMessage } from "./inbound/types.js";
import { getWhatsAppRuntime } from "./runtime.js";
import { isSelfChatMode } from "./targets-runtime.js";

type ResolvedWhatsAppInboundPolicy = ReturnType<typeof resolveWhatsAppInboundPolicy>;

// Brazilian mobiles gained a ninth digit (+55, area code, 9, eight digits), but WhatsApp still
// identifies many older accounts by the eight-digit form. Mobile numbers began with 6-9 before
// the change and landlines never do, so dropping that 9 cannot match a different line.
const BRAZIL_NINTH_DIGIT_MOBILE_RE = /^\+55(\d{2})9([6-9]\d{7})$/;

export function normalizeWhatsAppIngressPhone(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  const e164 = normalizeE164(trimmed);
  const brazilMobile = BRAZIL_NINTH_DIGIT_MOBILE_RE.exec(e164);
  return brazilMobile ? `+55${brazilMobile[1]}${brazilMobile[2]}` : e164;
}

export function resolveWhatsAppInboundPolicy(params: {
  cfg: OpenClawConfig;
  accountId?: string | null;
  selfE164?: string | null;
}) {
  const account = resolveWhatsAppAccount({
    cfg: params.cfg,
    accountId: params.accountId,
  });
  const configuredAllowFrom = account.allowFrom ?? [];
  const dmPolicy = account.dmPolicy ?? "pairing";
  const dmAllowFrom =
    configuredAllowFrom.length > 0 ? configuredAllowFrom : params.selfE164 ? [params.selfE164] : [];
  const groupAllowFrom = account.groupAllowFrom?.length
    ? account.groupAllowFrom
    : configuredAllowFrom;
  const defaultGroupPolicy = resolveDefaultGroupPolicy(params.cfg);
  const { groupPolicy, providerMissingFallbackApplied } = resolveOpenProviderRuntimeGroupPolicy({
    providerConfigPresent: params.cfg.channels?.whatsapp !== undefined,
    groupPolicy: account.groupPolicy,
    defaultGroupPolicy,
  });
  const resolvedGroupCfg: OpenClawConfig = {
    channels: { whatsapp: { groupPolicy, groups: account.groups } },
  };
  const resolveConversationGroupSenderPolicy = (conversationId: string) => {
    const groupId = resolveWhatsAppGroupConversationId(conversationId);
    const scopedAllowFrom =
      account.groups?.[groupId]?.allowFrom ?? account.groups?.["*"]?.allowFrom;
    return {
      groupPolicy:
        groupPolicy !== "disabled" && scopedAllowFrom !== undefined
          ? ("allowlist" as const)
          : groupPolicy,
      groupAllowFrom: scopedAllowFrom ?? groupAllowFrom,
      hasScopedAllowFrom: scopedAllowFrom !== undefined,
      contextAllowFrom:
        scopedAllowFrom
          ?.flatMap((entry) => {
            const name = parseAccessGroupAllowFromEntry(entry);
            if (name === null) {
              return [entry];
            }
            const accessGroup = params.cfg.accessGroups?.[name];
            return accessGroup?.type === "message.senders"
              ? (accessGroup.members["*"] ?? []).concat(accessGroup.members.whatsapp ?? [])
              : [];
          })
          .map((entry) => entry.trim())
          .filter((entry) => entry.length > 0 && parseAccessGroupAllowFromEntry(entry) === null) ??
        groupAllowFrom,
    };
  };
  const isSamePhone = (value?: string | null) => value != null && value === params.selfE164;
  return {
    account,
    dmPolicy,
    groupPolicy,
    configuredAllowFrom,
    dmAllowFrom,
    groupAllowFrom,
    isSelfChat: account.selfChatMode ?? isSelfChatMode(params.selfE164, configuredAllowFrom),
    providerMissingFallbackApplied,
    isSamePhone,
    resolveConversationGroupSenderPolicy,
    resolveConversationGroupPolicy: (conversationId: string) =>
      resolveChannelGroupPolicy({
        cfg: resolvedGroupCfg,
        channel: "whatsapp",
        groupId: resolveWhatsAppGroupConversationId(conversationId),
        hasGroupAllowFrom:
          resolveConversationGroupSenderPolicy(conversationId).groupAllowFrom.length > 0,
      }),
    resolveConversationRequireMention: (conversationId: string) =>
      resolveChannelGroupRequireMention({
        cfg: resolvedGroupCfg,
        channel: "whatsapp",
        groupId: resolveWhatsAppGroupConversationId(conversationId),
      }),
  };
}

export async function resolveWhatsAppIngressAccess(params: {
  cfg: OpenClawConfig;
  policy: ResolvedWhatsAppInboundPolicy;
  isGroup: boolean;
  conversationId: string;
  senderId?: string | null;
  includeCommand?: boolean;
  contextBinding?: ChannelIngressContextBinding;
}) {
  const groupSenderPolicy = params.isGroup
    ? params.policy.resolveConversationGroupSenderPolicy(params.conversationId)
    : undefined;
  return await getWhatsAppRuntime().channel.inbound.ingress.resolveStable({
    channelId: "whatsapp",
    accountId: params.policy.account.accountId,
    identity: {
      key: "whatsapp-sender-phone",
      // Baileys reads the sender from WhatsApp's authenticated stanza metadata (Noise-pinned
      // linked-device session), never from message text or display names.
      authentication: "verified",
      normalize: normalizeWhatsAppIngressPhone,
      normalizeEntry: groupSenderPolicy?.hasScopedAllowFrom
        ? (entry) =>
            parseAccessGroupAllowFromEntry(entry) === null
              ? normalizeWhatsAppIngressPhone(entry)
              : null
        : normalizeWhatsAppIngressPhone,
      sensitivity: "pii",
      entryIdPrefix: "whatsapp-entry",
    },
    cfg: params.cfg,
    useDefaultPairingStore: true,
    subject: { stableId: params.senderId ?? "" },
    conversation: {
      kind: params.isGroup ? "group" : "direct",
      id: params.conversationId,
    },
    contextBinding: params.contextBinding,
    dmPolicy: params.policy.dmPolicy,
    groupPolicy: groupSenderPolicy?.groupPolicy ?? params.policy.groupPolicy,
    policy: {
      groupAllowFromFallbackToAllowFrom: false,
    },
    providerMissingFallbackApplied: params.policy.providerMissingFallbackApplied,
    // Keep implicit self access direct-only; groups reuse this list for command ownership.
    allowFrom:
      !params.isGroup &&
      params.policy.account.selfChatMode !== false &&
      params.senderId &&
      params.policy.isSamePhone(params.senderId)
        ? [...params.policy.dmAllowFrom, params.senderId]
        : params.policy.dmAllowFrom,
    groupAllowFrom: groupSenderPolicy?.groupAllowFrom ?? params.policy.groupAllowFrom,
    command: params.includeCommand === true ? {} : undefined,
  });
}

export async function resolveWhatsAppCommandAuthorized(params: {
  cfg: OpenClawConfig;
  msg: AdmittedWebInboundMessage;
  policy?: ResolvedWhatsAppInboundPolicy;
  authDir?: string;
}): Promise<boolean> {
  const self = getSelfIdentity(params.msg, params.authDir);
  const admission = params.msg.admission;
  const policy =
    params.policy ??
    resolveWhatsAppInboundPolicy({
      cfg: params.cfg,
      accountId: admission.accountId,
      selfE164: self.e164 ?? null,
    });
  const isGroup = admission.conversation.kind === "group";
  const sender = getSenderIdentity(params.msg, params.authDir);
  const dmSender = sender.e164 ?? admission.conversation.id;
  const groupSender = sender.e164 ?? "";
  if (!normalizeE164(isGroup ? groupSender : dmSender)) {
    return false;
  }

  const access = await resolveWhatsAppIngressAccess({
    cfg: params.cfg,
    policy,
    isGroup,
    conversationId: admission.conversation.id,
    senderId: isGroup ? groupSender : dmSender,
    includeCommand: true,
  });
  return access.commandAccess.authorized;
}
