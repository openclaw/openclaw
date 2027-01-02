import {
  normalizeAccountId,
  resolveMergedAccountConfig,
} from "openclaw/plugin-sdk/account-resolution";
import { normalizeChannelDmPolicy } from "openclaw/plugin-sdk/channel-config-helpers";
import {
  defineStableChannelIngressIdentity,
  type ChannelIngressContextBinding,
  type ChannelIngressIdentitySubjectInput,
  type ResolveChannelMessageIngressParams,
} from "openclaw/plugin-sdk/channel-ingress-runtime";
import {
  type GroupToolPolicyConfig,
  resolveChannelGroups,
  resolveChannelGroupToolsPolicy,
} from "openclaw/plugin-sdk/channel-policy";
import { evaluateSupplementalContextVisibility } from "openclaw/plugin-sdk/context-visibility-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/core";
import { normalizeOptionalLowercaseString } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { ChannelGroupContext } from "../runtime-api.js";
import { resolveFeishuAccount } from "./accounts.js";
import { getFeishuRuntime } from "./runtime.js";
import { resolveFeishuSessionConversation } from "./session-conversation.js";
import { detectIdType, normalizeFeishuTarget } from "./targets.js";
import type { FeishuConfig } from "./types.js";

type FeishuGroupPolicy = "open" | "allowlist" | "disabled" | "allowall";
type NormalizedFeishuGroupPolicy = Exclude<FeishuGroupPolicy, "allowall">;

const FEISHU_PROVIDER_PREFIX_RE = /^(feishu|lark):/i;
const FEISHU_TYPED_PREFIX_RE = /^(chat|group|channel|user|dm|open_id):/i;
const FEISHU_ID_KIND = "plugin:feishu-id" as const;
const feishuIngressIdentity = defineStableChannelIngressIdentity({
  key: "feishu-id",
  authentication: "verified",
  normalize: normalizeFeishuAllowEntry,
  sensitivity: "pii",
  aliases: [
    {
      key: "feishu-alt-id",
      kind: FEISHU_ID_KIND,
      normalizeEntry: normalizeFeishuAllowEntry,
      normalizeSubject: normalizeFeishuAllowEntry,
      sensitivity: "pii",
    },
  ],
  isWildcardEntry: (entry) => normalizeFeishuAllowEntry(entry) === "*",
  resolveEntryId: ({ entryIndex }) => `feishu-entry-${entryIndex + 1}`,
});

export function normalizeFeishuAllowEntry(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    return "";
  }
  if (trimmed === "*") {
    return "*";
  }

  let withoutProviderPrefix = trimmed;
  while (FEISHU_PROVIDER_PREFIX_RE.test(withoutProviderPrefix)) {
    withoutProviderPrefix = withoutProviderPrefix.replace(FEISHU_PROVIDER_PREFIX_RE, "").trim();
  }
  if (withoutProviderPrefix === "*") {
    return "*";
  }
  const lowered = normalizeOptionalLowercaseString(withoutProviderPrefix) ?? "";
  if (!lowered) {
    return "";
  }
  const prefixed = lowered.match(FEISHU_TYPED_PREFIX_RE);
  if (prefixed?.[1]) {
    const kind = ["chat", "group", "channel"].includes(prefixed[1]) ? "chat" : "user";
    const value = withoutProviderPrefix.slice(prefixed[0].length).trim();
    return value === "*" ? "*" : value ? `${kind}:${value}` : "";
  }

  const detectedType = detectIdType(withoutProviderPrefix);
  if (detectedType === "chat_id") {
    return `chat:${withoutProviderPrefix}`;
  }
  if (detectedType === "open_id" || detectedType === "user_id") {
    return `user:${withoutProviderPrefix}`;
  }

  return "";
}

function normalizeFeishuGroupPolicy(policy: FeishuGroupPolicy): NormalizedFeishuGroupPolicy {
  return policy === "allowall" ? "open" : policy;
}

function createFeishuIngressSubject(params: {
  primaryId?: string | null;
  alternateIds?: Array<string | null | undefined>;
}): ChannelIngressIdentitySubjectInput {
  const ids = [params.primaryId, ...(params.alternateIds ?? [])]
    .map((value) => value?.trim())
    .filter((value): value is string => Boolean(value));
  return {
    stableId: ids[0],
    ...(!params.primaryId?.trim() && {
      authentication: { "feishu-id": "asserted" as const, "feishu-alt-id": "asserted" as const },
    }),
    aliases: {
      "feishu-alt-id": ids[1],
    },
  };
}

function createFeishuIngressResolver(params: {
  cfg?: OpenClawConfig;
  accountId?: string | null;
  readAllowFromStore?: ResolveChannelMessageIngressParams["readStoreAllowFrom"];
}) {
  return getFeishuRuntime().channel.inbound.ingress.createResolver({
    channelId: "feishu",
    accountId: normalizeAccountId(params.accountId) ?? "default",
    identity: feishuIngressIdentity,
    cfg: params.cfg,
    ...(params.readAllowFromStore ? { readStoreAllowFrom: params.readAllowFromStore } : {}),
  });
}

