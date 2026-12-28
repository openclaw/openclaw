import { resolveConfiguredAgentId } from "../../agents/agent-scope-config.js";
import { scheduledKnowledgeScribeBindings } from "../../agents/knowledge-scribe-scope.js";
import {
  captureRequesterOrigin,
  type RequesterOrigin,
  type UnknownPolicyFact,
} from "../../agents/requester-origin.js";
import { getLoadedChannelPluginForRead } from "../../channels/plugins/registry-loaded.js";
import { channelHasSpaces } from "../../config/sessions/conversation-route-context.js";
import { resolveGroupSessionKey } from "../../config/sessions/group.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import type { SessionCreatedActor } from "../../config/sessions/session-entry-provenance.js";
import type { SessionSourceAssertion } from "../../config/sessions/session-source-authority.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  readCronOperatorSnapshot,
  resolveCronCreatorSandbox,
} from "../../cron/operator-source-snapshot.js";
import { createCronExecutionId } from "../../cron/run-id.js";
import { cronRunAcceptance } from "../../infra/agent-run-registry.automation.js";
import {
  execRequestAbortSignal,
  readExecRequestOwners,
  withExecRequestOwners,
  type ExecRequestOwner,
} from "../../infra/exec-request-context.js";
import {
  resolveSystemEventQueueKey,
  withSystemEventOwner,
} from "../../infra/system-event-ownership.js";
import {
  claimSystemEventTurn,
  enqueueRequiredSystemEventEntry,
} from "../../infra/system-events.js";
import { channelRouteTargetsMatchExact } from "../../plugin-sdk/channel-route.js";
import { normalizeAccountId } from "../../routing/account-id.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import { CRON_EXECUTION_SOURCE_TOOL } from "../../sessions/input-provenance.js";
import { resolveSessionKeyConversationScope } from "../../sessions/session-conversation-scope.js";
import { isSubagentSessionKey, normalizeSessionPeerId } from "../../sessions/session-key-utils.js";
import type { UserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.types.js";
import type { DeliveryContext } from "../../utils/delivery-context.types.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../../utils/message-channel.js";
import { bindCommandOwnerAuthority, getCommandOwnerAuthority } from "../command-owner-authority.js";
import { transferRequesterProfile } from "../requester-profile.js";
import type { MsgContext } from "../templating.js";
import { normalizeEffectiveReplyTarget } from "./effective-reply-route.js";
import type { SessionEventOptions, SessionEventTarget } from "./session-event-contract.js";
import { captureSessionEventConfigPolicy } from "./session-event-policy.js";
import {
  getSessionEventRuntimeConfig,
  readSessionEventInteraction,
  readSessionEventTargetCommandOwner,
  readSessionEventTargetEnvironment,
  readSessionEventTargetOperatorAuthority,
  readSessionEventTargetRuntimePolicySessionKey,
  readSessionEventTargetScheduledRequester,
  resolveSessionEventKey,
} from "./session-event-target.js";
import { setChannelSourceTurnId } from "./source-turn-id.js";

function prepareSessionEventInput(text: string, options: SessionEventOptions) {
  const operatorAuthority = options.expectedTarget
    ? readSessionEventTargetOperatorAuthority(options.expectedTarget)
    : undefined;
  const cfg = getSessionEventRuntimeConfig();
  const agentId = normalizeAgentId(options.agentId);
  resolveConfiguredAgentId(cfg, agentId);
  const sessionKey = resolveSessionEventKey(agentId, options.sessionKey);
  if (!text.trim()) {
    throw new Error("Session event text must not be empty");
  }
  const env = options.expectedTarget
    ? readSessionEventTargetEnvironment(options.expectedTarget)
    : undefined;
  const storePath =
    options.expectedTarget?.storePath ??
    resolveSessionStorePathCore(cfg.session?.store, { agentId, env });
  if (
    options.expectedTarget &&
    ((options.expectedTarget.agentId && options.expectedTarget.agentId !== agentId) ||
      (options.expectedTarget.sessionKey && options.expectedTarget.sessionKey !== sessionKey))
  ) {
    throw new Error(
      "Session event destination was reset or replaced while its producer was running",
    );
  }
  return { cfg, agentId, sessionKey, env, storePath, operatorAuthority };
}

export function prepareSessionEventOccurrence(text: string, options: SessionEventOptions) {
  options.assertCurrent?.();
  options.expectedTarget?.assertCurrent?.();
  const context = prepareSessionEventInput(text, options);
  const acceptanceAssertion = cronRunAcceptance(
    context.sessionKey,
    options.assertAcceptanceCurrent,
  );
  const controller = new AbortController();
  const execRequestOwners = resolveSessionEventExecRequestOwners(options);
  const requestSignal = execRequestAbortSignal(execRequestOwners, options.abortSignal);
  const signal = AbortSignal.any(
    [requestSignal, controller.signal, context.operatorAuthority?.signal].filter(
      (value): value is AbortSignal => Boolean(value),
    ),
  );
  signal.throwIfAborted();
  const route = structuredClone(options.deliveryContext ?? options.expectedTarget?.deliveryContext);
  const claim = claimSessionEventOccurrenceInput({
    text,
    options,
    sessionKey: context.sessionKey,
    agentId: context.agentId,
    route,
    execRequestOwners,
    cancel: (abortReason?: Error) => controller.abort(abortReason),
  });
  let releaseOperatorAuthority: (() => void) | undefined;
  try {
    releaseOperatorAuthority = context.operatorAuthority?.retain?.();
  } catch (error) {
    claim.ownership.cancel();
    throw error;
  }
  return {
    context,
    acceptanceAssertion,
    controller,
    execRequestOwners,
    signal,
    route,
    claim,
    releaseOperatorAuthority,
    configPolicy: captureSessionEventConfigPolicy(
      context.cfg,
      context.agentId,
      options.scheduledAutomation?.job,
    ),
  };
}

export async function stageSessionEventInput(
  recorder: UserTurnTranscriptRecorder,
  runId: string,
  assertCurrent: SessionSourceAssertion,
  readmissionAttempt: number,
  recovery?: Pick<
    Parameters<NonNullable<UserTurnTranscriptRecorder["stageApproved"]>>[0],
    "scriptWakeOrigin" | "recoverQueuedInput"
  >,
): Promise<void> {
  if (
    !recorder.stageApproved ||
    !(await recorder.stageApproved({
      ...recovery,
      runId,
      assertCurrent,
      retryCancelled: readmissionAttempt > 0,
    }))
  ) {
    throw new Error("Session event input was not durably admitted");
  }
}

function claimSessionEventOccurrenceInput(params: {
  text: string;
  options: SessionEventOptions;
  sessionKey: string;
  agentId: string;
  route?: DeliveryContext;
  execRequestOwners?: readonly ExecRequestOwner[];
  cancel: () => void;
}) {
  const { text, options, sessionKey, agentId, route, execRequestOwners, cancel } = params;
  if (options.preserveOccurrenceOnRejection && !options.occurrences?.length) {
    throw new Error("Preserving a rejected event requires its original queued occurrence");
  }
  if (
    options.occurrences &&
    options.occurrences.map((event) => event.text).join("\n") !== text.trim()
  ) {
    throw new Error("Session event occurrence text changed before admission");
  }
  const freshOccurrence = options.occurrences
    ? undefined
    : enqueueRequiredSystemEventEntry(
        text,
        withExecRequestOwners(
          withSystemEventOwner(
            {
              sessionKey,
              contextKey: options.contextKey,
              deliveryContext: route,
            },
            agentId,
          ),
          execRequestOwners,
        ),
        {
          occurrenceId:
            (options.recoverScriptWake?.row ?? options.recoverQueuedInput)?.run_id ??
            (options.source === "plugin" ? options.sourceTurnId : undefined),
          allowDuplicate:
            (options.source === "plugin" && Boolean(options.sourceTurnId)) ||
            (options.source !== "plugin" && options.source !== "tool_handoff") ||
            !options.contextKey?.trim(),
        },
      );
  const occurrences = options.occurrences
    ? [...options.occurrences]
    : freshOccurrence
      ? [freshOccurrence]
      : [];
  const occurrence = occurrences[0];
  if (!occurrence?.id || occurrences.some((event) => !event.id)) {
    throw new Error("Session event was not enqueued: an identical occurrence is already pending");
  }
  const occurrenceId = occurrence.id;
  const eventText = occurrences.map((event) => event.text).join("\n");
  const ownership = claimSystemEventTurn(
    resolveSystemEventQueueKey(sessionKey, agentId),
    occurrences,
    cancel,
    agentId,
  );
  if (!ownership) {
    throw new Error("Session event occurrence no longer available for admission");
  }
  return { occurrence, occurrences, occurrenceId, eventText, ownership };
}

function resolveSessionEventExecRequestOwners(options: Pick<SessionEventOptions, "occurrences">) {
  return options.occurrences
    ? [
        ...new Set(
          options.occurrences.flatMap(
            (occurrence) =>
              readExecRequestOwners(occurrence) ?? readExecRequestOwners(options) ?? [],
          ),
        ),
      ]
    : readExecRequestOwners(options);
}

export function buildSessionEventContext(params: {
  cfg: OpenClawConfig;
  agentId: string;
  sessionKey: string;
  text: string;
  options: Pick<
    SessionEventOptions,
    | "source"
    | "sourceTurnId"
    | "internalPluginId"
    | "sourceRunId"
    | "restartRequesterFacts"
    | "completedToolCall"
    | "mcpTask"
    | "scheduledAutomation"
    | "memoryImport"
    | "recoverScriptWake"
    | "recoverQueuedInput"
    | "groupSpace"
    | "groupParentId"
    | "groupChannel"
  >;
  readmissionAttempt?: number;
  occurrenceId: string;
  deliveryContext?: DeliveryContext;
  target: SessionEventTarget;
  assertCurrent: SessionSourceAssertion;
  automationCreator?: SessionCreatedActor;
}): MsgContext {
  const { agentId, sessionKey, text, options, occurrenceId, deliveryContext, target } = params;
  const automation = options.scheduledAutomation;
  const sessionRoute =
    channelRouteTargetsMatchExact({ left: deliveryContext, right: target.deliveryContext }) ||
    (!target.deliveryContext &&
      deliveryContext?.channel === INTERNAL_MESSAGE_CHANNEL &&
      deliveryContext.to === sessionKey);
  const ctx: MsgContext = {
    AgentId: agentId,
    SessionKey: sessionKey,
    RuntimePolicySessionKey: readSessionEventTargetRuntimePolicySessionKey(target),
    Body: text,
    BodyForAgent: text,
    InternalTurnSource: "event",
    GatewayRunToolBindings:
      options.source === "restart" && options.memoryImport
        ? { knowledge_scribe: options.memoryImport }
        : scheduledKnowledgeScribeBindings(automation?.job),
    BodyForCommands: "",
    CommandBody: "",
    RawBody: "",
    CommandAuthorized: false,
    InputProvenance: {
      kind: "internal_system",
      sourceTool: automation ? CRON_EXECUTION_SOURCE_TOOL : options.source,
      ...(options.source === "plugin" && options.internalPluginId
        ? { internalPluginId: options.internalPluginId }
        : {}),
      ...(!automation && options.source === "tool_handoff" && options.completedToolCall
        ? { completedToolCall: options.completedToolCall }
        : {}),
      ...(options.source === "exec" && options.mcpTask ? { mcpTask: options.mcpTask } : {}),
      ...(automation && automation.job.state.runningAtMs !== undefined
        ? {
            jobId: automation.job.id,
            runId: createCronExecutionId(automation.job.id, automation.job.state.runningAtMs),
            sourceSessionKey: sessionKey,
          }
        : options.sourceRunId
          ? { runId: options.sourceRunId }
          : {}),
    },
    ChatType: sessionRoute ? target.chatType : undefined,
    GroupSpace: options.groupSpace,
    ThreadParentId: options.groupParentId,
    GroupChannel: options.groupChannel,
    Surface: deliveryContext?.channel ?? INTERNAL_MESSAGE_CHANNEL,
    Provider: deliveryContext?.channel ?? INTERNAL_MESSAGE_CHANNEL,
    OriginatingChannel: deliveryContext?.channel,
    OriginatingTo: deliveryContext?.to,
    AccountId: deliveryContext?.accountId,
    MessageThreadId: deliveryContext?.threadId,
    MessageSid: params.readmissionAttempt
      ? `${occurrenceId}:readmission-${params.readmissionAttempt}`
      : occurrenceId,
  };
  const captured = readSessionEventInteraction(target);
  if (captured) {
    const interaction = captured.context;
    if (
      options.source !== "plugin" ||
      !channelRouteTargetsMatchExact({
        left: deliveryContext,
        right: {
          channel: interaction.OriginatingChannel,
          accountId: interaction.AccountId,
          to: interaction.To || undefined,
          threadId: interaction.MessageThreadId,
        },
      })
    ) {
      throw new Error("Session event does not match the captured channel interaction");
    }
    ctx.SenderId = interaction.SenderId;
    ctx.SenderName = captured.senderName;
    ctx.ChatType = interaction.ChatType;
    ctx.ChatId = interaction.ChatId;
    if (interaction.To) {
      ctx.NativeChannelId = interaction.NativeChannelId;
    } else {
      ctx.OriginatingTo = "";
    }
    ctx.From = interaction.From;
    ctx.GroupSpace = interaction.GroupSpace;
    ctx.GroupChannel = interaction.GroupSubject;
    ctx.ThreadParentId = interaction.ThreadParentId;
    transferRequesterProfile(interaction, ctx);
    const owner = getCommandOwnerAuthority(interaction);
    if (owner) {
      bindCommandOwnerAuthority(ctx, owner);
    }
  }
  const creatorSandbox =
    automation &&
    resolveCronCreatorSandbox(params.cfg, {
      actor: "automationCreator" in params ? params.automationCreator : automation.job.createdActor,
      snapshot: readCronOperatorSnapshot(automation.job),
      operatorAuthority: automation.operatorAuthority,
    });
  if (automation && (!target.sessionId || creatorSandbox)) {
    ctx.SessionCreation = {
      via: "cron",
      actor: automation.job.createdActor ?? { type: "system" },
      sandbox: creatorSandbox,
      ...(!target.sessionId
        ? { skillLibrarySelections: automation.job.skillLibrarySelections }
        : {}),
    };
  }
  const operatorAuthority = automation
    ? automation.operatorAuthority
    : options.source === "plugin" ||
        options.source === "exec" ||
        options.source === "tool_handoff" ||
        options.source === "restart" ||
        options.source === "cron" ||
        options.source === "cron_failure_repair"
      ? readSessionEventTargetOperatorAuthority(target)
      : undefined;
  const scheduled = readSessionEventTargetScheduledRequester(target);
  const requesterPrincipal =
    scheduled?.requester.kind === "channel"
      ? {
          channelId: scheduled.requester.requester.channel,
          accountId: normalizeAccountId(scheduled.requester.requester.accountId),
          senderId: scheduled.requester.requester.senderId,
        }
      : undefined;
  if (operatorAuthority?.grant.owner) {
    bindCommandOwnerAuthority(ctx, {
      operatorAuthority,
      isCurrent: () => {
        params.assertCurrent();
        return true;
      },
      successor: {
        operatorAuthority,
        isCurrent: () => true,
      },
    });
  } else if (scheduled?.grant?.owner) {
    bindCommandOwnerAuthority(ctx, {
      channelPrincipal: requesterPrincipal,
      isCurrent: () => {
        params.assertCurrent();
        return true;
      },
      successor: {
        channelPrincipal: requesterPrincipal,
        isCurrent: () => {
          params.assertCurrent();
          return true;
        },
      },
    });
  } else {
    const commandOwner = readSessionEventTargetCommandOwner(target);
    if (commandOwner) {
      const { authority, requester } = commandOwner;
      const channelPrincipal = {
        channelId: requester.channel,
        accountId: normalizeAccountId(requester.accountId),
        senderId: requester.senderId,
      };
      bindCommandOwnerAuthority(ctx, {
        channelPrincipal,
        recoveryReference: authority.recoveryReference,
        isCurrent: () => {
          params.assertCurrent();
          return true;
        },
        successor: {
          channelPrincipal,
          recoveryReference: authority.recoveryReference,
          isCurrent: () => {
            params.assertCurrent();
            return true;
          },
        },
      });
      if (
        deliveryContext?.channel === requester.channel &&
        normalizeAccountId(deliveryContext.accountId) === normalizeAccountId(requester.accountId)
      ) {
        ctx.SenderId = requester.senderId;
        ctx.SenderE164 = requester.senderE164;
      }
    }
  }
  // A resumed turn keeps its requester's sender so sender-keyed tool policy still applies.
  // Only on that sender's channel account, where the raw id names the same person.
  const restartSender =
    options.source === "restart" && !isSubagentSessionKey(sessionKey)
      ? (operatorAuthority?.channelOwner ?? operatorAuthority?.channelRecoverySource?.sender)
      : undefined;
  if (restartSender) {
    const facts = options.restartRequesterFacts;
    const ownAccount =
      deliveryContext?.channel === restartSender.channelId &&
      normalizeAccountId(deliveryContext.accountId) === normalizeAccountId(restartSender.accountId);
    if (ownAccount) {
      ctx.SenderId = restartSender.senderId;
      ctx.SenderAliases = facts?.senderAliases && [...facts.senderAliases];
    }
    const route =
      deliveryContext?.channel === INTERNAL_MESSAGE_CHANNEL ? undefined : deliveryContext;
    if (route?.channel && route.to) {
      ctx.ChatType ??= getLoadedChannelPluginForRead(
        route.channel,
      )?.messaging?.inferTargetChatType?.({ to: route.to });
    }
    const replyChat = normalizeEffectiveReplyTarget(route?.to, route?.channel);
    const savedChat =
      ownAccount && (ctx.ChatType === undefined || ctx.ChatType === "direct")
        ? facts?.conversationId
        : undefined;
    if (
      savedChat &&
      (!replyChat ||
        [savedChat, restartSender.senderId].some(
          (id) => normalizeEffectiveReplyTarget(id, restartSender.channelId) === replyChat,
        ))
    ) {
      ctx.ChatId = savedChat;
      ctx.ChatType = "direct";
    } else if (replyChat && ctx.ChatType === "direct") {
      ctx.ChatId = replyChat;
    } else if (ownAccount && repliesToGroup(ctx, facts?.groupId)) {
      ctx.GroupSpace ??= facts?.groupSpace;
      ctx.ThreadParentId ??= facts?.groupParentId;
    }
  }
  setChannelSourceTurnId(
    ctx,
    (options.recoverScriptWake?.row ?? options.recoverQueuedInput)?.idempotency_key ??
      options.sourceTurnId,
  );
  return ctx;
}

/** Whether the turn replies to this group and its own tool policy lookup finds that group. */
function repliesToGroup(ctx: MsgContext, groupId: string | undefined): boolean {
  if (!groupId || ctx.ChatType === "direct") {
    return false;
  }
  const group = resolveGroupSessionKey(ctx);
  if (!group && !resolveSessionKeyConversationScope(ctx.SessionKey)) {
    return false;
  }
  return (
    group?.id === groupId ||
    [undefined, ctx.MessageThreadId].some(
      (threadId) =>
        normalizeSessionPeerId({
          channel: ctx.Provider,
          peerKind: group?.chatType ?? ctx.ChatType,
          peerId: normalizeEffectiveReplyTarget(ctx.OriginatingTo, ctx.Provider, threadId),
        }) === groupId,
    )
  );
}

export function resolveRestartToolPolicyCeiling(
  ctx: MsgContext,
  options: Pick<SessionEventOptions, "source" | "restartRequesterFacts">,
  target: SessionEventTarget,
  replyChatObserved: boolean,
): RequesterOrigin | undefined {
  const facts = options.restartRequesterFacts;
  const authority = readSessionEventTargetOperatorAuthority(target);
  const sender = authority?.channelOwner ?? authority?.channelRecoverySource?.sender;
  if (options.source !== "restart" || !sender || isSubagentSessionKey(ctx.SessionKey)) {
    return undefined;
  }
  const sameAccount =
    ctx.Provider === sender.channelId &&
    normalizeAccountId(ctx.AccountId) === normalizeAccountId(sender.accountId);
  const ownChat = facts?.conversationId
    ? ctx.ChatType === "direct" && ctx.ChatId === facts.conversationId
    : facts?.groupId
      ? repliesToGroup(ctx, facts.groupId)
      : ctx.ChatType !== "direct" ||
        ctx.ChatId === normalizeEffectiveReplyTarget(sender.senderId, sender.channelId);
  const savedOwnGroup = sameAccount && ownChat && facts?.groupId;
  const unknownPolicyFacts: UnknownPolicyFact[] = [
    ...(facts?.unsavedFacts ?? []),
    // The chat's server or team, or a thread's parent, may have rules of its own.
    ...(!replyChatObserved &&
    !savedOwnGroup &&
    ctx.ChatType !== "direct" &&
    channelHasSpaces(ctx.Provider)
      ? ["replyChat" as const]
      : []),
  ];
  if (sameAccount && ownChat && unknownPolicyFacts.length === 0) {
    return undefined;
  }
  return captureRequesterOrigin({
    sessionKey: ctx.SessionKey,
    messageProvider: sender.channelId,
    agentAccountId: sender.accountId,
    // A group stays without a chat type: a ceiling marked as a group drops its sender, and this
    // sender did write there, so the group's own sender rules apply.
    chatType: facts?.conversationId ? "direct" : undefined,
    conversationId: facts?.conversationId,
    groupId: facts?.groupId,
    groupParentId: facts?.groupParentId,
    groupSpace: facts?.groupSpace,
    unknownPolicyFacts,
    senderId: sender.senderId,
    senderAliases: facts?.senderAliases,
  });
}
