import { setReplyPayloadMetadata, type ReplyPayload } from "../auto-reply/reply-payload.js";
import { normalizeChatType } from "../channels/chat-type.js";
import type { InboundEventKind } from "../channels/inbound-event/kind.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { resolveSilentReplySettings } from "../config/silent-reply.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { getAgentRunContext } from "../infra/agent-run-registry.js";
import { isSubagentSessionKey } from "../routing/session-key.js";
import {
  isExecCompletionInputProvenance,
  type InputProvenance,
} from "../sessions/input-provenance.js";
import { POSSIBLE_TOOL_SIDE_EFFECTS_NOTE } from "../shared/assistant-error-format.js";
import {
  INTERNAL_MESSAGE_CHANNEL,
  isInternalNonDeliveryChannel,
} from "../utils/message-channel-constants.js";
import { isDeliverableMessageChannel } from "../utils/message-channel-normalize.js";
import type { AdmittedRunContext } from "./admitted-run-context.js";
import type { AgentRunTerminalReplySnapshot } from "./agent-run-terminal-reply.types.js";
import { AGENT_LANE_SUBAGENT } from "./lanes.js";
import type {
  ReplyCompletion,
  ReplyCompletionEvidence,
  ReplyExpectation,
} from "./reply-completion.types.js";
import type { EmbeddedRunTrigger } from "./run-trigger.js";
import { isSubagentSessionFromEntry } from "./subagents/spawn/subagent-depth-policy.js";

export type { ReplyCompletion, ReplyExpectation } from "./reply-completion.types.js";

export function isRequiredReplyExpectation(expectation: ReplyExpectation | undefined): boolean {
  return expectation === "required" || expectation === "result-required";
}
export type ReplyDeliveryState = "delivered" | "pending" | "missing";
export type ReplyDeliveryObserver = (
  minimumAssistantMessageIndex?: number,
) => Promise<ReplyDeliveryState>;
export type ReplyDeliveryFactsObserver = (minimumAssistantMessageIndex?: number) => Promise<{
  source: ReplyDeliveryState;
  terminal: ReplyDeliveryState;
}>;

export const MISSING_REPLY_NOTICE_TEXT = "No answer was returned. Ask again if you still need one.";
export const MISSING_REPLY_SIDE_EFFECT_NOTICE_TEXT = `${MISSING_REPLY_NOTICE_TEXT} ${POSSIBLE_TOOL_SIDE_EFFECTS_NOTE}`;

/** Only host-authored missing-reply copy may cross the terminal error egress boundary. */
export function isHostMissingReplyNoticeText(text: string | undefined): boolean {
  return text === MISSING_REPLY_NOTICE_TEXT || text === MISSING_REPLY_SIDE_EFFECT_NOTICE_TEXT;
}

export function createMissingReplyNotice(text = MISSING_REPLY_NOTICE_TEXT): ReplyPayload {
  return setReplyPayloadMetadata(
    { text, isError: true, isStatusNotice: true },
    { assistantTranscriptOwned: true, deliverDespiteSourceReplySuppression: true },
  );
}

const EMPTY_REPLY_CONFIG: OpenClawConfig = {};

export function resolveCompletionInputReplyExpectation(
  sourceTool: string,
  params: { expectsCompletionMessage: boolean; requireVisibleReply?: boolean },
): ReplyExpectation {
  // Available child findings do not create a reply obligation for their parent.
  const isSubagentCompletion =
    sourceTool === "subagent_announce" ||
    sourceTool === "subagent_settle" ||
    sourceTool === "agent_harness_completion";
  return params.requireVisibleReply || (params.expectsCompletionMessage && !isSubagentCompletion)
    ? "required"
    : "optional";
}

