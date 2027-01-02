import { isDeepStrictEqual } from "node:util";
import { WorkerTaskError } from "@openclaw/worker-runtime";
import type { SessionPermissionMode } from "../../../packages/gateway-protocol/src/schema/sessions-row.js";
import {
  assertAdmittedRunOperatorAuthority,
  type AdmittedRunOperatorAuthority,
} from "../../agents/admitted-run-context.js";
import type { TurnGrant } from "../../agents/admitted-run-operator-authority.types.js";
import { readCurrentMcpRequesterProfileId } from "../../agents/agent-bundle-mcp-webchat-requester.js";
import { prepareAgentDeletionBlocked } from "../../agents/agent-lifecycle-registry.js";
import { resolveAgentConfig, resolveConfiguredAgentId } from "../../agents/agent-scope-config.js";
import type { ModelRef } from "../../agents/model-ref-shared.js";
import { readOperatorModelPolicyMembership } from "../../agents/operator-model-policy.js";
import type { BoundParticipationCeiling } from "../../agents/participation-ceiling.js";
import {
  captureRequesterOrigin,
  hasSameRequesterOrigin,
  resolveRequesterPrincipalKey,
  requesterCreatorProfileId,
  type RequesterOrigin,
} from "../../agents/requester-origin.js";
import { resolveSenderToolPolicy } from "../../agents/sender-tool-policy.js";
import { intersectRuntimeToolGrants as intersectSessionEventToolsAllow } from "../../agents/tool-policy-match.js";
import {
  getGatewayToolCallerIdentity,
  resolveGatewayToolOperatorSelection,
  resolveGatewayToolCallerSteerEligible,
  resolveGatewayToolCallerSteerNarrowed,
  prepareGatewayToolCallerAssertion,
} from "../../agents/tools/gateway-caller-context.js";
import type { BuiltChannelInboundEventContext } from "../../channels/inbound-event/context.types.js";
import { readChannelContextGatewayContextResolver } from "../../channels/message-access/admission-evidence.js";
import { getRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { canonicalizeMainSessionAlias } from "../../config/sessions/main-session.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { isSameSessionOccurrence } from "../../config/sessions/session-archive-undo.js";
import { isSessionDeliveryGenerationUnavailableError } from "../../config/sessions/session-delivery-generation-errors.js";
import {
  composeSessionSourceAssertion,
  type SessionSourceAssertion,
} from "../../config/sessions/session-source-authority.js";
import { sessionToolOverridesEqual } from "../../config/sessions/session-tool-overrides.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { parseToolsBySenderTypedKey } from "../../config/types.tools.js";
import type {
  SavedScheduledRequesterRef,
  ScheduledRequesterRef,
} from "../../cron/execution-context.js";
import {
  admitScheduledRequesterGrant,
  assertProfileSignInRemains,
  decideChannelOwnerPrincipal,
  prepareChannelSenderAdmission,
} from "../../gateway/operator-admission.js";
import { OperatorRefusalError } from "../../gateway/operator-refusal.js";
import { captureChannelOperatorRunAuthority } from "../../gateway/operator-run-authority.js";
import type {
  QueuedOperatorRecoverySource,
  RestartRecoveryOperatorSource,
} from "../../gateway/operator-run-recovery-source.codec.js";
import { captureQueuedOperatorRecoverySource } from "../../gateway/operator-run-recovery-source.js";
import {
  restoreGatewayQueuedOperatorRecovery,
  restoreScheduledAutomationOperator,
  type RestoredGatewayOperatorAuthority,
} from "../../gateway/operator-run-recovery.js";
import { getAgentEventLifecycleGeneration } from "../../infra/agent-events.js";
import { getAgentRunContext } from "../../infra/agent-run-registry.js";
import { lookupCronRunExecSource } from "../../infra/cron-run-exec-source.js";
import { GatewayOperatorAccessUnavailableError } from "../../infra/operator-authority-error.js";
import { listSessionBindingsBySessionAsync } from "../../infra/outbound/session-binding-service.js";
import { classifyGatewayStorageFailure } from "../../infra/sqlite-error-diagnostics.js";
import { channelRouteDedupeKey, stringifyRouteThreadId } from "../../plugin-sdk/channel-route.js";
import { hasActivePluginClaimOwner } from "../../plugins/hook-runner-global.js";
import {
  bindGatewayContextResolver,
  getGatewayContextResolver,
  getInProcessGatewayRequestContext,
  getPluginRuntimeGatewayRequestScope,
} from "../../plugins/runtime/gateway-request-scope.js";
import {
  normalizeAccountId,
  normalizeAgentId,
  parseAgentSessionKey,
  parseSessionDeliveryRoute,
  toAgentStoreSessionKey,
} from "../../routing/session-key.js";
import { chatRef } from "../../sessions/chat-ref.js";
import type { SubagentOrigin } from "../../sessions/owed.js";
import { resolveSessionKeyConversationScope } from "../../sessions/session-conversation-scope.js";
import {
  resolveSessionDispatchKind,
  isCronSessionKey,
  isDashboardSessionKey,
  isSubagentSessionKey,
} from "../../sessions/session-key-utils.js";
import { captureSourcePolicy, restoreSourcePolicy } from "../../sessions/source-policy.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { type ToolGrant, toolGrantNames } from "../../shared/tool-grant.js";
import { readAgentDeletionJournalStatusInWorker } from "../../state/agent-deletion-journal.read.js";
import { deliveryContextFromSession } from "../../utils/delivery-context.read.js";
import { normalizeMessageChannel } from "../../utils/message-channel-core.js";
import { getCommandOwnerAuthority } from "../command-owner-authority.js";
import {
  prepareCommandOwnerAuthority,
  type PreparedCommandOwnerAuthority,
} from "../command-owner-facts.js";
import {
  getRequesterProfile,
  readChannelOperatorRefusal,
  readVerifiedChannelRequester,
} from "../requester-profile.js";
import type { RuntimeMsgContext } from "../templating.js";
import { resolveEffectiveReplyRoute } from "./effective-reply-route.js";
import { resolveElevatedPermissions } from "./reply-elevated.js";
import type { SessionEventSourcePolicy, SessionEventTarget } from "./session-event-contract.js";
import { narrowSessionEventSettings } from "./session-event-policy-inheritance.js";

type InteractionSender = {
  bindingPluginId?: string;
  senderName?: string;
  unavailableProfile?: { conversationSenderKeys: string[] };
};

export type SessionEventInteraction = Readonly<{
  context: BuiltChannelInboundEventContext;
  bindingPluginId?: string;
  reauthorize: () => Promise<false | InteractionSender>;
}>;

function assertInteractionRouteAvailable(bindingPluginId: string | undefined) {
  if (bindingPluginId && hasActivePluginClaimOwner(bindingPluginId)) {
    throw new Error("A plugin handles this conversation. Send a message instead.");
  }
}

type CapturedSessionEventInteraction = SessionEventInteraction & {
  senderName?: string;
  readConfig: typeof getSessionEventRuntimeConfig;
};

const targetScopes = resolveGlobalSingleton(
  Symbol.for("openclaw.sessionEvents.targetScopes"),
  () =>
    new WeakMap<
      SessionEventTarget,
      {
        env?: NodeJS.ProcessEnv;
        operatorAuthority?: AdmittedRunOperatorAuthority;
        operatorSource?: RestartRecoveryOperatorSource;
        queuedRequester?: {
          source: QueuedOperatorRecoverySource;
          liveAuthority: AdmittedRunOperatorAuthority;
        };
        permissionCeiling?: SessionPermissionMode;
        hasOriginatingCaller?: true;
        scheduledOrigin?: true;
        producingRunModel?: ModelRef;
        requesterOrigin?: RequesterOrigin;
        turnSender?: SessionEventSourcePolicy["sender"];
        mcpRequesterProfileId?: string;
        requesterSteerEligible?: true;
        runtimePolicySessionKey?: string;
        commandOwner?: {
          authority: PreparedCommandOwnerAuthority;
          requester: CommandOwnerRequester;
        };
        interaction?: CapturedSessionEventInteraction;
        scheduledRequester?: SessionEventScheduledRequester;
        scheduledFollowup?: boolean;
        scheduledGuest?: SessionEventScheduledGuest;
        deletion?: { agentId: string; isBlocked: () => boolean };
      }
    >(),
);

export function getSessionEventRuntimeConfig() {
  const cfg = getRuntimeConfigSnapshot();
  if (!cfg) {
    throw new Error(
      "Session event admission requires an initialized runtime config; start the Gateway and retry",
    );
  }
  return cfg;
}

export function resolveSessionEventKey(agentId: string, sessionKey: string) {
  const cfg = getSessionEventRuntimeConfig();
  const raw = sessionKey.trim();
  const owner = parseAgentSessionKey(raw)?.agentId;
  if (!raw || (owner && owner !== agentId)) {
    throw new Error("Session event requires an exact session owned by its agent");
  }
  if (raw === "global") {
    return raw;
  }
  return canonicalizeMainSessionAlias({
    cfg,
    agentId,
    sessionKey: toAgentStoreSessionKey({ agentId, requestKey: raw, mainKey: cfg.session?.mainKey }),
  });
}

function hasCurrentInteractionRequester(context: BuiltChannelInboundEventContext): boolean {
  return Boolean(readVerifiedChannelRequester(context)) && !readChannelOperatorRefusal(context);
}

export async function allowsExecReport(
  cfg: ReturnType<typeof getSessionEventRuntimeConfig>,
  agentId: string,
  sessionKey: string,
  entry: SessionEntry | undefined,
) {
  if (
    !entry ||
    entry.incognito ||
    entry.archivedAt !== undefined ||
    isCronSessionKey(sessionKey) ||
    isSubagentSessionKey(sessionKey) ||
    isDashboardSessionKey(sessionKey) ||
    resolveSessionDispatchKind(sessionKey, entry) !== "agent"
  ) {
    return false;
  }
  const [{ resolveSendPolicy }, { resolveVisibleRepliesPolicy }] = await Promise.all([
    import("../../sessions/send-policy.js"),
    import("./dispatch-from-config.harness-defaults.js"),
  ]);
  const route = resolveEffectiveReplyRoute({ ctx: { InternalTurnSource: "event" }, entry });
  if (
    resolveSendPolicy({
      cfg,
      entry,
      sessionKey,
      channel: route.channel,
      chatType: route.chatType,
    }) !== "allow"
  ) {
    return false;
  }
  const { configuredVisibleReplies, harnessDefaultVisibleReplies } =
    await resolveVisibleRepliesPolicy({
      cfg,
      entry,
      sessionKey,
      sessionAgentId: agentId,
      chatType: route.chatType,
      ctx: {
        SessionKey: sessionKey,
        ChatType: route.chatType,
        OriginatingChannel: route.channel,
        OriginatingTo: route.to,
        AccountId: route.accountId,
        CommandAuthorized: false,
      },
    });
  return (configuredVisibleReplies ?? harnessDefaultVisibleReplies) !== "message_tool";
}

export async function captureSessionEventTargetForHost(
  requestedAgentId: string,
  requestedSessionKey: string,
  options: {
    env?: NodeJS.ProcessEnv;
    runtimePolicySessionKey?: string;
    assertCurrent?: () => void;
    assertCaptureCurrent?: () => void;
    requiredQueuedStartScope?: SessionEventTarget["requiredQueuedStartScope"];
    producerPolicy?: SessionEventSourcePolicy;
    restored?: {
      policy: unknown;
      neverSignedIn?: true;
      /** The helper whose result the turn reads. Whoever asked for it may add to that turn. */
      subagent?: Pick<SubagentOrigin, "deliveryContext" | "private">;
    };
    operatorAuthority?: AdmittedRunOperatorAuthority;
    operatorSource?: RestartRecoveryOperatorSource;
    /** Mode of the narrower session whose request this event resumes. */
    permissionCeiling?: SessionPermissionMode;
    interaction?: SessionEventInteraction;
    retainRequesterOwner?: true;
    retainScheduledOrigin?: true;
    scheduledRequester?: SessionEventScheduledRequester["requester"];
    scheduledFollowup?: boolean;
    scheduledGuest?: SessionEventScheduledGuest;
  } = {},
): Promise<SessionEventTarget> {
  const operatorAuthority = options.operatorAuthority;
  const producerPolicy = options.restored
    ? restoreSourcePolicy(
        options.restored.policy,
        operatorAuthority,
        requestedSessionKey,
        options.restored.neverSignedIn,
      )
    : options.producerPolicy;
  if (operatorAuthority) {
    assertAdmittedRunOperatorAuthority(operatorAuthority);
  }
  options.assertCaptureCurrent?.();
  options.assertCurrent?.();
  const agentId = normalizeAgentId(requestedAgentId);
  const sessionKey = resolveSessionEventKey(agentId, requestedSessionKey);
  const cfg = getSessionEventRuntimeConfig();
  let interaction: CapturedSessionEventInteraction | undefined;
  if (options.interaction) {
    const { context, reauthorize } = options.interaction;
    assertInteractionRouteAvailable(options.interaction.bindingPluginId);
    const gateway = readChannelContextGatewayContextResolver(context)?.();
    const destinationChannel = parseSessionDeliveryRoute(sessionKey)?.channel;
    const policyChannel = resolveSessionKeyConversationScope(sessionKey)?.channel;
    if (
      !context.SenderId ||
      !context.AccountId ||
      context.OriginatingChannel !== getPluginRuntimeGatewayRequestScope()?.pluginId ||
      (destinationChannel && destinationChannel !== context.OriginatingChannel) ||
      (policyChannel && policyChannel !== context.OriginatingChannel) ||
      context.AgentId !== agentId ||
      resolveSessionEventKey(agentId, context.SessionKey) !== sessionKey ||
      !gateway ||
      gateway !== getInProcessGatewayRequestContext() ||
      !hasCurrentInteractionRequester(context)
    ) {
      throw new Error("Session event requires a verified channel interaction for its target");
    }
    interaction = {
      context: Object.freeze({ ...context }),
      reauthorize,
      readConfig: () => gateway.getCommittedRuntimeConfig?.() ?? gateway.getRuntimeConfig(),
      senderName: context.SenderName,
    };
  }
  const env = options.env ? { ...options.env } : undefined;
  const storePath = resolveSessionStorePathCore(cfg.session?.store, { agentId, env });
  const generation = getAgentEventLifecycleGeneration();
  const caller = getGatewayToolCallerIdentity();
  const callerAgentMatches = caller?.agentId === agentId;
  const callerRunId = callerAgentMatches ? caller.operationalRunInstance?.runId : undefined;
  const callerRun = callerRunId ? getAgentRunContext(callerRunId) : undefined;
  if (callerAgentMatches) {
    resolveSessionEventKey(agentId, caller.sessionKey);
  }
  const deliver =
    (interaction && !interaction.context.To) ||
    (callerAgentMatches &&
      (caller.sessionEventDelivery === false || callerRun?.sessionEventDelivery === false))
      ? false
      : undefined;
  const scheduledCaller =
    (callerRun?.agentId === agentId && callerRun.sessionEventScheduledOrigin === true) ||
    Boolean(callerRunId && lookupCronRunExecSource(callerRunId)?.agentId === agentId);
  const scheduledOrigin = options.retainScheduledOrigin && scheduledCaller ? true : undefined;
  const producingRunModel = callerAgentMatches ? caller.sessionEventModel : undefined;
  const preparedCaller =
    callerAgentMatches && caller?.operationalRunInstance
      ? prepareGatewayToolCallerAssertion()
      : undefined;
  const assertCaptureCurrent = () => {
    options.assertCaptureCurrent?.();
    options.assertCurrent?.();
    if (!callerAgentMatches || !caller) {
      return;
    }
    if (preparedCaller) {
      preparedCaller.assertCurrent();
    } else {
      caller.receiptAuthority?.();
      if (caller.approvalSignals?.some((signal) => signal.aborted)) {
        throw new Error("Session event producer no longer owns its invocation");
      }
    }
  };
  try {
    assertCaptureCurrent();
    const { withSessionEntryReadOnlyInWorker } =
      await import("../../config/sessions/session-entry-read-runtime.js");
    await readAgentDeletionJournalStatusInWorker(agentId, { env });
    const deletion = { agentId, isBlocked: prepareAgentDeletionBlocked(agentId, { env }) };
    const entry = await withSessionEntryReadOnlyInWorker(
      { agentId, storePath, sessionKey, env },
      assertCaptureCurrent,
      async (read) => {
        if (!read.ok) {
          throw read.error;
        }
        return read.value;
      },
    );
    let toolsAllow: ToolGrant | undefined;
    if (caller && callerAgentMatches) {
      assertCaptureCurrent();
      const sessionScopedSurface =
        caller.sessionEventToolsAllowSessionScoped === true &&
        resolveSessionEventKey(agentId, caller.sessionKey) === sessionKey;
      if (caller.sessionEventToolsAllow && !sessionScopedSurface) {
        if (
          !caller.sessionEventToolsAllowHostPrepared &&
          (toolGrantNames(caller.sessionEventToolsAllow).length > 512 ||
            toolGrantNames(caller.sessionEventToolsAllow).some((name) => name.length > 256))
        ) {
          throw new Error("Session event producer tool surface exceeds the supported bound");
        }
        toolsAllow = intersectSessionEventToolsAllow(caller.sessionEventToolsAllow);
      }
    }
    toolsAllow = intersectSessionEventToolsAllow(toolsAllow, producerPolicy?.toolsAllow);
    const destinationSettings = entry
      ? { permissionMode: entry.permissionMode, toolOverrides: entry.toolOverrides }
      : undefined;
    const savedSettings = producerPolicy?.settings;
    const savedMode = savedSettings?.permissionMode;
    const currentMode = destinationSettings?.permissionMode;
    const producerPolicySettings =
      options.restored && savedSettings
        ? {
            ...savedSettings,
            permissionMode:
              savedMode === "read-only" || (savedMode && currentMode) ? savedMode : currentMode,
          }
        : savedSettings;
    const callerSettings = callerAgentMatches ? caller?.sessionEventSettings : undefined;
    const producerSettings =
      producerPolicySettings && callerSettings
        ? narrowSessionEventSettings(producerPolicySettings, callerSettings)
        : (producerPolicySettings ?? callerSettings);
    const requester =
      options.retainRequesterOwner && callerAgentMatches ? caller?.requesterOrigin : undefined;
    const asker = requester?.asker ?? requester;
    const commandOwner =
      requester?.messageProvider && requester.senderId
        ? await prepareCommandOwnerAuthority(
            cfg,
            {
              channel: requester.messageProvider,
              accountId: requester.accountId ?? undefined,
              senderId: requester.senderId,
              senderE164: requester.senderE164 ?? undefined,
            },
            { env },
          )
        : undefined;
    const { isSubagentEnvelopeSession, isVisibleSpawnedSession } =
      await import("../../agents/subagents/spawn/subagent-capabilities.js");
    const subagent = isSubagentEnvelopeSession(sessionKey, { cfg, entry });
    const hiddenSubagent =
      deliver === undefined &&
      subagent &&
      !isVisibleSpawnedSession(sessionKey, { cfg, entry }) &&
      !(await listSessionBindingsBySessionAsync(sessionKey)).some(
        (binding) => binding.status === "active",
      );
    assertCaptureCurrent();
    const inheritCallerRequester =
      callerAgentMatches && !interaction && !options.scheduledRequester && !options.scheduledGuest;
    const requesterAuthority =
      inheritCallerRequester && !operatorAuthority && !options.operatorSource
        ? resolveGatewayToolOperatorSelection().operatorAuthority
        : undefined;
    const queuedRequester = requesterAuthority
      ? {
          source: captureQueuedOperatorRecoverySource(requesterAuthority) ?? {
            kind: "unavailable" as const,
          },
          liveAuthority: requesterAuthority,
        }
      : undefined;
    const privateParent =
      deliver === false &&
      !subagent &&
      !scheduledCaller &&
      callerAgentMatches &&
      caller.sessionEventDelivery !== false &&
      callerRun?.agentId === agentId &&
      callerRun.privateParentCompletion &&
      !callerRun.replyOwnedByPeerSession &&
      resolveSessionEventKey(agentId, caller.sessionKey) === sessionKey &&
      (await allowsExecReport(cfg, agentId, sessionKey, entry));
    assertCaptureCurrent();
    const target: SessionEventTarget = {
      agentId,
      sessionKey,
      storePath,
      toolsAllow,
      deliver: hiddenSubagent ? false : deliver,
      privateParentCompletion: privateParent ? true : undefined,
      assertCurrent: options.assertCurrent,
      requiredQueuedStartScope: options.requiredQueuedStartScope,
      sessionId: entry?.sessionId ?? "",
      lifecycleRevision: entry?.lifecycleRevision,
      generation,
      deliveryContext: structuredClone(deliveryContextFromSession(entry)),
      chatType: resolveEffectiveReplyRoute({ ctx: { InternalTurnSource: "event" }, entry })
        .chatType,
      groupChannel: entry?.groupChannel,
      settings: producerSettings
        ? narrowSessionEventSettings(producerSettings, destinationSettings)
        : structuredClone(destinationSettings),
    };
    const inheritedOrigin =
      !caller?.requesterOrigin?.conversationId?.trim() &&
      callerRun?.agentId === agentId &&
      callerRun.sessionEventRequesterOrigin &&
      caller?.requesterOrigin &&
      hasSameRequesterOrigin(caller.requesterOrigin, callerRun.sessionEventRequesterOrigin)
        ? callerRun.sessionEventRequesterOrigin
        : undefined;
    const origin = caller?.requesterOrigin?.conversationId?.trim()
      ? caller.requesterOrigin
      : inheritedOrigin;
    const helper = options.restored?.subagent;
    const resultOrigin =
      helper && !helper.private && target.deliver !== false && producerPolicy?.sender
        ? captureRequesterOrigin({
            requesterOrigin: {
              ...producerPolicy.sender,
              sessionKey,
              messageThreadId: helper.deliveryContext?.threadId,
            },
          })
        : undefined;
    const originSessionKey = origin?.sessionKey?.trim();
    const originAgentId = originSessionKey
      ? parseAgentSessionKey(originSessionKey)?.agentId
      : undefined;
    const callerOrigin =
      inheritCallerRequester &&
      origin &&
      originSessionKey &&
      target.deliver !== false &&
      !scheduledCaller &&
      (!originAgentId || originAgentId === agentId) &&
      resolveSessionEventKey(agentId, caller.sessionKey) === sessionKey &&
      resolveSessionEventKey(agentId, originSessionKey) === sessionKey
        ? captureRequesterOrigin({ requesterOrigin: origin })
        : undefined;
    const callerSteerEligible =
      callerOrigin &&
      !options.producerPolicy &&
      (inheritedOrigin
        ? callerRun?.sessionEventRequesterSteerEligible &&
          !resolveGatewayToolCallerSteerNarrowed(caller)
        : resolveGatewayToolCallerSteerEligible(caller));
    const requesterOrigin = resultOrigin ?? callerOrigin;
    const requesterSteerEligible = (
      resultOrigin ? producerPolicy?.requesterMayJoin : callerSteerEligible
    )
      ? (true as const)
      : undefined;
    targetScopes.set(target, {
      env,
      operatorAuthority,
      operatorSource: options.operatorSource,
      scheduledGuest: options.scheduledGuest,
      queuedRequester,
      permissionCeiling: options.permissionCeiling,
      scheduledOrigin,
      producingRunModel,
      requesterOrigin,
      turnSender: producerPolicy?.sender ?? captureSourcePolicy(target, asker).sender,
      mcpRequesterProfileId:
        inheritCallerRequester && resolveSessionEventKey(agentId, caller.sessionKey) === sessionKey
          ? readCurrentMcpRequesterProfileId(caller.webchatMcpRequester)
          : undefined,
      requesterSteerEligible,
      runtimePolicySessionKey:
        options.runtimePolicySessionKey ?? producerPolicy?.runtimePolicySessionKey,
      interaction,
      ...(interaction ||
      options.scheduledRequester ||
      options.scheduledGuest ||
      options.operatorSource ||
      (callerAgentMatches &&
        (resolveRequesterPrincipalKey(caller) ||
          requesterCreatorProfileId(caller?.requesterOrigin)))
        ? { hasOriginatingCaller: true as const }
        : {}),
      ...(options.scheduledRequester
        ? {
            scheduledRequester: { requester: options.scheduledRequester },
            scheduledFollowup: options.scheduledFollowup,
          }
        : {}),
      ...(requester?.messageProvider &&
      requester.senderId &&
      commandOwner?.source &&
      commandOwner.isCurrent(cfg)
        ? {
            commandOwner: {
              authority: commandOwner,
              requester: Object.freeze({
                channel: requester.messageProvider,
                accountId: requester.accountId ?? undefined,
                senderId: requester.senderId,
                senderE164: requester.senderE164 ?? undefined,
              }),
            },
          }
        : {}),
      deletion,
    });
    if (queuedRequester) {
      bindGatewayContextResolver(target, caller?.gatewayContextResolver);
    }
    return target;
  } finally {
    preparedCaller?.release();
  }
}

export function assertSessionEventTargetCurrent(target: SessionEventTarget): void {
  target.assertCurrent?.();
  if (!target.agentId || !target.sessionKey) {
    throw new Error("Session event target has no original owner");
  }
  const cfg = getSessionEventRuntimeConfig();
  resolveConfiguredAgentId(cfg, target.agentId);
  const scope = targetScopes.get(target);
  let deletion = scope?.deletion;
  if (!deletion || deletion.agentId !== target.agentId) {
    deletion = {
      agentId: target.agentId,
      isBlocked: prepareAgentDeletionBlocked(target.agentId, { env: scope?.env }),
    };
    targetScopes.set(target, { ...scope, deletion });
  }
  if (deletion.isBlocked()) {
    throw new Error("Session event owner is being deleted");
  }
}

export async function prepareSessionEventTargetForHost(
  target: SessionEventTarget,
  options: {
    createIfMissing?: true;
    assertAcceptanceCurrent?: () => void;
    recoveringScriptWake?: true;
    scheduledRun?: boolean;
    recoveryGrant?: import("../../plugins/gateway-access-policy.types.js").GatewayAccessGrantRef;
  } = {},
) {
  assertSessionEventTargetCurrent(target);
  if (!target.agentId || !target.sessionKey || !target.storePath) {
    throw new Error("Session event target has no captured destination");
  }
  const { prepareChatLease } = await import("../../config/sessions/session-delivery-generation.js");
  const scope = targetScopes.get(target);
  const env = scope?.env;
  const assertAcceptance = () => {
    options.assertAcceptanceCurrent?.();
    assertSessionEventTargetCurrent(target);
  };
  assertAcceptance();
  let preparation:
    | ReturnType<
        typeof import("../../config/sessions/session-accessor.entry-mutation.js").prepareSessionEntryMutationDatabases
      >
    | undefined;
  if (!target.sessionId && options.createIfMissing) {
    const { prepareSessionEntryMutationDatabases } =
      await import("../../config/sessions/session-accessor.entry-mutation.js");
    assertAcceptance();
    preparation = prepareSessionEntryMutationDatabases(
      [
        {
          scope: {
            agentId: target.agentId,
            storePath: target.storePath,
            sessionKey: target.sessionKey,
            env,
          },
          assertCurrent: assertAcceptance,
        },
      ],
      Promise.resolve(),
    );
  }
  let lease: Awaited<ReturnType<typeof prepareChatLease>> | undefined;
  let restored: RestoredGatewayOperatorAuthority | undefined;
  try {
    try {
      const prepared = await preparation?.preparations[0];
      assertAcceptance();
      prepared?.assertCurrent();
      const { agentId, storePath, sessionKey } = target;
      lease = await prepareChatLease(chatRef({ agentId, storePath, sessionKey }), {
        env,
        ...(target.sessionId ? {} : { absent: true }),
      }).catch((error: unknown) => {
        if (
          options.recoveringScriptWake &&
          isSessionDeliveryGenerationUnavailableError(error) &&
          classifyGatewayStorageFailure(error) === "unavailable"
        ) {
          throw new GatewayOperatorAccessUnavailableError();
        }
        throw error;
      });
      prepared?.assertCurrent();
      assertAcceptance();
    } finally {
      await preparation?.[Symbol.asyncDispose]();
    }
    assertAcceptance();
    lease.assertCurrent();
    const current = lease.readSessionSettings();
    if (current) {
      target.sessionId = current.sessionId;
      target.lifecycleRevision = current.lifecycleRevision;
    }
    if (scope?.operatorSource || scope?.queuedRequester) {
      const context = getInProcessGatewayRequestContext(getGatewayContextResolver(target));
      if (!context) {
        throw new GatewayOperatorAccessUnavailableError();
      }
      const restore = scope.operatorSource
        ? restoreScheduledAutomationOperator
        : restoreGatewayQueuedOperatorRecovery;
      restored = await restore({
        agentId: target.agentId,
        source: scope.operatorSource
          ? {
              kind: "gateway",
              snapshot:
                options.recoveryGrant && !scope.operatorSource.snapshot.grant
                  ? { ...scope.operatorSource.snapshot, grant: options.recoveryGrant }
                  : scope.operatorSource.snapshot,
            }
          : scope.queuedRequester?.source,
        liveAuthority: scope.queuedRequester?.liveAuthority,
        requiredQueuedStartScope: target.requiredQueuedStartScope,
        context,
        assertCurrent: assertAcceptance,
      });
      scope.operatorAuthority = restored.authority;
    }
    if (scope?.scheduledGuest) {
      const { admitCronGuest } = await import("../../gateway/operator-run-recovery.js");
      const { ceiling, scopeLimit } = scope.scheduledGuest;
      const context = getInProcessGatewayRequestContext(getGatewayContextResolver(target));
      restored = await admitCronGuest(
        target.agentId,
        ceiling,
        context,
        "operator.cron",
        scopeLimit,
      );
      assertAcceptance();
      scope.operatorAuthority = restored.authority;
    }
    if (scope?.scheduledRequester) {
      const { requester } = scope.scheduledRequester;
      if (scope.scheduledFollowup && requester.kind === "profile") {
        const context = getInProcessGatewayRequestContext(getGatewayContextResolver(target));
        if (!context) {
          throw new GatewayOperatorAccessUnavailableError();
        }
        await assertProfileSignInRemains(requester.profileId, context);
      }
      const admission = await admitScheduledRequesterGrant(
        getSessionEventRuntimeConfig(),
        target.agentId,
        requester,
        options.recoveryGrant,
        scope.scheduledFollowup === false ? null : "operator.cron",
      ).catch((error: unknown) => {
        if (options.scheduledRun && error instanceof GatewayOperatorAccessUnavailableError) {
          throw new Error(error.message, { cause: error });
        }
        if (options.recoveringScriptWake) {
          if (error instanceof GatewayOperatorAccessUnavailableError) {
            throw error;
          }
          if (
            (error instanceof OperatorRefusalError &&
              error.refusal === "access-check-unavailable") ||
            (requester.kind === "channel" &&
              error instanceof WorkerTaskError &&
              error.code === "overloaded")
          ) {
            throw new GatewayOperatorAccessUnavailableError();
          }
        }
        if (
          requester.kind === "profile" ||
          (error instanceof OperatorRefusalError && error.refusal === "channel-access-ended")
        ) {
          throw options.scheduledRun && error instanceof OperatorRefusalError
            ? new Error(error.message, { cause: error })
            : error;
        }
        return undefined;
      });
      scope.scheduledRequester = {
        requester,
        grant: admission?.grant,
        gatewayAccessGrant: admission?.gatewayAccessGrant,
        principal: admission?.principal,
      };
    }
    if (scope?.commandOwner) {
      const { requester, authority } = scope.commandOwner;
      const config = getSessionEventRuntimeConfig();
      const admitted = await prepareCommandOwnerAuthority(
        config,
        authority.recoveryReference?.version === 1 ? authority.recoveryReference : requester,
      );
      scope.hasOriginatingCaller = true;
      scope.commandOwner =
        admitted.source && admitted.isCurrent(config)
          ? { requester, authority: admitted }
          : undefined;
    }
    const retained = lease;
    const assertTargetCurrent = () => {
      assertSessionEventTargetCurrent(target);
    };
    const assertCurrent = () => {
      assertTargetCurrent();
      retained.assertCurrent();
    };
    const source = composeSessionSourceAssertion(
      [target.assertCurrent, retained.assertCurrent],
      (assertSource) => {
        assertSource();
        assertCurrent();
      },
    );
    Object.assign(assertCurrent, {
      prepareSessionSourceEffect: source.prepareSessionSourceEffect,
      prepareSessionSourceStorageEffect: source.prepareSessionSourceStorageEffect,
    });
    assertCurrent();
    return {
      ...retained,
      assertCurrent,
      release: () => {
        if (scope && restored && scope.operatorAuthority === restored.authority) {
          scope.operatorAuthority = undefined;
        }
        restored?.release();
        retained.release();
      },
      readSessionSettings: () => {
        assertTargetCurrent();
        return retained.readSessionSettings();
      },
      bindCreation: (
        operation: Parameters<typeof retained.bindCreation>[0],
      ): SessionSourceAssertion => {
        assertTargetCurrent();
        const assertCreationCurrent = retained.bindCreation(operation, (binding) => {
          target.sessionId = binding.sessionId;
          target.lifecycleRevision = binding.lifecycleRevision;
        });
        const assertBoundCurrent = () => {
          assertTargetCurrent();
          assertCreationCurrent();
        };
        const boundSource = composeSessionSourceAssertion(
          [target.assertCurrent, assertCreationCurrent],
          (assertSource) => {
            assertSource();
            assertBoundCurrent();
          },
        );
        return Object.assign(assertBoundCurrent, {
          prepareSessionSourceEffect: boundSource.prepareSessionSourceEffect,
          prepareSessionSourceStorageEffect: boundSource.prepareSessionSourceStorageEffect,
        });
      },
    };
  } catch (error) {
    lease?.release();
    restored?.release();
    throw error;
  }
}

export function readSessionEventTargetEnvironment(
  target: SessionEventTarget,
): NodeJS.ProcessEnv | undefined {
  return targetScopes.get(target)?.env;
}

export function readSessionEventTargetOperatorAuthority(
  target: SessionEventTarget,
): AdmittedRunOperatorAuthority | undefined {
  return targetScopes.get(target)?.operatorAuthority;
}

export function readSessionEventTargetPermissionCeiling(
  target: SessionEventTarget,
): SessionPermissionMode | undefined {
  return targetScopes.get(target)?.permissionCeiling;
}

export function readSessionEventInteraction(target: SessionEventTarget) {
  const interaction = targetScopes.get(target)?.interaction;
  if (interaction && !hasCurrentInteractionRequester(interaction.context)) {
    throw new Error("Channel interaction requester is no longer current");
  }
  return interaction;
}

function interactionSenderPolicyChanged(
  context: RuntimeMsgContext,
  refreshed: InteractionSender,
  inbound: typeof import("./reply-tool-authority-inbound.js"),
) {
  if (!refreshed.unavailableProfile && context.SenderName === refreshed.senderName) {
    return false;
  }
  const { AgentId: agentId, Provider: provider } = context;
  if (!agentId || !provider) {
    throw new Error("Channel interaction lost its agent or provider before execution");
  }
  const config = getSessionEventRuntimeConfig();
  const elevated = (ctx: RuntimeMsgContext) =>
    resolveElevatedPermissions({ cfg: config, agentId, ctx, provider }).allowed;
  const elevatedChanged =
    context.SenderName !== refreshed.senderName &&
    elevated(context) !== elevated({ ...context, SenderName: refreshed.senderName });
  const policies = (senderName?: string) => {
    const ctx = { ...context, SenderName: senderName };
    return {
      sender: resolveSenderToolPolicy({
        ...inbound.captureInboundRequesterOrigin(ctx),
        config,
        agentId,
      }),
      conversation: inbound.resolveInboundConversationToolPolicy({ ctx, config }),
    };
  };
  const current = policies(refreshed.senderName);
  if (!refreshed.unavailableProfile) {
    return elevatedChanged || !isDeepStrictEqual(current, policies(context.SenderName));
  }
  const agent = resolveAgentConfig(config, agentId);
  const keys = [
    ...Object.keys(agent?.tools?.toolsBySender ?? {}),
    ...Object.keys(config.tools?.toolsBySender ?? {}),
    ...refreshed.unavailableProfile.conversationSenderKeys,
  ];
  const names = new Set<string>();
  if (context.SenderName) {
    names.add(context.SenderName);
  }
  for (const key of keys) {
    const parsed = parseToolsBySenderTypedKey(key);
    if (parsed?.type === "name") {
      names.add(parsed.value);
    }
  }
  if (
    elevatedChanged ||
    Array.from(names).some((name) => !isDeepStrictEqual(current, policies(name)))
  ) {
    throw new Error(
      "OpenClaw couldn't confirm the sender's tool policy. Try the interaction again.",
    );
  }
  return false;
}

function interactionRights(authority: AdmittedRunOperatorAuthority | undefined) {
  const membership = readOperatorModelPolicyMembership(authority?.modelPolicy);
  if (membership === undefined) {
    throw new Error("Channel interaction model permissions could not be verified");
  }
  return (
    authority && {
      profileId: authority.profileId,
      owner: authority.channelOwner,
      reference: authority.channelRecoverySource?.reference,
      scopes: authority.scopes,
      grant: authority.grant,
      access: authority.gatewayAccessGrant,
      role: authority.rolePolicy,
      membership,
      models: authority.modelPolicy?.models,
    }
  );
}

async function assertInteractionSenderAdmission({
  context,
  readConfig,
}: CapturedSessionEventInteraction) {
  const { OriginatingChannel: channelId, AccountId: accountId, SenderId: senderId } = context;
  const captured = readVerifiedChannelRequester(context);
  if (!captured || !channelId || !accountId || !senderId) {
    throw new Error("Channel interaction requester is no longer current");
  }
  const principal = { channelId, accountId, senderId };
  const config = readConfig();
  const current = await prepareChannelSenderAdmission(
    { ...principal, authentication: "verified" },
    () => config,
  );
  const owner = getCommandOwnerAuthority(context);
  const ownerNow = current.commandOwnerAuthority;
  if (
    Boolean(owner) !== Boolean(ownerNow?.source) ||
    (owner &&
      (!owner.isCurrent() ||
        !ownerNow?.isCurrent(config) ||
        (owner.recoveryReference?.version === 1 &&
          !isDeepStrictEqual(owner.recoveryReference, ownerNow.recoveryReference))))
  ) {
    throw new Error("Channel interaction owner access ended before execution");
  }
  const operator = current.operatorAuthority;
  const configuredOwner = decideChannelOwnerPrincipal(config, principal);
  const original = getRequesterProfile(context)?.operatorAuthority ?? owner?.operatorAuthority;
  if (
    readConfig() !== config ||
    !hasCurrentInteractionRequester(context) ||
    captured.profileId !== (current.requester?.linked.profileId ?? null) ||
    (current.requester && !current.requester.isCurrent()) ||
    !operator ||
    (!configuredOwner &&
      (operator.state === "denied" ||
        (operator.state === "linked" && !operator.isCurrent(config)))) ||
    (original && "refusal" in original)
  ) {
    throw new Error("Channel interaction requester is no longer current");
  }
  const admitted =
    configuredOwner ??
    (operator.state === "linked"
      ? { ...operator.operatorProfile, recoveryReference: operator.recoveryReference }
      : undefined);
  const fresh =
    admitted && captureChannelOperatorRunAuthority({ ...admitted, getRuntimeConfig: () => config });
  if (!isDeepStrictEqual(interactionRights(original), interactionRights(fresh))) {
    throw new Error("Channel interaction permissions changed before execution");
  }
}

export async function reauthorizeSessionEventInteraction(
  interaction: CapturedSessionEventInteraction,
  admitted: RuntimeMsgContext,
) {
  const inbound = await import("./reply-tool-authority-inbound.js");
  const refreshed = await interaction.reauthorize();
  if (!refreshed) {
    throw new Error("Channel interaction access ended before execution");
  }
  await assertInteractionSenderAdmission(interaction);
  assertInteractionRouteAvailable(refreshed.bindingPluginId);
  const changed = interactionSenderPolicyChanged(admitted, refreshed, inbound);
  interaction.senderName = refreshed.senderName;
  admitted.SenderName = refreshed.senderName;
  return changed;
}

export function readSessionEventTargetScheduledRequesterRef(
  target: SessionEventTarget,
): SavedScheduledRequesterRef | undefined {
  const scope = targetScopes.get(target);
  if (scope?.scheduledGuest) {
    const { ceiling, scopeLimit } = scope.scheduledGuest;
    return { kind: "profile", profileId: ceiling.profileId, scopeLimit };
  }
  return scope?.operatorSource
    ? { kind: "operator-source", source: scope.operatorSource }
    : scope?.scheduledRequester?.requester;
}

export function readSessionEventTargetScheduledOrigin(
  target: SessionEventTarget,
): true | undefined {
  return targetScopes.get(target)?.scheduledOrigin;
}

export function setSessionEventTargetProducingRunModel(
  target: SessionEventTarget,
  producingRunModel: ModelRef | undefined,
): void {
  targetScopes.set(target, { ...targetScopes.get(target)!, producingRunModel });
}

export function readSessionEventTargetProducingRunModel(
  target: SessionEventTarget,
): ModelRef | undefined {
  return targetScopes.get(target)?.producingRunModel;
}

export function readSessionEventTargetRequesterOrigin(
  target: SessionEventTarget,
): RequesterOrigin | undefined {
  return targetScopes.get(target)?.requesterOrigin;
}

export const readSessionEventTargetTurnSender = (target: SessionEventTarget) =>
  targetScopes.get(target)?.turnSender;

export const readSessionEventTargetMcpRequesterProfileId = (target: SessionEventTarget) =>
  targetScopes.get(target)?.mcpRequesterProfileId;

export function readSessionEventTargetRequesterSteerEligible(
  target: SessionEventTarget,
): true | undefined {
  return targetScopes.get(target)?.requesterSteerEligible;
}

export function readSessionEventTargetRuntimePolicySessionKey(
  target: SessionEventTarget,
): string | undefined {
  return targetScopes.get(target)?.runtimePolicySessionKey;
}

type SessionEventScheduledGuest = Readonly<{
  ceiling: BoundParticipationCeiling;
  scopeLimit?: readonly string[];
}>;

export type SessionEventScheduledRequester = Readonly<{
  requester: Extract<ScheduledRequesterRef, { kind: "channel" | "profile" }>;
  grant?: TurnGrant;
  gatewayAccessGrant?: AdmittedRunOperatorAuthority["gatewayAccessGrant"];
  principal?: NonNullable<Awaited<ReturnType<typeof admitScheduledRequesterGrant>>>["principal"];
}>;

export function readSessionEventTargetScheduledRequester(
  target: SessionEventTarget,
): SessionEventScheduledRequester | undefined {
  return targetScopes.get(target)?.scheduledRequester;
}

export function hasSessionEventOriginatingCaller(target: SessionEventTarget): boolean {
  return Boolean(
    targetScopes.get(target)?.hasOriginatingCaller ||
    readSessionEventTargetOperatorAuthority(target),
  );
}

export type CommandOwnerRequester = Readonly<{
  channel: string;
  accountId?: string;
  senderId: string;
  senderE164?: string;
}>;

export function readSessionEventTargetCommandOwner(
  target: SessionEventTarget,
): { authority: PreparedCommandOwnerAuthority; requester: CommandOwnerRequester } | undefined {
  return targetScopes.get(target)?.commandOwner;
}

function commandOwnerRequesterKey(target: SessionEventTarget): string | undefined {
  const requester = targetScopes.get(target)?.commandOwner?.requester;
  return requester
    ? JSON.stringify([
        requester.channel,
        requester.accountId ?? null,
        requester.senderId,
        requester.senderE164 ?? null,
      ])
    : undefined;
}

/** The original target with the conversation and permission of a new check. All its limits stay. */
export function renewSessionEventTargetForHost(
  original: SessionEventTarget,
  admitted: SessionEventTarget,
): SessionEventTarget {
  const renewed: SessionEventTarget = {
    ...original,
    sessionId: admitted.sessionId,
    lifecycleRevision: admitted.lifecycleRevision,
    generation: admitted.generation,
    assertCurrent: admitted.assertCurrent,
    settings: narrowSessionEventSettings(original.settings, admitted.settings),
    toolsAllow: intersectSessionEventToolsAllow(original.toolsAllow, admitted.toolsAllow),
    deliver: admitted.deliver === false ? false : original.deliver,
    privateParentCompletion:
      admitted.deliver === false ? undefined : original.privateParentCompletion,
  };
  targetScopes.set(renewed, {
    ...targetScopes.get(original),
    operatorAuthority: targetScopes.get(admitted)?.operatorAuthority,
    queuedRequester: undefined,
  });
  bindGatewayContextResolver(renewed, getGatewayContextResolver(admitted));
  return renewed;
}

export function combineSessionEventTargetsForHost(
  targets: readonly SessionEventTarget[],
): SessionEventTarget {
  const first = targets[0];
  if (!first) {
    throw new Error("Session event batch requires a captured destination");
  }
  const retained = [...targets];
  const route = channelRouteDedupeKey(first.deliveryContext);
  for (const target of retained) {
    if (
      target.agentId !== first.agentId ||
      target.sessionKey !== first.sessionKey ||
      target.storePath !== first.storePath ||
      !isSameSessionOccurrence(target, first) ||
      target.chatType !== first.chatType ||
      targetScopes.get(target)?.interaction !== targetScopes.get(first)?.interaction ||
      targetScopes.get(target)?.operatorSource !== targetScopes.get(first)?.operatorSource ||
      targetScopes.get(target)?.scheduledGuest !== targetScopes.get(first)?.scheduledGuest ||
      targetScopes.get(target)?.queuedRequester?.liveAuthority !==
        targetScopes.get(first)?.queuedRequester?.liveAuthority ||
      targetScopes.get(target)?.permissionCeiling !== targetScopes.get(first)?.permissionCeiling ||
      readSessionEventTargetOperatorAuthority(target) !==
        readSessionEventTargetOperatorAuthority(first) ||
      hasSessionEventOriginatingCaller(target) !== hasSessionEventOriginatingCaller(first) ||
      readSessionEventTargetScheduledOrigin(target) !==
        readSessionEventTargetScheduledOrigin(first) ||
      readSessionEventTargetRuntimePolicySessionKey(target) !==
        readSessionEventTargetRuntimePolicySessionKey(first) ||
      commandOwnerRequesterKey(target) !== commandOwnerRequesterKey(first) ||
      !isDeepStrictEqual(
        readSessionEventTargetTurnSender(target),
        readSessionEventTargetTurnSender(first),
      ) ||
      readSessionEventTargetMcpRequesterProfileId(target) !==
        readSessionEventTargetMcpRequesterProfileId(first) ||
      readSessionEventTargetScheduledRequester(target) !==
        readSessionEventTargetScheduledRequester(first) ||
      channelRouteDedupeKey(target.deliveryContext) !== route
    ) {
      throw new Error(
        "Session event batch has different captured destinations or requester authority",
      );
    }
  }
  const assertCurrent = () => {
    for (const target of retained) {
      assertSessionEventTargetCurrent(target);
    }
  };
  assertCurrent();
  const combined: SessionEventTarget = {
    ...first,
    deliveryContext: structuredClone(first.deliveryContext),
    assertCurrent,
    settings: retained.reduce(
      (settings, target) => narrowSessionEventSettings(settings, target.settings),
      first.settings,
    ),
    toolsAllow: intersectSessionEventToolsAllow(...retained.map((target) => target.toolsAllow)),
    deliver: retained.some((target) => target.deliver === false) ? false : first.deliver,
    privateParentCompletion: retained.every((target) => target.privateParentCompletion)
      ? true
      : undefined,
  };
  const firstOrigin = readSessionEventTargetRequesterOrigin(first);
  const requesterOrigin =
    combined.deliver !== false &&
    firstOrigin &&
    retained.every((t) => {
      const next = readSessionEventTargetRequesterOrigin(t);
      return (
        next !== undefined &&
        hasSameRequesterOrigin(firstOrigin, next) &&
        normalizeMessageChannel(firstOrigin.messageProvider) ===
          normalizeMessageChannel(next.messageProvider) &&
        normalizeAccountId(firstOrigin.accountId) === normalizeAccountId(next.accountId) &&
        firstOrigin.conversationId?.trim() === next.conversationId?.trim() &&
        stringifyRouteThreadId(firstOrigin.messageThreadId) ===
          stringifyRouteThreadId(next.messageThreadId)
      );
    })
      ? firstOrigin
      : undefined;
  targetScopes.set(combined, {
    ...targetScopes.get(first),
    requesterOrigin,
    requesterSteerEligible:
      requesterOrigin &&
      retained.every((target) => targetScopes.get(target)?.requesterSteerEligible === true)
        ? true
        : undefined,
  });
  bindGatewayContextResolver(combined, getGatewayContextResolver(first));
  return combined;
}

export { intersectRuntimeToolGrants as intersectSessionEventToolsAllow } from "../../agents/tool-policy-match.js";

export function assertSessionEventSettingsCurrent(
  admitted: SessionEventTarget["settings"],
  current: SessionEventTarget["settings"],
): void {
  const narrowed = narrowSessionEventSettings(admitted, current);
  if (
    admitted?.permissionMode !== narrowed.permissionMode ||
    !sessionToolOverridesEqual(admitted?.toolOverrides, narrowed.toolOverrides)
  ) {
    throw new Error(
      "Session event permissions were restricted; start a new turn under the current policy.",
    );
  }
}
