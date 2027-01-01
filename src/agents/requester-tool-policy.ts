import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { isChannelAccountExplicitlyDisabled } from "../channels/account-config-enabled.js";
import { normalizeChatType } from "../channels/chat-type.js";
import { resolveLegacyConversationToolPolicy } from "../channels/inbound-event/legacy-tool-policy.js";
import { getLoadedChannelPlugin } from "../channels/plugins/index.js";
import {
  getToolPolicyChannelPlugin,
  scheduledAccountStatus,
} from "../channels/tool-policy-account.js";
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
  isTrustedSubagentCompletionHandoffForRun,
  type TrustedSubagentCompletionHandoff,
} from "./subagents/announce/subagent-announce-handoff.js";
import { resolveRequesterStoreKey } from "./subagents/announce/subagent-requester-store-key.js";
import {
  isSubagentEnvelopeSession,
  resolvePersistedSubagentToolPolicyEnvelope,
  resolveSessionCapabilityEntry,
  resolveSubagentCapabilityStore,
  type PreparedSessionCapabilityEntry,
  type SessionCapabilityStore,
} from "./subagents/spawn/subagent-capabilities.js";
import {
  isUnpreparedSessionCapabilityRead,
  type SessionCapabilityEntry,
} from "./subagents/spawn/subagent-session-store.js";
import { isToolExecutionAllowlist } from "./tool-policy-shared.js";
import {
  attachToolAllowlistIntersection,
  attachToolExecutionAllowlist,
  readToolAllowlistIntersection,
  toolPolicyRestrictsTools,
} from "./tool-policy.js";

export const MAX_DELEGATION_LINEAGE_DEPTH = 32;

type RequesterToolPolicySource = "current-request" | "persisted-child" | "completion-handoff";

type RequesterToolPolicyResolution = {
  delegated: boolean;
  requesterPolicySource: RequesterToolPolicySource;
  groupPolicy?: SandboxToolPolicy;
  senderPolicy?: SandboxToolPolicy;
  subagentPolicy?: SandboxToolPolicy;
  inheritedToolPolicy?: SandboxToolPolicy;
  sessionInheritedToolPolicy?: SandboxToolPolicy;
  inheritedToolPolicyForSpawn?: SandboxToolPolicy;
  delegatedToolPolicy?: DelegatedToolPolicy;
  inheritedToolPolicySource?: "sender";
  inheritedToolPolicyScope?: "conversation" | "restricted-conversation";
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
  trustedInternalHandoff?: TrustedSubagentCompletionHandoff;
  sessionId?: string;
  modelProvider?: string;
  modelId?: string;
  senderPolicyMode?: SenderPolicyMode;
  requesterIsOwner?: boolean;
  scheduledOwnerSender?: ScheduledOwnerSender;
  groupPolicySessionKey?: string;
  requireConfiguredGroupAccount?: boolean;
  conversationPolicy?: SandboxToolPolicy;
  conversationScope?: SessionConversationScope;
};

function policyFromEnvelope(
  envelope: ReturnType<typeof resolvePersistedSubagentToolPolicyEnvelope>,
  completion = false,
): SandboxToolPolicy | undefined {
  if (!envelope) {
    return undefined;
  }
  const deny = completion
    ? (envelope.delegatedToolPolicy?.requesterDeny ?? envelope.inheritedToolDeny)
    : envelope.inheritedToolDeny;
  const requesterAllow = completion ? envelope.delegatedToolPolicy?.requesterAllow : undefined;
  const allow =
    requesterAllow !== undefined
      ? attachToolExecutionAllowlist([...requesterAllow])
      : envelope.inheritedToolAllow;
  const restrictAllow = requesterAllow !== undefined || allow.length > 0;
  return restrictAllow || deny.length > 0
    ? {
        ...(restrictAllow ? { allow } : {}),
        ...(deny.length > 0 ? { deny } : {}),
      }
    : undefined;
}