export async function resolveFeishuDmIngressAccess(params: {
  cfg: OpenClawConfig;
  accountId?: string | null;
  dmPolicy?: string | null;
  allowFrom?: Array<string | number> | null;
  readAllowFromStore?: () => Promise<Array<string | number>>;
  senderOpenId: string;
  senderUserId?: string | null;
  conversationId: string;
  mayPair: boolean;
  command?: { hasControlCommand: boolean };
  contextBinding?: ChannelIngressContextBinding;
}) {
  return await createFeishuIngressResolver(params).message({
    subject: createFeishuIngressSubject({
      primaryId: params.senderOpenId,
      alternateIds: [params.senderUserId],
    }),
    conversation: {
      kind: "direct",
      id: params.conversationId,
    },
    ...(params.contextBinding ? { contextBinding: params.contextBinding } : {}),
    event: {
      mayPair: params.mayPair,
    },
    dmPolicy: normalizeChannelDmPolicy(params.dmPolicy ?? undefined) ?? "pairing",
    groupPolicy: "disabled",
    allowFrom: params.allowFrom ?? [],
    ...(params.command ? { command: params.command } : {}),
  });
}

export async function resolveFeishuGroupConversationIngressAccess(params: {
  cfg: OpenClawConfig;
  accountId?: string | null;
  chatId: string;
  groupPolicy: FeishuGroupPolicy;
  groupAllowFrom?: Array<string | number> | null;
  groupExplicitlyConfigured?: boolean;
}) {
  const groupPolicy = normalizeFeishuGroupPolicy(params.groupPolicy);
  const groupAllowFrom =
    groupPolicy === "allowlist" && params.groupExplicitlyConfigured
      ? [...(params.groupAllowFrom ?? []), params.chatId]
      : (params.groupAllowFrom ?? []);
  return await createFeishuIngressResolver(params).message({
    subject: createFeishuIngressSubject({
      primaryId: params.chatId,
    }),
    conversation: {
      kind: "group",
      id: params.chatId,
    },
    dmPolicy: "disabled",
    groupPolicy,
    groupAllowFrom,
  });
}

export async function resolveFeishuGroupSenderActivationIngressAccess(params: {
  cfg: OpenClawConfig;
  accountId?: string | null;
  chatId: string;
  allowFrom?: Array<string | number> | null;
  senderOpenId: string;
  senderUserId?: string | null;
  requireMention: boolean;
  mentionedBot: boolean;
  command?: { hasControlCommand: boolean };
  contextBinding?: ChannelIngressContextBinding;
  parentId?: string;
  threadId?: string;
}) {
  const groupAllowFrom = params.allowFrom ?? [];
  return await createFeishuIngressResolver(params).message({
    subject: createFeishuIngressSubject({
      primaryId: params.senderOpenId,
      alternateIds: [params.senderUserId],
    }),
    conversation: {
      kind: "group",
      id: params.chatId,
      parentId: params.parentId,
      threadId: params.threadId,
    },
    ...(params.contextBinding ? { contextBinding: params.contextBinding } : {}),
    dmPolicy: "disabled",
    groupPolicy: groupAllowFrom.length > 0 ? "allowlist" : "open",
    groupAllowFrom,
    mentionFacts: {
      canDetectMention: true,
      wasMentioned: params.mentionedBot,
    },
    policy: {
      activation: {
        requireMention: params.requireMention,
        allowTextCommands: false,
      },
    },
    ...(params.command ? { command: params.command } : {}),
  });
}

function resolveFeishuExplicitGroupConfigKey(params: {
  cfg?: Pick<FeishuConfig, "groups">;
  groupId?: string | null;
}): string | undefined {
  const groups = params.cfg?.groups ?? {};
  const groupId = params.groupId?.trim();
  if (!groupId || groupId === "*") {
    return undefined;
  }
  if (Object.hasOwn(groups, groupId)) {
    return groupId;
  }
  const lowered = normalizeOptionalLowercaseString(groupId) ?? "";
  return Object.keys(groups).find(
    (key) => key !== "*" && normalizeOptionalLowercaseString(key) === lowered,
  );
}

export function resolveFeishuGroupConfig(params: {
  cfg?: Pick<FeishuConfig, "groups">;
  groupId?: string | null;
}) {
  if (!params.groupId?.trim()) {
    return undefined;
  }
  const groups = params.cfg?.groups ?? {};
  const key = resolveFeishuExplicitGroupConfigKey(params);
  return key ? groups[key] : groups["*"];
}