export function resolveCommandReplyExpectation(params: {
  cfg: OpenClawConfig;
  sessionKey?: string;
  sessionEntry?: Pick<SessionEntry, "chatType" | "spawnDepth" | "spawnedBy">;
  messageChannel?: string;
  opts: {
    lane?: string;
    privateCompletion?: true;
    inputProvenance?: InputProvenance;
    replyExpectation?: ReplyExpectation;
  };
}): ReplyExpectation | undefined {
  const provenance = params.opts.inputProvenance;
  if (
    provenance?.kind === "inter_session" &&
    (provenance.sourceTool === "subagent_announce" || provenance.sourceTool === "subagent_settle")
  ) {
    // Completion processing is optional unless the caller assigns a reply obligation.
    return params.opts.replyExpectation ?? "optional";
  }
  const inputExpectation = params.opts.replyExpectation;
  if (inputExpectation === "optional" || inputExpectation === "result-required") {
    return inputExpectation;
  }
  if (params.opts.privateCompletion || params.opts.lane === AGENT_LANE_SUBAGENT) {
    return "result-required";
  }
  // WebChat also names the internal routing sentinel. Human conversations accept
  // explicit silence, including direct messages to a kept child.
  if (
    params.messageChannel === INTERNAL_MESSAGE_CHANNEL &&
    (!provenance || provenance.kind === "external_user")
  ) {
    return "required";
  }
  if (isSubagentSessionKey(params.sessionKey) && provenance?.kind !== "external_user") {
    return "result-required";
  }
  // The wake prompt offers NO_REPLY, so silence stays valid on internal surfaces too.
  if (isExecCompletionInputProvenance(provenance)) {
    return "optional";
  }
  // sessions_send always dispatches on the internal channel, so that channel says nothing
  // about a peer recipient; the sender reports a peer's silence as no_reply.
  const peerSend =
    provenance?.kind === "inter_session" &&
    provenance.sourceTool === "sessions_send" &&
    !isSubagentSessionFromEntry(params.sessionKey ?? "", params.sessionEntry);
  if (
    !peerSend &&
    (!params.messageChannel ||
      params.messageChannel === INTERNAL_MESSAGE_CHANNEL ||
      isInternalNonDeliveryChannel(params.messageChannel) ||
      !isDeliverableMessageChannel(params.messageChannel))
  ) {
    return "result-required";
  }
  if (inputExpectation === "required") {
    return inputExpectation;
  }
  if (params.opts.inputProvenance?.kind !== "inter_session") {
    return undefined;
  }
  const chatType = normalizeChatType(params.sessionEntry?.chatType);
  return resolveSilentReplySettings({
    cfg: params.cfg,
    sessionKey: params.sessionKey,
    surface: params.messageChannel,
    conversationType: chatType === "channel" ? "group" : chatType,
  }).policy === "allow"
    ? "optional"
    : "required";
}

/** Returns true when a lifecycle turn must not redefine session-stable reply policy. */
export function isSyntheticSourceReplyTurn(params: {
  inputProvenance?: InputProvenance;
  scheduledAutomation?: boolean;
}): boolean {
  return (
    params.scheduledAutomation === true ||
    params.inputProvenance?.kind === "inter_session" ||
    params.inputProvenance?.kind === "internal_system"
  );
}
/** Resolve legacy runtime inputs once; explicit host requiredness always wins. */
export function resolveReplyExpectation(params: {
  runId?: string;
  lifecycleGeneration?: string;
  admittedRunContext?: Pick<AdmittedRunContext, "operationalRunInstance">;
  terminalReplyExpectation?: ReplyExpectation;
  allowEmptyAssistantReplyAsSilent?: boolean;
  scheduledAutomation?: boolean;
  trigger?: EmbeddedRunTrigger;
  inputProvenance?: InputProvenance;
  config?: OpenClawConfig;
  sessionKey?: string;
  sessionEntry?: Pick<SessionEntry, "chatType">;
  messageChannel?: string;
  lane?: string;
  privateCompletion?: true;
}): ReplyExpectation {
  const commandExpectation =
    params.terminalReplyExpectation ??
    resolveCommandReplyExpectation({
      cfg: params.config ?? EMPTY_REPLY_CONFIG,
      sessionKey: params.sessionKey,
      sessionEntry: params.sessionEntry,
      messageChannel: params.messageChannel,
      opts: {
        lane: params.lane,
        privateCompletion: params.privateCompletion,
        inputProvenance: params.inputProvenance,
      },
    });
  const expectation =
    commandExpectation ??
    (isSyntheticSourceReplyTurn(params) ||
    (params.allowEmptyAssistantReplyAsSilent ??
      (params.trigger !== undefined && params.trigger !== "user" && params.trigger !== "manual"))
      ? "optional"
      : "required");
  const accepted = readAcceptedUserReplyExpectation(params);
  return accepted
    ? expectation === "result-required" || accepted === "result-required"
      ? "result-required"
      : "required"
    : expectation;
}

