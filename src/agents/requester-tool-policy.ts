import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeChatType } from "../channels/chat-type.js";
import { resolveLegacyConversationToolPolicy } from "../channels/inbound-event/legacy-tool-policy.js";
import { getLoadedChannelPlugin } from "../channels/plugins/index.js";
import { isChannelAccountRetired } from "../channels/tool-policy-account.js";
import { resolveSessionLimitSource } from "../config/sessions/session-entry-provenance.js";
import type { SessionConversationScope } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { normalizeAccountId } from "../routing/account-id.js";
import type { InputProvenance } from "../sessions/input-provenance.js";
import { normalizeInputProvenance } from "../sessions/input-provenance.js";
import {
  readSessionConversationScope,
  resolveSessionKeyConversationScope,
} from "../sessions/session-conversation-scope.js";
import { sessionDeliveryOrigin } from "../utils/delivery-context.read.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../utils/message-channel-constants.js";
import { normalizeMessageChannel } from "../utils/message-channel-core.js";
import {
  resolveGroupToolPolicy,
  resolveInheritedToolPolicyForSession,
  resolveSubagentToolPolicyForSession,
} from "./agent-tools.policy.js";
import { readPersonalCronGrant } from "./cron-creator-authority-context.js";
import {
  resolveDelegatedExecutionToolPolicy,
  type DelegatedToolPolicy,
} from "./delegated-tool-policy.js";
import { NO_REQUESTER_SENDER, type RequesterOrigin } from "./requester-origin.js";
import { pickSandboxToolPolicy } from "./sandbox-tool-policy.js";
import type { SandboxToolPolicy } from "./sandbox/types.js";
import type { ScheduledOwnerSender } from "./scheduled-tool-policy.js";
import { resolveSenderToolPolicy } from "./sender-tool-policy.js";
import {
  isSubagentEnvelopeSession,
  resolvePersistedSubagentToolPolicyEnvelope,
  resolveSessionCapabilityEntry,
  resolveSubagentCapabilityStore,
  type PersistedSubagentToolPolicyEnvelope,
  type PreparedSessionCapabilityEntry,
  type SessionCapabilityStore,
} from "./subagents/spawn/subagent-capabilities.js";
import {
  isUnpreparedSessionCapabilityRead,
  type SessionCapabilityEntry,
} from "./subagents/spawn/subagent-session-store.js";
import { intersectToolPolicies } from "./tool-policy-shared.js";
import { toolPolicyRestrictsTools } from "./tool-policy.js";

type RequesterToolPolicySource = "current-request" | "persisted-child";

type RequesterToolPolicyResolution = {
  delegated: boolean;
  requesterPolicySource: RequesterToolPolicySource;
  groupPolicy?: SandboxToolPolicy;
  senderPolicy?: SandboxToolPolicy;
  subagentPolicy?: SandboxToolPolicy;
  inheritedToolPolicy?: SandboxToolPolicy;
  inheritedToolPolicyForSpawn?: SandboxToolPolicy;
  delegatedToolPolicy?: DelegatedToolPolicy;
  inheritedToolPolicySource?: "sender";
};

type SenderPolicyMode = "always" | "when-sender-id" | "never";

export function isInternalOwnerRequester(params: {
  requesterOrigin?: RequesterOrigin;
  messageProvider?: string | null;
  messageChannel?: string | null;
  senderIsOwner?: boolean;
}): boolean {
  const requesterMessageProvider = normalizeMessageChannel(
    params.requesterOrigin
      ? params.requesterOrigin.messageProvider
      : (params.messageProvider ?? params.messageChannel),
  );
  return (
    params.senderIsOwner === true &&
    (requesterMessageProvider === INTERNAL_MESSAGE_CHANNEL ||
      (params.requesterOrigin !== undefined && !requesterMessageProvider))
  );
}

export function isOwnerWebChatTurn(
  params: Parameters<typeof isInternalOwnerRequester>[0] & { scheduledToolPolicy?: unknown },
): boolean {
  return (
    params.requesterOrigin !== undefined &&
    !params.requesterOrigin.asker &&
    !params.scheduledToolPolicy &&
    isInternalOwnerRequester(params)
  );
}