export function hasExplicitFeishuGroupConfig(params: {
  cfg?: FeishuConfig;
  groupId?: string | null;
}): boolean {
  return resolveFeishuExplicitGroupConfigKey(params) !== undefined;
}

function hasFeishuGroupToolLists(
  tools: GroupToolPolicyConfig | undefined,
): tools is GroupToolPolicyConfig {
  return Array.isArray(tools?.allow) || Array.isArray(tools?.deny);
}

export function resolveFeishuGroupToolPolicy(params: ChannelGroupContext) {
  const groupId = params.groupId?.trim();
  if (!groupId) {
    return undefined;
  }
  const rootCfg = params.cfg.channels?.feishu;
  const accountId = resolveFeishuAccount(params).accountId;
  const groups = resolveChannelGroups(params.cfg, "feishu", accountId);
  const accountOverride = groups !== rootCfg?.groups;
  const conversation = resolveFeishuSessionConversation({ kind: "group", rawId: groupId });
  const groupIds = [
    ...new Set([
      groupId,
      conversation?.id ?? groupId,
      ...(conversation?.parentConversationCandidates ?? []),
    ]),
  ];
  const accountCfg = { groups };
  const explicitGroupId = accountOverride
    ? groupIds.find((id) => resolveFeishuExplicitGroupConfigKey({ cfg: accountCfg, groupId: id }))
    : undefined;
  if (accountOverride) {
    const tools = resolveFeishuGroupConfig({
      cfg: accountCfg,
      groupId: explicitGroupId ?? groupId,
    })?.tools;
    if (hasFeishuGroupToolLists(tools)) {
      return tools;
    }
  }
  for (const candidate of groupIds) {
    const tools = resolveFeishuGroupConfig({ cfg: rootCfg, groupId: candidate })?.tools;
    if (hasFeishuGroupToolLists(tools)) {
      return tools;
    }
  }
  if (!accountOverride) {
    return undefined;
  }
  const tools = resolveChannelGroupToolsPolicy({
    ...params,
    channel: "feishu",
    accountId,
    groupId,
    groupIdCandidates: groupIds.slice(1),
  });
  if (hasFeishuGroupToolLists(tools)) {
    return tools;
  }
  return explicitGroupId ? { allow: [] } : undefined;
}

export function resolveFeishuGroupSystemPrompt(
  params: ChannelGroupContext & { chatType: string },
): string | undefined {
  const { chatType, groupChannel, groupId } = params;
  if (chatType !== "group") {
    return undefined;
  }
  const match = {
    cfg: resolveFeishuAccount(params).config,
    groupId: normalizeFeishuTarget(groupId ?? ""),
  };
  return groupChannel || hasExplicitFeishuGroupConfig(match)
    ? resolveFeishuGroupConfig(match)?.systemPrompt
    : undefined;
}

export function resolveFeishuReplyPolicy(params: {
  cfg: OpenClawConfig;
  accountId?: string | null;
  groupId?: string | null;
  groupPolicy?: "open" | "allowlist" | "disabled" | "allowall";
}): { requireMention: boolean } {
  const feishuCfg = params.cfg.channels?.feishu;
  const resolvedCfg = resolveMergedAccountConfig<FeishuConfig>({
    channelConfig: feishuCfg,
    accounts: feishuCfg?.accounts as Record<string, Partial<FeishuConfig>> | undefined,
    accountId: normalizeAccountId(params.accountId),
    normalizeAccountId,
    omitKeys: ["defaultAccount"],
  });
  const groupRequireMention = resolveFeishuGroupConfig({
    cfg: resolvedCfg,
    groupId: params.groupId,
  })?.requireMention;

  return {
    requireMention:
      groupRequireMention ?? resolvedCfg.requireMention ?? params.groupPolicy !== "open",
  };
}

export async function shouldIncludeFetchedGroupContextMessage(params: {
  cfg: OpenClawConfig;
  accountId: string;
  chatId: string;
  isGroup: boolean;
  allowFrom: Array<string | number>;
  mode: "all" | "allowlist" | "allowlist_quote";
  kind: "quote" | "thread" | "history";
  senderId?: string;
  senderType?: string;
}): Promise<boolean> {
  let senderAllowed =
    !params.isGroup || params.allowFrom.length === 0 || params.senderType === "app";
  const senderId = params.senderId?.trim();
  if (!senderAllowed && senderId) {
    const access = await resolveFeishuGroupSenderActivationIngressAccess({
      cfg: params.cfg,
      accountId: params.accountId,
      chatId: params.chatId,
      allowFrom: params.allowFrom,
      senderOpenId: senderId,
      senderUserId: senderId,
      requireMention: false,
      mentionedBot: true,
    });
    senderAllowed = access.senderAccess.decision === "allow";
  }
  return evaluateSupplementalContextVisibility({
    mode: params.mode,
    kind: params.kind,
    senderAllowed,
  }).include;
}
