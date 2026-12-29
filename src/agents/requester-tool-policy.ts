import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeChatType } from "../channels/chat-type.js";
import { resolveLegacyConversationToolPolicy } from "../channels/inbound-event/legacy-tool-policy.js";
import { getLoadedChannelPlugin } from "../channels/plugins/index.js";
import type { SessionConversationScope } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { InputProvenance } from "../sessions/input-provenance.js";
import { normalizeInputProvenance } from "../sessions/input-provenance.js";
import {
  readSessionConversationScope,
  resolveSessionKeyConversationScope,
} from "../sessions/session-conversation-scope.js";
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
import { listChatToolPolicies, listSenderRuleIds } from "./possible-tool-policies.js";
import { NO_REQUESTER_SENDER, type RequesterOrigin } from "./requester-origin.js";
import { pickSandboxToolPolicy, TOOL_OPT_INS } from "./sandbox-tool-policy.js";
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
  collectExplicitAllowlist,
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

type RequesterToolPolicyParams = {
  runId?: string;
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
  return Object.defineProperty(
    {
      ...(limits.length > 0
        ? { allow: attachToolAllowlistIntersection(limits.flat(), limits) }
        : {}),
      ...(deny.length > 0 ? { deny } : {}),
    },
    TOOL_OPT_INS,
    { value: collectExplicitAllowlist([policy, ceiling]) },
  );
}

function isSameToolPolicy(left?: SandboxToolPolicy, right?: SandboxToolPolicy): boolean {
  return (
    isDeepStrictEqual(left, right) &&
    isDeepStrictEqual(
      readToolAllowlistIntersection(left?.allow ?? []),
      readToolAllowlistIntersection(right?.allow ?? []),
    ) &&
    isDeepStrictEqual(collectExplicitAllowlist([left]), collectExplicitAllowlist([right]))
  );
}

/** Keeps an entry that every list names, or that the others cover by allowing every plugin tool. */
function intersectToolOptIns(lists: string[][]): string[] {
  const covers = (list: string[], entry: string) =>
    list.includes(entry) || list.includes("*") || list.includes("group:plugins");
  return lists.reduce((left, right) => [
    ...new Set([
      ...left.filter((entry) => covers(right, entry)),
      ...right.filter((entry) => covers(left, entry)),
    ]),
  ]);
}

/** Allows only what every policy allows; an optional tool needs all of them to opt in. */
function requireEveryPolicy(
  policies: Array<SandboxToolPolicy | undefined>,
): SandboxToolPolicy | undefined {
  const distinct: Array<SandboxToolPolicy | undefined> = [];
  for (const policy of policies) {
    if (!distinct.some((known) => isSameToolPolicy(known, policy))) {
      distinct.push(policy);
    }
  }
  return distinct.length === 1
    ? distinct[0]
    : Object.defineProperty(
        { ...distinct.reduce((left, right) => intersectToolPolicies(left, right)) },
        TOOL_OPT_INS,
        {
          value: intersectToolOptIns(distinct.map((policy) => collectExplicitAllowlist([policy]))),
        },
      );
}

/** A sender whose aliases are unknown gets only what every sender rule they could match allows. */
function resolveForPossibleAliases(
  params: RequesterToolPolicyParams,
  resolve: (params: RequesterToolPolicyParams) => SandboxToolPolicy | undefined,
): SandboxToolPolicy | undefined {
  const ceiling = params.toolPolicyCeilingOrigin;
  const known = resolve(params);
  if (!ceiling?.unknownPolicyFacts?.includes("senderAliases")) {
    return known;
  }
  const origin = params.requesterOrigin;
  const possible = listSenderRuleIds(params.config, ceiling.messageProvider).map((alias) => {
    const sender = { senderAliases: [alias] };
    return resolve({
      ...params,
      ...(params.senderId ? sender : {}),
      requesterOrigin: origin?.senderId ? { ...origin, ...sender } : origin,
      toolPolicyCeilingOrigin: { ...ceiling, ...sender },
    });
  });
  return requireEveryPolicy([known, ...possible]);
}

export function resolveRequesterConversationToolPolicy(
  params: RequesterToolPolicyParams,
): SandboxToolPolicy | undefined {
  return resolveForPossibleAliases(params, resolveCeiledConversationToolPolicy);
}