type RequesterToolPolicyParams = {
  runId?: string;
  skipOwnRoom?: boolean;
  requesterOrigin?: RequesterOrigin;
  toolPolicyCeilingOrigin?: RequesterOrigin;
  conversationId?: string | null;
  chatType?: string;
  config?: OpenClawConfig;
  agentId?: string;
  sessionKey?: string;
  subagentSessionKey?: string;
  preparedSessionEntry?: PreparedSessionCapabilityEntry;
  preparedSessionCapabilityStore?: SessionCapabilityStore;
  spawnedBy?: string | null;
  messageProvider?: string | null;
  groupChannel?: string | null;
  groupSpace?: string | null;
  accountId?: string | null;
  senderId?: string | null;
  senderAliases?: readonly string[];
  senderName?: string | null;
  senderUsername?: string | null;
  senderE164?: string | null;
  inputProvenance?: InputProvenance;
  senderPolicyMode?: SenderPolicyMode;
  requesterIsOwner?: boolean;
  scheduledOwnerSender?: ScheduledOwnerSender;
  groupPolicySessionKey?: string;
  requireConfiguredGroupAccount?: boolean;
  conversationPolicy?: SandboxToolPolicy;
  conversationScope?: SessionConversationScope;
};

function policyFromEnvelope(
  envelope: PersistedSubagentToolPolicyEnvelope,
): SandboxToolPolicy | undefined {
  const { inheritedToolAllow: allow, inheritedToolDeny: deny } = envelope;
  return allow.length > 0 || deny.length > 0
    ? {
        ...(allow.length > 0 ? { allow } : {}),
        ...(deny.length > 0 ? { deny } : {}),
      }
    : undefined;
}

function resolvePersistedChildPolicy(
  params: RequesterToolPolicyParams,
  subagentStore: SessionCapabilityStore | undefined,
) {
  if (
    normalizeInputProvenance(params.inputProvenance)?.kind === "external_user" ||
    params.senderId ||
    params.senderName ||
    params.senderUsername ||
    params.senderE164
  ) {
    return undefined;
  }
  const envelope = resolvePersistedSubagentToolPolicyEnvelope(params.subagentSessionKey, {
    cfg: params.config,
    store: subagentStore,
  });
  if (!envelope) {
    return undefined;
  }
  const executionPolicy = resolveDelegatedExecutionToolPolicy({
    config: params.config,
    ...envelope,
  });
  const ownPolicy = policyFromEnvelope(envelope);
  return {
    policy: executionPolicy ?? ownPolicy,
    policyForSpawn: ownPolicy,
    delegatedToolPolicy: executionPolicy ? envelope.delegatedToolPolicy : undefined,
    inheritedToolPolicySource: envelope.inheritedToolPolicySource,
  };
}

export function resolveRequesterConversationToolPolicy(
  params: RequesterToolPolicyParams,
): SandboxToolPolicy | undefined {
  const asker = params.requesterOrigin?.asker;
  let policy = resolveConversationToolPolicy(params);
  if (asker) {
    const { config, senderPolicyMode } = params;
    const source = { config, senderPolicyMode, requesterOrigin: asker };
    policy = intersectToolPolicies(policy, resolveConversationToolPolicy(source));
  }
  const ceiling = params.toolPolicyCeilingOrigin;
  return ceiling
    ? intersectToolPolicies(
        policy,
        resolveConversationToolPolicy({
          config: params.config,
          requesterOrigin: { ...ceiling, ...NO_REQUESTER_SENDER },
        }),
      )
    : policy;
}

function resolveConversationToolPolicy(
  params: RequesterToolPolicyParams,
): SandboxToolPolicy | undefined {
  const requester = params.requesterOrigin ?? params;
  const operatorInSameSession =
    !params.requesterIsOwner &&
    params.requesterOrigin?.operatorProfileId !== undefined &&
    params.requesterOrigin.sessionKey === params.sessionKey;
  const senderPolicyMode = params.senderPolicyMode ?? "always";
  const channel = normalizeMessageChannel(requester.messageProvider);
  const room = params.requesterIsOwner ? undefined : readRoom(params);
  const direct = normalizeChatType(requester.chatType) === "direct" && !room;
  const configuredDirectPolicy =
    direct && channel && params.config && requester.conversationId
      ? getLoadedChannelPlugin(channel)?.security?.resolveDirectToolPolicy?.({
          cfg: params.config,
          accountId: requester.accountId,
          conversationId: requester.conversationId,
          senderPolicyMode: senderPolicyMode === "never" ? "never" : "always",
          senderId: requester.senderId,
          senderAliases: requester.senderAliases,
          senderName: requester.senderName,
          senderUsername: requester.senderUsername,
          senderE164: requester.senderE164,
        })
      : undefined;
  const legacyPolicy = resolveLegacyConversationToolPolicy(params.conversationPolicy);
  return (
    legacyPolicy ??
    (direct
      ? pickSandboxToolPolicy(configuredDirectPolicy)
      : resolveGroupToolPolicy({
          config: params.config,
          sessionKey:
            params.requesterOrigin?.sessionKey ?? params.groupPolicySessionKey ?? params.sessionKey,
          spawnedBy:
            room?.sessionKey ??
            (params.requesterOrigin && !operatorInSameSession ? undefined : params.spawnedBy),
          messageProvider: requester.messageProvider ?? undefined,
          groupId: params.requesterOrigin?.groupId,
          groupParentId: params.requesterOrigin?.groupParentId ?? room?.groupParentId,
          groupChannel: requester.groupChannel ?? room?.groupChannel,
          groupSpace: requester.groupSpace ?? room?.groupSpace,
          accountId: room?.accountId === undefined ? requester.accountId : room.accountId,
          requireConfiguredAccount: params.requireConfiguredGroupAccount,
          senderId: requester.senderId,
          senderAliases: requester.senderAliases,
          senderName: requester.senderName,
          senderUsername: requester.senderUsername,
          senderE164: requester.senderE164,
          senderPolicyMode: senderPolicyMode === "never" ? "never" : "always",
          conversationScope: params.conversationScope,
        }))
  );
}