function readAcceptedUserReplyExpectation(
  params: Pick<
    Parameters<typeof resolveReplyExpectation>[0],
    "runId" | "lifecycleGeneration" | "admittedRunContext"
  >,
): Exclude<ReplyExpectation, "optional"> | undefined {
  const context = params.runId ? getAgentRunContext(params.runId) : undefined;
  const accepted = context?.acceptedUserReply;
  if (
    !accepted ||
    (context?.isControlUiVisible === false && context.projectSessionMessages === false) ||
    (params.lifecycleGeneration !== undefined &&
      params.lifecycleGeneration !== context?.lifecycleGeneration) ||
    (params.admittedRunContext !== undefined &&
      params.admittedRunContext.operationalRunInstance !== accepted.operationalRunInstance)
  ) {
    return undefined;
  }
  return accepted.expectation;
}

/** Background failures are recorded; only an admitted user's missing answer needs chat text. */
export function shouldDeliverMissingReplyNotice(
  params: Parameters<typeof resolveReplyExpectation>[0] & {
    currentInboundEventKind?: InboundEventKind;
    oneShotCliRun?: boolean;
  },
  recordedExpectation?: ReplyExpectation,
): boolean {
  // A person can join an internal run after admission (steering). The run's recorded
  // result-required expectation then outlives the live reply owner's cleanup. A run admitted
  // result-required on its own is not such a join and keeps the background policy below.
  if (
    (params.inputProvenance?.kind === "internal_system" &&
      recordedExpectation === "result-required" &&
      resolveReplyExpectation(params) !== "result-required") ||
    readAcceptedUserReplyExpectation(params)
  ) {
    return true;
  }
  const expectation = resolveReplyExpectation(params);
  return (
    (expectation === "required" ||
      (params.oneShotCliRun === true && expectation === "result-required")) &&
    !isSyntheticSourceReplyTurn(params) &&
    params.currentInboundEventKind !== "room_event" &&
    (params.trigger === undefined || params.trigger === "user" || params.trigger === "manual")
  );
}

/** Reconcile host policy with authored output and delivery custody. */
export function resolveReplyCompletion(
  expectation: ReplyExpectation,
  evidence: ReplyCompletionEvidence,
): ReplyCompletion {
  return {
    expectation,
    outcome:
      (evidence === "empty" && expectation !== "optional") ||
      (evidence === "silent" && expectation === "result-required")
        ? "missing"
        : evidence,
  };
}

/** A host claim can waive a required result; an empty model response cannot. */
export function resolveClaimedReplyExpectation(
  expectation: ReplyExpectation,
  meta: { providerStarted?: boolean; terminalReply?: AgentRunTerminalReplySnapshot } | undefined,
): ReplyExpectation {
  return meta?.providerStarted === false && meta.terminalReply?.disposition === "silent"
    ? "optional"
    : expectation;
}

/** Failure to observe a send is not proof that it is safe to generate or send another reply. */
export async function observeReplyDelivery(
  observer: ReplyDeliveryObserver | undefined,
  minimumAssistantMessageIndex: number,
  onError: (error: unknown) => void,
): Promise<ReplyDeliveryState> {
  try {
    return (await observer?.(minimumAssistantMessageIndex)) ?? "missing";
  } catch (error) {
    onError(error);
    return "pending";
  }
}