function capCompletionAllowlist(
  policy: SandboxToolPolicy | undefined,
  workerAllow?: string[],
): SandboxToolPolicy | undefined {
  if (!workerAllow) {
    return policy;
  }
  if (!policy?.allow) {
    return { ...policy, allow: workerAllow };
  }
  const limits = [policy.allow, workerAllow].flatMap(
    (allow) => readToolAllowlistIntersection(allow) ?? [allow],
  );
  return { ...policy, allow: attachToolAllowlistIntersection(limits.flat(), limits) };
}

function resolveDelegatedPolicy(
  params: RequesterToolPolicyParams,
  subagentStore: SessionCapabilityStore | undefined,
):
  | { delegated: false }
  | {
      delegated: true;
      source: Exclude<RequesterToolPolicySource, "current-request">;
      policy?: SandboxToolPolicy;
      sessionPolicy?: SandboxToolPolicy;
      policyForSpawn?: SandboxToolPolicy;
      delegatedToolPolicy?: DelegatedToolPolicy;
      inheritedToolPolicySource?: "sender";
      inheritedToolPolicyScope?: "conversation" | "restricted-conversation";
    } {
  const provenance = normalizeInputProvenance(params.inputProvenance);
  const hasExternalRequester =
    provenance?.kind === "external_user" ||
    Boolean(params.senderId || params.senderName || params.senderUsername || params.senderE164);
  const isTrustedCompletionHandoff = isTrustedSubagentCompletionHandoffForRun({
    handoff: params.trustedInternalHandoff,
    inputProvenance: provenance,
    sessionKey: params.sessionKey,
    sessionId: params.sessionId,
    provider: params.modelProvider,
    model: params.modelId,
  });
  if (isTrustedCompletionHandoff) {
    if (!provenance?.sourceSessionKey || !params.sessionKey) {
      return { delegated: false };
    }
    if (!params.config) {
      throw new Error("Trusted internal handoff policy resolution requires configuration.");
    }
    const config = params.config;
    const targetSessionKey = resolveRequesterStoreKey(config, params.sessionKey);
    const settleBatch = params.trustedInternalHandoff?.settleBatch;
    const sourceSessionKeys = settleBatch?.sourceSessionKeys ?? [provenance.sourceSessionKey];
    const envelopes = sourceSessionKeys.map((sourceSessionKey) => {
      let currentSessionKey = resolveRequesterStoreKey(config, sourceSessionKey);
      const visited = new Set<string>();
      for (let depth = 0; depth < MAX_DELEGATION_LINEAGE_DEPTH; depth += 1) {
        if (visited.has(currentSessionKey)) {
          return undefined;
        }
        visited.add(currentSessionKey);
        const completionStore = resolveSubagentCapabilityStore(currentSessionKey, {
          cfg: config,
          store: params.preparedSessionCapabilityStore,
        });
        const envelope = resolvePersistedSubagentToolPolicyEnvelope(currentSessionKey, {
          cfg: config,
          store: completionStore,
          directCompletion:
            depth === 0 && !settleBatch && params.trustedInternalHandoff?.oneShotSourceRevision
              ? params.trustedInternalHandoff
              : undefined,
        });
        if (!envelope) {
          return undefined;
        }
        const parentSessionKey = resolveRequesterStoreKey(config, envelope.spawnedBy);
        const completionOwnerSessionKey = envelope.completionOwnerSessionKey
          ? resolveRequesterStoreKey(config, envelope.completionOwnerSessionKey)
          : undefined;
        if ((completionOwnerSessionKey ?? parentSessionKey) === targetSessionKey) {
          return envelope;
        }
        currentSessionKey = parentSessionKey;
      }
      return undefined;
    });
    const envelope = envelopes[0];
    if (settleBatch) {
      const policyKey = (entry: NonNullable<typeof envelope>) =>
        JSON.stringify([
          entry.inheritedToolAllow.toSorted(),
          entry.inheritedToolDeny.toSorted(),
          entry.inheritedToolPolicySource,
          entry.delegatedToolPolicy?.requesterDeny.toSorted(),
          entry.delegatedToolPolicy?.requesterAllow?.toSorted(),
        ]);
      if (
        !envelope ||
        envelopes.some((entry) => !entry || policyKey(entry) !== policyKey(envelope))
      ) {
        return { delegated: false };
      }
    }
    const targetEnvelope = resolvePersistedSubagentToolPolicyEnvelope(params.sessionKey, {
      cfg: config,
      store: subagentStore,
    });
    const targetExecutionPolicy = targetEnvelope
      ? resolveDelegatedExecutionToolPolicy({ config, ...targetEnvelope })
      : undefined;
    const completionPolicy = policyFromEnvelope(envelope, true);
    const ordinary = policyFromEnvelope(targetEnvelope);
    const extended = targetEnvelope?.delegatedToolPolicy?.allow !== undefined;
    const targetFloor = targetEnvelope?.delegatedToolPolicy
      ? (targetExecutionPolicy ?? ordinary)
      : undefined;
    const completionDeny = [...(completionPolicy?.deny ?? []), ...(targetFloor?.deny ?? [])];
    const effective = capCompletionAllowlist(
      completionPolicy,
      extended ? targetFloor?.allow : undefined,
    );
    return envelope
      ? {
          delegated: true,
          source: "completion-handoff",
          sessionPolicy: targetExecutionPolicy ?? ordinary,
          policy: completionDeny.length ? { ...effective, deny: completionDeny } : effective,
          ...(targetEnvelope?.delegatedToolPolicy
            ? {
                policyForSpawn: {
                  ...capCompletionAllowlist(
                    completionPolicy,
                    extended ? ordinary?.allow : undefined,
                  ),
                  deny: [...(completionPolicy?.deny ?? []), ...targetEnvelope.inheritedToolDeny],
                },
                delegatedToolPolicy: targetExecutionPolicy
                  ? targetEnvelope.delegatedToolPolicy
                  : undefined,
              }
            : {}),
          inheritedToolPolicySource: envelope.inheritedToolPolicySource,
          inheritedToolPolicyScope: envelopes.every(
            (entry) => entry?.inheritedToolPolicyScope === "conversation",
          )
            ? "conversation"
            : envelopes.every((entry) => entry?.inheritedToolPolicyScope)
              ? "restricted-conversation"
              : undefined,
        }
      : { delegated: false };
  }
  if (!hasExternalRequester) {
    const ownEnvelope = resolvePersistedSubagentToolPolicyEnvelope(params.subagentSessionKey, {
      cfg: params.config,
      store: subagentStore,
    });
    if (ownEnvelope) {
      const executionPolicy = resolveDelegatedExecutionToolPolicy({
        config: params.config,
        ...ownEnvelope,
      });
      return {
        delegated: true,
        source: "persisted-child",
        policy: executionPolicy ?? policyFromEnvelope(ownEnvelope),
        delegatedToolPolicy: executionPolicy ? ownEnvelope.delegatedToolPolicy : undefined,
        policyForSpawn: policyFromEnvelope(ownEnvelope),
        inheritedToolPolicySource: ownEnvelope.inheritedToolPolicySource,
      };
    }
  }
  return { delegated: false };
}