function readPolicySessionEntry(
  params: RequesterToolPolicyParams,
  sessionKey: string,
): SessionCapabilityEntry | undefined {
  try {
    return params.preparedSessionEntry?.sessionKey === sessionKey
      ? params.preparedSessionEntry.entry
      : resolveSessionCapabilityEntry({
          sessionKey,
          cfg: params.config,
          store: params.preparedSessionCapabilityStore,
        });
  } catch (error) {
    // Outside a prepared read the owner row is unavailable: no room layer, as before.
    if (isUnpreparedSessionCapabilityRead(error)) {
      return undefined;
    }
    throw error;
  }
}

function readRoom(params: RequesterToolPolicyParams) {
  const origin = params.requesterOrigin ?? params;
  if (
    !params.sessionKey ||
    origin.sessionKey !== params.sessionKey ||
    origin.messageProvider !== INTERNAL_MESSAGE_CHANNEL
  ) {
    return undefined;
  }
  const entry = readPolicySessionEntry(params, params.sessionKey);
  const parentKey = resolveSessionLimitSource(entry).sessionKey;
  const ownKey = params.requesterOrigin && !params.skipOwnRoom ? params.sessionKey : undefined;
  const sessionKey = [parentKey, ownKey].find((key) => resolveSessionKeyConversationScope(key));
  if (!sessionKey) {
    return undefined;
  }
  const room =
    sessionKey === params.sessionKey ? entry : readPolicySessionEntry(params, sessionKey);
  const roomOrigin = sessionDeliveryOrigin(room);
  if (normalizeChatType(roomOrigin?.chatType) === "direct") {
    return undefined;
  }
  const scope = resolveSessionKeyConversationScope(sessionKey);
  const channel = scope?.channel;
  const accountId = roomOrigin?.accountId && normalizeAccountId(roomOrigin.accountId);
  const retired =
    accountId &&
    channel &&
    params.config &&
    isChannelAccountRetired(params.config, channel, accountId);
  const threadId = roomOrigin?.threadId;
  const threadIsRoom =
    threadId != null && String(threadId).toLowerCase() === scope?.id.toLowerCase();
  const groupParentId = roomOrigin?.threadParentId;
  return {
    sessionKey,
    accountId: retired ? null : accountId,
    groupParentId,
    groupChannel: roomOrigin?.policyChannel ?? (threadId == null ? room?.groupChannel : undefined),
    groupSpace: threadIsRoom && !groupParentId ? undefined : room?.space,
  };
}

/**
 * The room a scheduled run's owner session recorded when it was forked from a group, for an owner
 * key that names no group itself. The run then gets the same room policy as the room's own session.
 */
function readScheduledOwnerConversationScope(
  params: RequesterToolPolicyParams,
): SessionConversationScope | undefined {
  const sessionKey = params.groupPolicySessionKey;
  if (!sessionKey || params.requesterOrigin || resolveSessionKeyConversationScope(sessionKey)) {
    return undefined;
  }
  const forkSource = readPolicySessionEntry(params, sessionKey)?.forkSource;
  return isRecord(forkSource)
    ? readSessionConversationScope(forkSource.conversationScope)
    : undefined;
}

function narrowingOnly(policy: SandboxToolPolicy | undefined): SandboxToolPolicy | undefined {
  if (!policy || toolPolicyRestrictsTools({ allow: policy.allow })) {
    return policy;
  }
  return policy.deny?.length ? { deny: policy.deny } : undefined;
}

