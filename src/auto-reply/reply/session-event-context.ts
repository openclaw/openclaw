import { resolveConfiguredAgentId } from "../../agents/agent-scope-config.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import type { SessionSourceAssertion } from "../../config/sessions/session-source-authority.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveCronCreatorSandbox } from "../../cron/creator-sandbox.js";
import { readCronOperatorSnapshot } from "../../cron/operator-source-snapshot.js";
import { createCronExecutionId } from "../../cron/run-id.js";
import {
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
import { isSubagentSessionKey } from "../../sessions/session-key-utils.js";
import type { UserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.types.js";
import type { DeliveryContext } from "../../utils/delivery-context.types.js";
import { INTERNAL_MESSAGE_CHANNEL, normalizeMessageChannel } from "../../utils/message-channel.js";
import { bindCommandOwnerAuthority } from "../command-owner-authority.js";
import type { MsgContext } from "../templating.js";
import { normalizeEffectiveReplyTarget } from "./effective-reply-route.js";
import type { SessionEventOptions, SessionEventTarget } from "./session-event-contract.js";
import {
  getSessionEventRuntimeConfig,
  readSessionEventTargetCommandOwner,
  readSessionEventTargetEnvironment,
  readSessionEventTargetOperatorAuthority,
  readSessionEventTargetOwnerContinuation,
  readSessionEventTargetRequesterOwner,
  resolveSessionEventKey,
} from "./session-event-target.js";
import { setChannelSourceTurnId } from "./source-turn-id.js";

/** Prepare immutable producer context before the receipt acquires occurrence custody. */
export function prepareSessionEventInput(text: string, options: SessionEventOptions) {
  const operatorAuthority = options.expectedTarget
    ? readSessionEventTargetOperatorAuthority(options.expectedTarget)
    : undefined;
  operatorAuthority?.assertCurrent();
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
  // Keep the captured destination across config remapping; live policy still gates effects.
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

/** Durably stage the admitted occurrence before the reply owner starts it. */
export async function stageSessionEventInput(
  recorder: UserTurnTranscriptRecorder,
  runId: string,
  assertCurrent: SessionSourceAssertion,
  readmissionAttempt: number,
): Promise<void> {
  if (
    !recorder.stageApproved ||
    !(await recorder.stageApproved({
      runId,
      assertCurrent,
      // Only this live admission retry can reclaim its cancelled attempt.
      retryCancelled: readmissionAttempt > 0,
    }))
  ) {
    throw new Error("Session event input was not durably admitted");
  }
}

/** Validate and claim producer input; execution consumes this occurrence custody. */
export function claimSessionEventOccurrenceInput(params: {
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
        // Refuse matching keyed plugin and tool-handoff retries; unkeyed and host occurrences stay distinct.
        {
          allowDuplicate:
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

export function resolveSessionEventExecRequestOwners(
  options: Pick<SessionEventOptions, "occurrences">,
) {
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

/** Resolve live creator policy before binding the session context to its effect owner. */
export async function prepareSessionEventContext(
  params: Omit<Parameters<typeof buildSessionEventContext>[0], "creatorSandbox">,
): Promise<MsgContext> {
  const job = params.options.scheduledAutomation?.job;
  const creatorSandbox =
    job && !params.target.sessionId
      ? await resolveCronCreatorSandbox(
          params.cfg,
          job,
          readCronOperatorSnapshot(job)?.openclawIdPrincipal,
        )
      : undefined;
  const { options, target, sessionKey, agentId, deliveryContext: route } = params;
  if (
    target.sessionId &&
    !(options.groupSpace || options.groupParentId || options.groupChannel) &&
    resolveSessionKeyConversationScope(sessionKey)
  ) {
    const { resolveCurrentSessionPrimaryConversation } =
      await import("../../config/sessions/conversation-registry.js");
    const stored = await resolveCurrentSessionPrimaryConversation({
      agentId,
      sessionKey,
      sessionId: target.sessionId,
      storePath: target.storePath,
      env: readSessionEventTargetEnvironment(target),
    });
    // Room policy uses the parent route; requester and delivery still use the exact thread.
    const channel = normalizeMessageChannel(route?.channel);
    const peer = channel && normalizeEffectiveReplyTarget(route?.to, channel);
    if (
      stored?.routeContext &&
      (!route?.channel ||
        (peer &&
          channel === normalizeMessageChannel(stored.channel) &&
          normalizeAccountId(route.accountId) === normalizeAccountId(stored.accountId) &&
          peer === normalizeEffectiveReplyTarget(stored.target, channel)))
    ) {
      const { guildId, teamId, parentPeerId } = stored.routeContext;
      return buildSessionEventContext({
        ...params,
        creatorSandbox,
        options: {
          ...options,
          groupSpace: guildId ?? teamId,
          groupParentId: parentPeerId,
          groupChannel: parentPeerId ? undefined : target.groupChannel,
        },
      });
    }
  }
  return buildSessionEventContext({ ...params, creatorSandbox });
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
    | "sourceRunId"
    | "scheduledAutomation"
    | "groupSpace"
    | "groupParentId"
    | "groupChannel"
  >;
  readmissionAttempt?: number;
  occurrenceId: string;
  deliveryContext?: DeliveryContext;
  target: SessionEventTarget;
  assertCurrent: SessionSourceAssertion;
  creatorSandbox?: "required";
}): MsgContext {
  const { agentId, sessionKey, text, options, occurrenceId, deliveryContext, target } = params;
  const automation = options.scheduledAutomation;
  // An internal session stores no route; its own WebChat route keeps replies in this conversation.
  const sessionRoute =
    channelRouteTargetsMatchExact({ left: deliveryContext, right: target.deliveryContext }) ||
    (!target.deliveryContext &&
      deliveryContext?.channel === INTERNAL_MESSAGE_CHANNEL &&
      deliveryContext.to === sessionKey);
  const ctx: MsgContext = {
    AgentId: agentId,
    SessionKey: sessionKey,
    Body: text,
    BodyForAgent: text,
    InternalTurnSource: "event",
    BodyForCommands: "",
    CommandBody: "",
    RawBody: "",
    CommandAuthorized: false,
    InputProvenance: {
      kind: "internal_system",
      sourceTool: automation ? CRON_EXECUTION_SOURCE_TOOL : options.source,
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
    // Inbound dedupe retains an adopted attempt's id; a policy re-admission is a new dispatch.
    MessageSid: params.readmissionAttempt
      ? `${occurrenceId}:readmission-${params.readmissionAttempt}`
      : occurrenceId,
  };
  if (automation && !target.sessionId) {
    // The ordinary session writer owns creation; preserve the job's captured facts.
    ctx.SessionCreation = {
      via: "cron",
      actor: automation.job.createdActor ?? { type: "system" },
      sandbox: params.creatorSandbox,
      skillLibrarySelections: automation.job.skillLibrarySelections,
    };
  }
  const operatorAuthority = automation?.automationAdmin
    ? automation.operatorAuthority
    : options.source === "plugin" ||
        options.source === "exec" ||
        options.source === "tool_handoff" ||
        options.source === "restart" ||
        // A scheduler turn about a job (not its run) acts for the job's restored operator source.
        (!automation && (options.source === "cron" || options.source === "cron_failure_repair"))
      ? readSessionEventTargetOperatorAuthority(target)
      : undefined;
  const requesterOwnerCheck = readSessionEventTargetRequesterOwner(target)?.assertCurrent;
  const continuesAdmittedOperator =
    options.source === "exec" || options.source === "restart" || options.source === "tool_handoff";
  if (
    operatorAuthority &&
    (continuesAdmittedOperator
      ? operatorAuthority.scopes.includes("operator.admin")
      : automation?.automationAdmin || readSessionEventTargetOwnerContinuation(target))
  ) {
    // A resumed turn uses the original operator's admitted scope ceiling. The
    // event text and destination do not authorize commands or grant ownership.
    bindCommandOwnerAuthority(ctx, {
      operatorAuthority,
      sourceAssertion: params.assertCurrent,
      isCurrent: () => {
        params.assertCurrent();
        return true;
      },
      // Work that outlives this occurrence keeps only the live operator source.
      successor: {
        operatorAuthority,
        sourceAssertion: operatorAuthority.assertCurrent,
        isCurrent: () => {
          operatorAuthority.assertCurrent();
          return true;
        },
      },
    });
  } else if (requesterOwnerCheck) {
    // Work the scheduler started for a job keeps its requester's owner tools only while
    // the requester is still an owner, rechecked before each owner-only effect.
    bindCommandOwnerAuthority(ctx, {
      sourceAssertion: params.assertCurrent,
      isCurrent: () => {
        params.assertCurrent();
        requesterOwnerCheck();
        return true;
      },
      successor: {
        isCurrent: () => {
          requesterOwnerCheck();
          return true;
        },
      },
    });
  } else {
    const commandOwner = readSessionEventTargetCommandOwner(target);
    if (commandOwner) {
      const { authority, requester } = commandOwner;
      // A continuation of the requester's own work keeps their owner tools only while
      // they are still an owner under the current config.
      bindCommandOwnerAuthority(ctx, {
        recoveryReference: authority.recoveryReference,
        sourceAssertion: params.assertCurrent,
        isCurrent: () => {
          params.assertCurrent();
          return authority.isCurrent(getSessionEventRuntimeConfig());
        },
        // Work that outlives this occurrence keeps only the requester's live owner check.
        successor: {
          recoveryReference: authority.recoveryReference,
          isCurrent: () => authority.isCurrent(getSessionEventRuntimeConfig()),
        },
      });
      // Owner-checked effects (for example Gateway maintenance) recheck this sender at
      // use. Project it only on the requester's own channel account, never across
      // channels where the same raw ID can name someone else.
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
      ? operatorAuthority?.channelRecoverySource?.sender
      : undefined;
  if (
    restartSender &&
    deliveryContext?.channel === restartSender.channelId &&
    normalizeAccountId(deliveryContext.accountId) === normalizeAccountId(restartSender.accountId)
  ) {
    ctx.SenderId = restartSender.senderId;
  }
  setChannelSourceTurnId(ctx, options.sourceTurnId);
  return ctx;
}