function intersectToolPolicies(
  policy: SandboxToolPolicy | undefined,
  ceiling: SandboxToolPolicy | undefined,
): SandboxToolPolicy | undefined {
  if (!policy || !ceiling) {
    return policy ?? ceiling;
  }
  // A plain empty allowlist means "no allowlist", so it adds no limit; stored
  // intersection members and execution allowlists keep their meaning.
  const limits = [policy.allow, ceiling.allow].flatMap((allow) => {
    if (!allow) {
      return [];
    }
    return (
      readToolAllowlistIntersection(allow) ??
      (allow.length > 0 || isToolExecutionAllowlist(allow) ? [allow] : [])
    );
  });
  const deny = [...(policy.deny ?? []), ...(ceiling.deny ?? [])];
  return {
    ...(limits.length > 0 ? { allow: attachToolAllowlistIntersection(limits.flat(), limits) } : {}),
    ...(deny.length > 0 ? { deny } : {}),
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
          groupParentId: params.requesterOrigin?.groupParentId,
          groupChannel: requester.groupChannel,
          groupSpace: requester.groupSpace,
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
  const channel = resolveSessionKeyConversationScope(sessionKey)?.channel;
  const accountId = roomOrigin?.accountId && normalizeAccountId(roomOrigin.accountId);
  const retired =
    accountId &&
    channel &&
    params.config &&
    (isChannelAccountExplicitlyDisabled({ cfg: params.config, channel, accountId }) ||
      scheduledAccountStatus(getToolPolicyChannelPlugin(channel), params.config, accountId) ===
        "account not listed");
  return { sessionKey, accountId: retired ? null : accountId };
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

export function hasVerifiedRequesterCompletionHandoff(
  params: Pick<
    RequesterToolPolicyParams,
    | "config"
    | "sessionKey"
    | "inputProvenance"
    | "trustedInternalHandoff"
    | "sessionId"
    | "modelProvider"
    | "modelId"
    | "preparedSessionCapabilityStore"
  >,
): boolean {
  const delegatedPolicy = resolveDelegatedPolicy(params, params.preparedSessionCapabilityStore);
  return delegatedPolicy.delegated && delegatedPolicy.source === "completion-handoff";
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
  const delegatedPolicy = resolveDelegatedPolicy({ ...params, subagentSessionKey }, subagentStore);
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
  const resolveCurrentRequesterPolicy =
    !delegatedPolicy.delegated ||
    (delegatedPolicy.source === "persisted-child" && params.requesterOrigin !== undefined);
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
  if (delegatedPolicy.delegated) {
    const senderRestricted =
      toolPolicyRestrictsTools(groupPolicy) || toolPolicyRestrictsTools(senderPolicy);
    const completionRoomPolicy =
      delegatedPolicy.source === "completion-handoff" && delegatedPolicy.inheritedToolPolicyScope
        ? resolveRequesterConversationToolPolicy({
            ...params,
            conversationScope:
              params.conversationScope ?? readScheduledOwnerConversationScope(params),
          })
        : undefined;
    return {
      delegated: true,
      requesterPolicySource: delegatedPolicy.source,
      groupPolicy,
      senderPolicy,
      subagentPolicy,
      inheritedToolPolicy: delegatedPolicy.policy,
      sessionInheritedToolPolicy:
        delegatedPolicy.source === "completion-handoff"
          ? delegatedPolicy.sessionPolicy
          : delegatedPolicy.policy,
      inheritedToolPolicyForSpawn: delegatedPolicy.policyForSpawn ?? delegatedPolicy.policy,
      delegatedToolPolicy: delegatedPolicy.delegatedToolPolicy,
      inheritedToolPolicySource: senderRestricted
        ? "sender"
        : delegatedPolicy.inheritedToolPolicySource,
      ...(!senderRestricted &&
      delegatedPolicy.inheritedToolPolicyScope &&
      !toolPolicyRestrictsTools(completionRoomPolicy)
        ? { inheritedToolPolicyScope: delegatedPolicy.inheritedToolPolicyScope }
        : {}),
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
      inheritedEnvelope?.inheritedToolPolicySource ??
      (toolPolicyRestrictsTools(groupPolicy) || toolPolicyRestrictsTools(senderPolicy)
        ? "sender"
        : undefined),

    subagentPolicy,
    inheritedToolPolicy,
    sessionInheritedToolPolicy: inheritedToolPolicy,
  };
}