function resolveScheduledOwnerToolPolicy(
  params: RequesterToolPolicyParams,
  groupPolicy: SandboxToolPolicy | undefined,
): SandboxToolPolicy | undefined {
  const owner = params.scheduledOwnerSender;
  if (!owner) {
    return undefined;
  }
  const sender = {
    ...NO_REQUESTER_SENDER,
    senderId: owner.senderId,
    senderAliases: owner.senderAliases,
  };
  const ownerGroupPolicy = resolveRequesterConversationToolPolicy({
    ...params,
    ...sender,
    requesterOrigin: params.requesterOrigin && { ...params.requesterOrigin, ...sender },
    senderPolicyMode: "always",
  });
  return [
    resolveSenderToolPolicy({ config: params.config, agentId: params.agentId, ...owner }),
    isDeepStrictEqual(ownerGroupPolicy, groupPolicy) ? undefined : ownerGroupPolicy,
  ]
    .map(narrowingOnly)
    .reduce<SandboxToolPolicy | undefined>(intersectToolPolicies, undefined);
}

export function resolveRequesterToolPolicies(
  params: RequesterToolPolicyParams,
): RequesterToolPolicyResolution {
  const subagentSessionKey = params.subagentSessionKey ?? params.sessionKey;
  const subagentStore = resolveSubagentCapabilityStore(subagentSessionKey, {
    cfg: params.config,
    preparedSessionEntry: params.preparedSessionEntry,
    store: params.preparedSessionCapabilityStore,
  });
  const childPolicy = resolvePersistedChildPolicy({ ...params, subagentSessionKey }, subagentStore);
  const subagentPolicy =
    subagentSessionKey &&
    isSubagentEnvelopeSession(subagentSessionKey, {
      cfg: params.config,
      store: subagentStore,
    })
      ? resolveSubagentToolPolicyForSession(params.config, subagentSessionKey, {
          store: subagentStore,
          personalAutomations: Boolean(readPersonalCronGrant(params.runId)),
        })
      : undefined;
  const resolveCurrentRequesterPolicy = !childPolicy || params.requesterOrigin !== undefined;
  const requester = params.requesterOrigin ?? params;
  const sender = params.requesterOrigin?.asker ?? requester;
  const senderPolicyMode = params.senderPolicyMode ?? "always";
  const shouldResolveSenderPolicy =
    senderPolicyMode === "always" ||
    (senderPolicyMode === "when-sender-id" && Boolean(sender.senderId));
  const conversationParams = {
    ...params,
    conversationScope: params.conversationScope ?? readScheduledOwnerConversationScope(params),
  };
  const groupPolicy = resolveCurrentRequesterPolicy
    ? resolveRequesterConversationToolPolicy(conversationParams)
    : undefined;
  const ownSenderPolicy =
    resolveCurrentRequesterPolicy && shouldResolveSenderPolicy
      ? resolveSenderToolPolicy({
          config: params.config,
          agentId: params.agentId,
          sessionKey: requester.sessionKey,
          messageProvider: sender.messageProvider,
          senderId: sender.senderId,
          senderAliases: sender.senderAliases,
          senderName: sender.senderName,
          senderUsername: sender.senderUsername,
          senderE164: sender.senderE164,
        })
      : undefined;
  const senderPolicy = params.scheduledOwnerSender
    ? intersectToolPolicies(
        ownSenderPolicy,
        resolveScheduledOwnerToolPolicy(conversationParams, groupPolicy),
      )
    : ownSenderPolicy;
  const senderRestricted =
    toolPolicyRestrictsTools(groupPolicy) || toolPolicyRestrictsTools(senderPolicy);
  if (childPolicy) {
    return {
      delegated: true,
      requesterPolicySource: "persisted-child",
      groupPolicy,
      senderPolicy,
      subagentPolicy,
      inheritedToolPolicy: childPolicy.policy,
      inheritedToolPolicyForSpawn: childPolicy.policyForSpawn ?? childPolicy.policy,
      delegatedToolPolicy: childPolicy.delegatedToolPolicy,
      inheritedToolPolicySource: senderRestricted
        ? "sender"
        : childPolicy.inheritedToolPolicySource,
    };
  }
  const inheritedEnvelope = resolvePersistedSubagentToolPolicyEnvelope(subagentSessionKey, {
    cfg: params.config,
    store: subagentStore,
  });
  const inheritedToolPolicy = resolveInheritedToolPolicyForSession(
    params.config,
    subagentSessionKey,
    { store: subagentStore },
  );
  return {
    delegated: false,
    requesterPolicySource: "current-request",
    groupPolicy,
    senderPolicy,
    inheritedToolPolicySource:
      inheritedEnvelope?.inheritedToolPolicySource ?? (senderRestricted ? "sender" : undefined),
    subagentPolicy,
    inheritedToolPolicy,
  };
}