function resolveCeiledConversationToolPolicy(
  params: RequesterToolPolicyParams,
): SandboxToolPolicy | undefined {
  const policy = resolveConversationToolPolicy(params);
  const ceiling = resolveCeilingRequester(params);
  if (!ceiling) {
    return policy;
  }
  const unknown = new Set(ceiling.unknownPolicyFacts);
  return requireEveryPolicy([
    intersectToolPolicies(
      policy,
      resolveConversationToolPolicy({ config: params.config, requesterOrigin: ceiling }),
    ),
    ...(unknown.has("chat") ? listChatToolPolicies(params.config, ceiling) : []),
    ...(unknown.has("replyChat")
      ? listChatToolPolicies(params.config, {
          ...(params.requesterOrigin ?? params),
          senderPolicyMode: params.senderPolicyMode === "never" ? "never" : "always",
        })
      : []),
  ]);
}

export function resolveRequesterSenderToolPolicy(
  params: RequesterToolPolicyParams,
): SandboxToolPolicy | undefined {
  return resolveForPossibleAliases(params, resolveCeiledSenderToolPolicy);
}

function resolveCeiledSenderToolPolicy(
  params: RequesterToolPolicyParams,
): SandboxToolPolicy | undefined {
  const requester = params.requesterOrigin ?? params;
  const senderPolicyMode = params.senderPolicyMode ?? "always";
  const policy =
    senderPolicyMode === "always" ||
    (senderPolicyMode === "when-sender-id" && Boolean(requester.senderId))
      ? resolveSenderToolPolicy({
          config: params.config,
          agentId: params.agentId,
          sessionKey: requester.sessionKey,
          messageProvider: requester.messageProvider,
          senderId: requester.senderId,
          senderAliases: requester.senderAliases,
          senderName: requester.senderName,
          senderUsername: requester.senderUsername,
          senderE164: requester.senderE164,
        })
      : undefined;
  const ceiling = resolveCeilingRequester(params);
  return ceiling?.senderId
    ? intersectToolPolicies(
        policy,
        resolveSenderToolPolicy({
          config: params.config,
          agentId: params.agentId,
          messageProvider: ceiling.messageProvider,
          senderId: ceiling.senderId,
          senderAliases: ceiling.senderAliases,
          senderName: ceiling.senderName,
          senderUsername: ceiling.senderUsername,
          senderE164: ceiling.senderE164,
        }),
      )
    : policy;
}

function resolveCeilingRequester(params: RequesterToolPolicyParams): RequesterOrigin | undefined {
  const ceiling = params.toolPolicyCeilingOrigin;
  // A run placed from a group gets that group's limits, never a member's grant.
  return ceiling?.chatType === "group" || ceiling?.chatType === "channel"
    ? { ...ceiling, ...NO_REQUESTER_SENDER }
    : ceiling;
}

function resolveConversationToolPolicy(
  params: RequesterToolPolicyParams,
): SandboxToolPolicy | undefined {
  const requester = params.requesterOrigin ?? params;
  const senderPolicyMode = params.senderPolicyMode ?? "always";
  const channel = normalizeMessageChannel(requester.messageProvider);
  const direct = normalizeChatType(requester.chatType) === "direct";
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
          spawnedBy: params.requesterOrigin ? undefined : params.spawnedBy,
          messageProvider: requester.messageProvider ?? undefined,
          groupId: params.requesterOrigin?.groupId,
          groupParentId: params.requesterOrigin?.groupParentId,
          groupChannel: requester.groupChannel,
          groupSpace: requester.groupSpace,
          accountId: requester.accountId,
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
  let entry: SessionCapabilityEntry | undefined;
  try {
    entry =
      params.preparedSessionEntry?.sessionKey === sessionKey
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
  const forkSource = entry?.forkSource;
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
  const sender = { ...NO_REQUESTER_SENDER, senderId: owner.senderId };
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
  const conversationParams = {
    ...params,
    conversationScope: params.conversationScope ?? readScheduledOwnerConversationScope(params),
  };
  const groupPolicy = resolveCurrentRequesterPolicy
    ? resolveRequesterConversationToolPolicy(conversationParams)
    : undefined;
  const ownSenderPolicy = resolveCurrentRequesterPolicy
    ? resolveRequesterSenderToolPolicy(params)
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
