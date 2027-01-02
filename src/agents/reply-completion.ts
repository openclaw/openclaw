import { setReplyPayloadMetadata, type ReplyPayload } from "../auto-reply/reply-payload.js";
import { normalizeChatType } from "../channels/chat-type.js";
import type { InboundEventKind } from "../channels/inbound-event/kind.js";
import type { SessionAcpMeta, SessionEntry } from "../config/sessions/types.js";
import { resolveSilentReplySettings } from "../config/silent-reply.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isSubagentSessionKey } from "../routing/session-key.js";
import {
  isExecCompletionInputProvenance,
  type InputProvenance,
} from "../sessions/input-provenance.js";
import { readReplyOperationAcceptedUserReply } from "../sessions/reply-operation-accepted-reply.js";
import { getSubagentDepth } from "../sessions/session-key-utils.js";
import { POSSIBLE_TOOL_SIDE_EFFECTS_NOTE } from "../shared/assistant-error-format.js";
import {
  INTERNAL_MESSAGE_CHANNEL,
  isInternalNonDeliveryChannel,
} from "../utils/message-channel-constants.js";
import { isDeliverableMessageChannel } from "../utils/message-channel-normalize.js";
import type { AgentRunTerminalReplySnapshot } from "./agent-run-terminal-reply.types.js";
import { AGENT_LANE_SUBAGENT } from "./lanes.js";
import type {
  ReplyCompletion,
  ReplyCompletionEvidence,
  ReplyDeliveryState,
  ReplyExpectation,
} from "./reply-completion.types.js";
import type { EmbeddedRunTrigger } from "./run-trigger.js";
import { isSubagentSessionFromEntry } from "./subagents/spawn/subagent-depth-policy.js";

export type {
  ReplyCompletion,
  ReplyDeliveryState,
  ReplyExpectation,
} from "./reply-completion.types.js";

export function isRequiredReplyExpectation(expectation: ReplyExpectation | undefined): boolean {
  return expectation === "required" || expectation === "result-required";
}
export type CommandReplyExpectation = ReplyExpectation | "allow-authored-silence";
export type ReplyDeliveryObserver = (
  minimumAssistantMessageIndex?: number,
  refusedAssistantMessageIndex?: number,
) => Promise<ReplyDeliveryState>;
export type ReplyDeliveryFactsObserver = (
  minimumAssistantMessageIndex?: number,
  refusedAssistantMessageIndex?: number,
) => Promise<{
  source: ReplyDeliveryState;
  terminal: ReplyDeliveryState;
}>;

export const CUT_OFF_SUMMARY_NOTICE_TEXT =
  "⚠️ The model reached a length limit. The summary above was written afterwards without tools. Some work may be unfinished — check before relying on it.";
export const MISSING_REPLY_NOTICE_TEXT = "No answer was returned. Ask again if you still need one.";
export const MISSING_REPLY_SIDE_EFFECT_NOTICE_TEXT = `${MISSING_REPLY_NOTICE_TEXT} ${POSSIBLE_TOOL_SIDE_EFFECTS_NOTE}`;

const SILENT_MODEL_TEXT = "The model didn't answer before this request's time limit.";
export const silentModelNotice = (toolsRan: boolean, chatDeleted = false) =>
  `${SILENT_MODEL_TEXT} ${toolsRan ? (chatDeleted ? "Some steps may already have finished. Check what was already done before trying again." : "The steps it had already finished are saved in this chat. Ask it to continue.") : "Nothing was lost. Send your message again to retry."}`;
export const isSilentModelNotice = (text: string) => text.startsWith(SILENT_MODEL_TEXT);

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
  sessionEntry?: Pick<SessionEntry, "chatType" | "spawnDepth" | "spawnedBy" | "parentSessionKey">;
  acpMeta?: SessionAcpMeta;
  messageChannel?: string;
  opts: {
    lane?: string;
    privateCompletion?: true;
    inputProvenance?: InputProvenance;
    replyExpectation?: CommandReplyExpectation;
  };
}): ReplyExpectation | undefined {
  const provenance = params.opts.inputProvenance;
  const isSubagentWork =
    isSubagentSessionKey(params.sessionKey) && provenance?.kind !== "external_user";
  if (params.opts.replyExpectation === "allow-authored-silence") {
    return params.opts.privateCompletion ||
      isSubagentWork ||
      isSubagentSessionFromEntry(params.sessionKey ?? "", params.sessionEntry, params.acpMeta)
      ? "result-required"
      : "required";
  }
  if (
    provenance?.kind === "inter_session" &&
    (provenance.sourceTool === "subagent_announce" || provenance.sourceTool === "subagent_settle")
  ) {
    return params.opts.replyExpectation ?? "optional";
  }
  const inputExpectation = params.opts.replyExpectation;
  if (inputExpectation === "optional" || inputExpectation === "result-required") {
    return inputExpectation;
  }
  if (params.opts.privateCompletion || params.opts.lane === AGENT_LANE_SUBAGENT) {
    return "result-required";
  }
  if (
    params.messageChannel === INTERNAL_MESSAGE_CHANNEL &&
    (!provenance || provenance.kind === "external_user")
  ) {
    return "required";
  }
  if (isSubagentWork) {
    return "result-required";
  }
  if (isExecCompletionInputProvenance(provenance)) {
    return provenance?.mcpTask ? "result-required" : "optional";
  }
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
export function resolveReplyExpectation(params: {
  replyOperation?: object;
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
  const accepted = readReplyOperationAcceptedUserReply(params.replyOperation);
  return accepted
    ? expectation === "result-required" || accepted === "result-required"
      ? "result-required"
      : "required"
    : expectation;
}

export function isOptionalTopLevelSettleWake(
  params: Parameters<typeof resolveReplyExpectation>[0],
): boolean {
  return (
    params.inputProvenance?.kind === "inter_session" &&
    params.inputProvenance.sourceTool === "subagent_settle" &&
    getSubagentDepth(params.sessionKey) === 0 &&
    resolveReplyExpectation(params) === "optional"
  );
}

export function shouldDeliverMissingReplyNotice(
  params: Parameters<typeof resolveReplyExpectation>[0] & {
    missingReplyNoticeExpectation?: ReplyExpectation;
    currentInboundEventKind?: InboundEventKind;
    oneShotCliRun?: boolean;
  },
): boolean {
  if (readReplyOperationAcceptedUserReply(params.replyOperation)) {
    return true;
  }
  const expectation = params.missingReplyNoticeExpectation ?? resolveReplyExpectation(params);
  return (
    (expectation === "required" ||
      (params.oneShotCliRun === true && expectation === "result-required")) &&
    !isSyntheticSourceReplyTurn(params) &&
    params.currentInboundEventKind !== "room_event" &&
    (params.trigger === undefined || params.trigger === "user" || params.trigger === "manual")
  );
}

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

export function resolveClaimedReplyExpectation(
  expectation: ReplyExpectation,
  meta: { providerStarted?: boolean; terminalReply?: AgentRunTerminalReplySnapshot } | undefined,
): ReplyExpectation {
  return meta?.providerStarted === false && meta.terminalReply?.disposition === "silent"
    ? "optional"
    : expectation;
}

export async function observeReplyDelivery(
  observer: ReplyDeliveryObserver | undefined,
  minimumAssistantMessageIndex: number,
  onError: (error: unknown) => void,
  refusedAssistantMessageIndex?: number,
): Promise<ReplyDeliveryState> {
  try {
    return (
      (await observer?.(minimumAssistantMessageIndex, refusedAssistantMessageIndex)) ?? "missing"
    );
  } catch (error) {
    onError(error);
    return "pending";
  }
}
