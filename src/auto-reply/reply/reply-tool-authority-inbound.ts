import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { normalizeArrayBackedTrimmedStringList } from "@openclaw/normalization-core/string-normalization";
import { GATEWAY_OWNER_PROFILE_ID } from "../../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import {
  assertAdmittedRunOperatorAuthority,
  type AdmittedRunOperatorAuthority,
} from "../../agents/admitted-run-context.js";
import { resolveSessionAgentId } from "../../agents/agent-scope.js";
import {
  bindReplyInputChannel,
  isSharedGatewayOwnerRunAuthority,
  readReplyInputChannel,
  type ReplyToolAuthorityCallerBinding,
  type ReplyToolAuthorityCaller,
} from "../../agents/harness/host-private-capabilities.js";
import {
  captureRequesterOrigin,
  resolveRequesterPrincipalKey,
  type RequesterOrigin,
} from "../../agents/requester-origin.js";
import {
  isOwnerWebChatTurn,
  resolveRequesterConversationToolPolicy,
} from "../../agents/requester-tool-policy.js";
import { resolveSenderToolPolicy } from "../../agents/sender-tool-policy.js";
import { toolPolicyRestrictsTools } from "../../agents/tool-policy.js";
import { normalizeChatType } from "../../channels/chat-type.js";
import { normalizeChatChannelId } from "../../channels/registry.js";
import { captureRuntimeConfig } from "../../config/runtime-source-projection.js";
import { resolveGroupSessionKey } from "../../config/sessions/group.js";
import { resolveSessionLimitSource } from "../../config/sessions/session-entry-provenance.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { readCommandSenderAdmission } from "../../gateway/operator-admission.js";
import { stringifyRouteThreadId } from "../../plugin-sdk/channel-route.js";
import { normalizeAccountId } from "../../routing/account-id.js";
import { isSubagentSessionKey } from "../../routing/session-key.js";
import { CRON_EXECUTION_SOURCE_TOOL } from "../../sessions/input-provenance.js";
import type {
  ReplyToolAuthorityOverlay,
  ReplyToolAuthorityRequester,
} from "../../sessions/session-controller.contracts.js";
import { readSessionInputProfileId } from "../../sessions/session-participant-input.js";
import { readUserTurnRequesterOrigin } from "../../sessions/user-turn-transcript-admission.js";
import type { UserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.types.js";
import type { ToolGrant } from "../../shared/tool-grant.js";
import { internalSessionConversationId } from "../../utils/message-channel-constants.js";
import { normalizeMessageChannel } from "../../utils/message-channel-core.js";
import { bindCommandOwnerAuthority, getCommandOwnerAuthority } from "../command-owner-authority.js";
import {
  getRequesterProfile,
  readTransferredRequesterProfile,
  transferRequesterProfile,
} from "../requester-profile.js";
import { shouldUseFromAsSenderFallback } from "../sender-identity.js";
import type { RuntimeMsgContext } from "../templating.js";
import {
  MessageInjectionAuthorityError,
  MessageInjectionPolicyMismatchError,
  MessageInjectionRequesterMismatchError,
} from "./message-injection-authority.js";
import { resolveOriginMessageProvider } from "./origin-routing.js";
import type { ReplyToolAuthorityInput } from "./reply-tool-authority.types.js";

export function assertIssuedOperatorAuthority(
  authority: AdmittedRunOperatorAuthority | undefined,
): void {
  if (authority) {
    assertAdmittedRunOperatorAuthority(authority);
  }
}

export function captureReplyToolAuthorityContinuation({
  snapshot,
  caller,
  requesterPrincipalKey,
  requesterProfileId,
  channelOwner,
  inputChannel,
  wakeRequesterOrigin,
  wakeSteerEligible,
}: {
  snapshot: ReplyToolAuthorityInput;
  caller: ReplyToolAuthorityCaller | undefined;
  requesterPrincipalKey: string | undefined;
  requesterProfileId: string | undefined;
  channelOwner: ReturnType<typeof getCommandOwnerAuthority>;
  inputChannel: string | undefined;
  wakeRequesterOrigin?: RequesterOrigin;
  wakeSteerEligible?: true;
}): Pick<
  ReplyToolAuthorityCallerBinding,
  "continuationKind" | "allowPendingUserInputAnswer" | "assertCurrent"
> {
  const continuation =
    caller &&
    "kind" in caller &&
    snapshot.run.sessionKey?.trim() &&
    (!caller.caller.inputProvenance || caller.caller.inputProvenance.kind === "external_user") &&
    caller.caller.sessionKey?.trim() === snapshot.run.sessionKey?.trim()
      ? caller
      : undefined;
  const isSubagentCompletion = isSubagentCompletionTurn(snapshot);
  if (continuation && isSubagentCompletion && (snapshot.disableTools || snapshot.toolsAllow)) {
    throw new MessageInjectionPolicyMismatchError("tool_authority_mismatch");
  }
  const incomingProfile = continuation && readTransferredRequesterProfile(continuation.caller);
  const provenance = snapshot.run.inputProvenance;
  const backgroundOwner =
    continuation &&
    readReplyInputChannel(continuation.caller) &&
    (isSubagentSessionKey(snapshot.run.sessionKey) ||
      (provenance?.kind === "internal_system" &&
        (provenance.sourceTool === "cron" ||
          provenance.sourceTool === CRON_EXECUTION_SOURCE_TOOL))) &&
    continuation.caller.operatorAuthority?.scopes.includes("operator.admin")
      ? continuation.caller.operatorAuthority
      : undefined;
  const matchingProfile =
    continuation &&
    inputChannel &&
    readReplyInputChannel(continuation.caller) &&
    incomingProfile &&
    incomingProfile.id !== GATEWAY_OWNER_PROFILE_ID &&
    (incomingProfile.id === requesterProfileId ||
      requesterPrincipalKey === JSON.stringify(["operator", incomingProfile.id]))
      ? incomingProfile
      : undefined;
  const sharedOwner =
    continuation &&
    (() => {
      if (snapshot.run.inputProvenance && snapshot.run.inputProvenance.kind !== "external_user") {
        return undefined;
      }
      const incoming = continuation.caller;
      const incumbentShared = isSharedGatewayOwnerRunAuthority(snapshot.operatorAuthority);
      const incomingShared = isSharedGatewayOwnerRunAuthority(incoming.operatorAuthority);
      const channel =
        incumbentShared && !incomingShared
          ? readReplyInputChannel(incoming)
          : incomingShared && !incumbentShared
            ? inputChannel
            : undefined;
      if (!normalizeChatChannelId(channel)) {
        return undefined;
      }
      const shared = incumbentShared ? snapshot.operatorAuthority : incoming.operatorAuthority;
      const owner = incumbentShared ? getCommandOwnerAuthority(incoming) : channelOwner;
      const collaborative =
        continuation.config.messages?.queue?.allowCollaborativeSteering === true;
      if (
        !collaborative &&
        (!shared?.scopes.includes("operator.admin") || owner?.isCurrent() !== true)
      ) {
        return undefined;
      }
      return () => assertIssuedOperatorAuthority(shared);
    })();
  const ingressChannel = continuation && readReplyInputChannel(continuation.caller);
  const origin = wakeRequesterOrigin ?? snapshot.run.requesterOrigin;
  const completionPrincipalKey = wakeRequesterOrigin
    ? resolveRequesterPrincipalKey({ requesterOrigin: wakeRequesterOrigin })
    : requesterPrincipalKey;
  const completionRequester =
    continuation &&
    ingressChannel &&
    !snapshot.disableTools &&
    !snapshot.run.scheduledToolPolicy &&
    (isSubagentCompletion || (Boolean(wakeRequesterOrigin) && wakeSteerEligible === true)) &&
    isSameReplyToolAuthorityConversation(
      origin
        ? {
            ...snapshot,
            run: {
              ...snapshot.run,
              messageProvider: origin.messageProvider ?? snapshot.run.messageProvider,
              agentAccountId: origin.accountId ?? undefined,
              conversationId: origin.conversationId ?? undefined,
              messageThreadId: origin.messageThreadId ?? undefined,
            },
          }
        : snapshot,
      { ...continuation.caller, messageProvider: ingressChannel },
    ) &&
    completionPrincipalKey &&
    completionPrincipalKey ===
      resolveRequesterPrincipalKey({
        ...continuation.caller,
        messageChannel: continuation.caller.originatingChannel,
      });
  const continuationKind = backgroundOwner
    ? "owner-guidance"
    : matchingProfile
      ? "verified-profile"
      : sharedOwner
        ? "shared-owner"
        : completionRequester
          ? "completion-requester"
          : undefined;
  const allowPendingUserInputAnswer: false | undefined =
    continuationKind &&
    caller &&
    "kind" in caller &&
    (backgroundOwner ||
      sharedOwner ||
      completionRequester ||
      !isSameReplyToolAuthorityConversation(snapshot, caller.caller) ||
      requesterPrincipalKey !==
        resolveRequesterPrincipalKey({
          ...caller.caller,
          messageChannel: caller.caller.originatingChannel,
        }))
      ? false
      : undefined;
  return {
    continuationKind,
    allowPendingUserInputAnswer,
    assertCurrent: () => {
      assertIssuedOperatorAuthority(backgroundOwner);
      if (matchingProfile && !matchingProfile.isCurrent()) {
        throw new MessageInjectionAuthorityError({
          cause: new Error("Requester profile binding is no longer current"),
        });
      }
      sharedOwner?.();
    },
  };
}

export function projectReplyToolAuthorityInput(
  snapshot: ReplyToolAuthorityInput,
  caller: ReplyToolAuthorityCaller | undefined,
  requesterPrincipalKey: string | undefined,
  preserveIncumbentAuthority = false,
  hasWakeRequesterOrigin = false,
): ReplyToolAuthorityInput {
  const continuation = caller && "kind" in caller ? caller : undefined;
  const participant: ReplyToolAuthorityOverlay | ReplyToolAuthorityRequester | undefined =
    caller && "kind" in caller
      ? { ...caller.caller, traceAuthorized: snapshot.run.traceAuthorized === true }
      : caller;
  if (continuation && preserveIncumbentAuthority) {
    return snapshot;
  }
  const incomingRequester =
    participant && !("requesterOrigin" in participant) && participant.allowCollaborativeSteering
      ? resolveRequesterPrincipalKey({
          ...participant,
          messageChannel: participant.originatingChannel,
        })
      : undefined;
  if (
    participant &&
    !("requesterOrigin" in participant) &&
    participant.allowCollaborativeSteering &&
    !isSubagentCompletionTurn(snapshot) &&
    !hasWakeRequesterOrigin &&
    requesterPrincipalKey &&
    incomingRequester &&
    incomingRequester !== requesterPrincipalKey &&
    (!participant.inputProvenance || participant.inputProvenance.kind === "external_user") &&
    isSameReplyToolAuthorityConversation(snapshot, participant)
  ) {
    if (participant.operatorAuthority) {
      assertAdmittedRunOperatorAuthority(participant.operatorAuthority);
    }
    return snapshot;
  }
  const incoming = !participant
    ? snapshot
    : "requesterOrigin" in participant
      ? applyReplyToolAuthorityRequester(snapshot, participant)
      : continuation
        ? applyReplyToolAuthorityCaller(snapshot, participant)
        : applyReplyToolAuthorityOverlay(snapshot, participant);
  if (
    participant &&
    (!requesterPrincipalKey ||
      requesterPrincipalKey !==
        resolveRequesterPrincipalKey({
          ...incoming.run,
          messageChannel: incoming.originatingChannel,
          operatorAuthority: incoming.operatorAuthority,
        }))
  ) {
    throw new MessageInjectionRequesterMismatchError();
  }
  if (continuation && isSameReplyToolAuthorityConversation(snapshot, continuation.caller)) {
    return snapshot;
  }
  return continuation
    ? {
        ...incoming,
        run: {
          ...incoming.run,
          config: captureRuntimeConfig(continuation.config),
          traceAuthorized: snapshot.run.traceAuthorized,
          gatewayUiCommandTarget: snapshot.run.gatewayUiCommandTarget
            ? incoming.run.gatewayUiCommandTarget
            : undefined,
        },
      }
    : incoming;
}

function applyReplyToolAuthorityRequester(
  snapshot: ReplyToolAuthorityInput,
  requester: ReplyToolAuthorityRequester,
): ReplyToolAuthorityInput {
  return {
    ...snapshot,
    run: {
      ...snapshot.run,
      config: captureRuntimeConfig(requester.config),
      requesterOrigin: captureRequesterOrigin(requester),
      conversationToolPolicy: undefined,
      trustedInternalHandoff: undefined,
      inputProvenance: undefined,
      scheduledToolPolicy: undefined,
    },
  };
}

function applyReplyToolAuthorityOverlay(
  snapshot: ReplyToolAuthorityInput,
  overlay: ReplyToolAuthorityOverlay,
): ReplyToolAuthorityInput {
  const projected = applyReplyToolAuthorityCaller(snapshot, overlay);
  return {
    ...projected,
    run: {
      ...projected.run,
      requesterOrigin: captureRequesterOrigin({
        ...overlay,
        operatorProfileId: overlay.operatorAuthority?.profileId,
        sessionKey: snapshot.run.sessionKey,
      }),
      conversationToolPolicy: overlay.conversationToolPolicy,
      inputProvenance: overlay.inputProvenance,
      trustedInternalHandoff: overlay.trustedInternalHandoff,
      scheduledToolPolicy: overlay.scheduledToolPolicy,
      runtimePluginToolGrant: overlay.runtimePluginToolGrant,
    },
  };
}

function applyReplyToolAuthorityCaller(
  snapshot: ReplyToolAuthorityInput,
  overlay: ReplyToolAuthorityOverlay,
): ReplyToolAuthorityInput {
  return {
    ...snapshot,
    originatingChannel: overlay.originatingChannel,
    operatorAuthority: overlay.operatorAuthority,
    toolsAllow: overlay.toolsAllow,
    disableTools: overlay.disableTools,
    run: {
      ...snapshot.run,
      requesterOrigin: undefined,
      permissionMode: overlay.permissionMode,
      toolOverrides: overlay.toolOverrides,
      messageProvider: overlay.messageProvider,
      chatType: overlay.chatType,
      agentAccountId: overlay.agentAccountId,
      conversationId: overlay.conversationId,
      messageThreadId: overlay.messageThreadId,
      groupId: overlay.groupId,
      groupChannel: overlay.groupChannel,
      groupSpace: overlay.groupSpace,
      memberRoleIds: overlay.memberRoleIds,
      spawnedBy: overlay.spawnedBy,
      senderId: overlay.senderId,
      senderName: overlay.senderName,
      senderUsername: overlay.senderUsername,
      senderE164: overlay.senderE164,
      senderIsOwner: overlay.senderIsOwner,
      gitContributorProfileId: overlay.gitContributorProfileId,
      traceAuthorized: overlay.traceAuthorized,
      approvalReviewerDeviceId: overlay.approvalReviewerDeviceId,
      clientCaps: (snapshot.run.clientCaps ?? []).every((cap) => overlay.clientCaps?.includes(cap))
        ? snapshot.run.clientCaps
        : overlay.clientCaps,
      gatewayUiCommandTarget: overlay.gatewayUiCommandTarget,
      toolBindings: overlay.toolBindings,
    },
  };
}

export function resolveInboundReplyToolAuthorityOverlay(params: {
  ctx: RuntimeMsgContext;
  sessionEntry?: Pick<
    SessionEntry,
    "$creatorSession" | "permissionMode" | "spawnedBy" | "toolOverrides"
  >;
  senderIsOwner: boolean;
  operatorAuthority?: AdmittedRunOperatorAuthority;
  toolsAllow?: ToolGrant;
  disableTools: boolean;
}): ReplyToolAuthorityOverlay {
  const { ctx } = params;
  const senderId = normalizeOptionalString(ctx.SenderId);
  const senderE164 = normalizeOptionalString(ctx.SenderE164);
  const overlay: ReplyToolAuthorityOverlay = {
    sessionKey: normalizeOptionalString(ctx.SessionKey),
    operatorAuthority: params.operatorAuthority,
    permissionMode: params.sessionEntry?.permissionMode,
    toolOverrides: params.sessionEntry?.toolOverrides,
    originatingChannel: ctx.OriginatingChannel,
    messageProvider: resolveOriginMessageProvider({
      originatingChannel: ctx.OriginatingChannel,
      provider: ctx.Provider ?? ctx.Surface,
    }),
    chatType: normalizeChatType(ctx.ChatType),
    agentAccountId: ctx.AccountId,
    conversationToolPolicy: ctx.ConversationToolPolicy,
    conversationId: normalizeOptionalString(ctx.ChatId),
    messageThreadId: ctx.MessageThreadId,
    groupId: resolveGroupSessionKey(ctx)?.id,
    groupParentId: normalizeOptionalString(ctx.ThreadParentId),
    groupChannel: normalizeOptionalString(
      ctx.GroupPolicyChannel ?? normalizeOptionalString(ctx.GroupChannel) ?? ctx.GroupSubject,
    ),
    groupSpace: normalizeOptionalString(ctx.GroupSpace),
    memberRoleIds: normalizeArrayBackedTrimmedStringList(ctx.MemberRoleIds),
    spawnedBy: resolveSessionLimitSource(params.sessionEntry).sessionKey,
    senderId:
      senderId ??
      (!senderE164 && shouldUseFromAsSenderFallback({ from: ctx.From, chatType: ctx.ChatType })
        ? normalizeOptionalString(ctx.From)
        : undefined),
    senderAliases: ctx.SenderAliases,
    senderName: normalizeOptionalString(ctx.SenderName),
    senderUsername: normalizeOptionalString(ctx.SenderUsername),
    senderE164,
    senderIsOwner: params.senderIsOwner,
    gitContributorProfileId: getRequesterProfile(ctx)?.id ?? readSessionInputProfileId(ctx),
    inputProvenance: ctx.InputProvenance,
    trustedInternalHandoff: undefined,
    scheduledToolPolicy: undefined,
    runtimePluginToolGrant: undefined,
    toolsAllow: params.toolsAllow,
    disableTools: params.disableTools,
    traceAuthorized:
      params.senderIsOwner || (ctx.GatewayClientScopes ?? []).includes("operator.admin"),
    approvalReviewerDeviceId: normalizeOptionalString(ctx.ApprovalReviewerDeviceId),
    clientCaps: ctx.GatewayClientCaps,
    gatewayUiCommandTarget: ctx.GatewayUiCommandTarget,
    toolBindings: ctx.GatewayRunToolBindings,
  };
  transferRequesterProfile(ctx, overlay);
  bindReplyInputChannel(overlay, ctx.SenderIsBot ? undefined : (ctx.Provider ?? ctx.Surface));
  const ownerAuthority = getCommandOwnerAuthority(ctx);
  if (ownerAuthority) {
    bindCommandOwnerAuthority(overlay, ownerAuthority);
  }
  return overlay;
}

export function captureInboundRequesterOrigin(
  ctx: RuntimeMsgContext,
  sessionKey?: string,
  commandSenderId?: string,
) {
  const overlay = resolveInboundReplyToolAuthorityOverlay({
    ctx,
    senderIsOwner: false,
    disableTools: false,
  });
  return captureRequesterOrigin({
    ...overlay,
    senderId: normalizeOptionalString(ctx.SenderId) ?? commandSenderId ?? overlay.senderId,
    sessionKey: sessionKey ?? ctx.SessionKey,
  });
}

export function captureInboundOwnerOrigin(ctx: RuntimeMsgContext, sessionKey?: string) {
  const requesterOrigin = captureInboundRequesterOrigin(ctx, sessionKey);
  const senderIsOwner = readCommandSenderAdmission(ctx, [], []).grant.owner;
  return isOwnerWebChatTurn({ requesterOrigin, senderIsOwner }) ? requesterOrigin : undefined;
}

export function resolveInboundConversationToolPolicy(params: {
  ctx: RuntimeMsgContext;
  config: OpenClawConfig;
  sessionKey?: string;
  requesterOrigin?: RequesterOrigin;
}) {
  const requesterOrigin =
    params.requesterOrigin ?? captureInboundRequesterOrigin(params.ctx, params.sessionKey);
  const senderIsOwner = readCommandSenderAdmission(params.ctx, [], []).grant.owner;
  return resolveRequesterConversationToolPolicy({
    requesterOrigin,
    requesterIsOwner: isOwnerWebChatTurn({ requesterOrigin, senderIsOwner }),
    config: params.config,
    sessionKey: params.sessionKey ?? params.ctx.SessionKey,
    conversationPolicy: params.ctx.ConversationToolPolicy,
  });
}

export function inboundRequesterRestrictsTools(params: {
  ctx: RuntimeMsgContext;
  config: OpenClawConfig;
  sessionKey?: string;
  userTurnTranscriptRecorder?: UserTurnTranscriptRecorder;
}): boolean {
  const origin =
    readUserTurnRequesterOrigin(params.userTurnTranscriptRecorder) ??
    captureInboundRequesterOrigin(params.ctx, params.sessionKey);
  return (
    toolPolicyRestrictsTools(
      resolveInboundConversationToolPolicy({
        ...params,
        sessionKey: origin?.sessionKey ?? params.sessionKey,
        requesterOrigin: origin,
      }),
    ) ||
    (origin?.senderId
      ? toolPolicyRestrictsTools(
          resolveSenderToolPolicy({
            ...origin,
            config: params.config,
            agentId: resolveSessionAgentId({
              config: params.config,
              sessionKey: params.sessionKey ?? origin.sessionKey,
              fallbackAgentId: params.ctx.AgentId,
            }),
          }),
        )
      : false)
  );
}

function isSubagentCompletionTurn(snapshot: ReplyToolAuthorityInput): boolean {
  const provenance = snapshot.run.inputProvenance;
  return (
    provenance?.kind === "inter_session" &&
    (provenance.sourceTool === "subagent_announce" || provenance.sourceTool === "subagent_settle")
  );
}

function isSameReplyToolAuthorityConversation(
  snapshot: ReplyToolAuthorityInput,
  caller: Pick<
    ReplyToolAuthorityOverlay,
    | "messageProvider"
    | "originatingChannel"
    | "conversationId"
    | "sessionKey"
    | "agentAccountId"
    | "messageThreadId"
  >,
): boolean {
  const execution = snapshot.run;
  const channel = normalizeMessageChannel(execution.messageProvider ?? snapshot.originatingChannel);
  const incomingChannel = normalizeMessageChannel(
    caller.messageProvider ?? caller.originatingChannel,
  );
  const conversationId =
    normalizeOptionalString(execution.conversationId) ??
    (channel && internalSessionConversationId(channel, execution.sessionKey));
  const incomingConversationId =
    normalizeOptionalString(caller.conversationId) ??
    (incomingChannel && internalSessionConversationId(incomingChannel, caller.sessionKey));
  const threadId = stringifyRouteThreadId(execution.messageThreadId);
  const sameConversation =
    conversationId === incomingConversationId ||
    (channel === "discord" && incomingConversationId === threadId);
  return Boolean(
    channel &&
    channel === incomingChannel &&
    conversationId &&
    incomingConversationId &&
    sameConversation &&
    normalizeAccountId(execution.agentAccountId) === normalizeAccountId(caller.agentAccountId) &&
    threadId === stringifyRouteThreadId(caller.messageThreadId),
  );
}
