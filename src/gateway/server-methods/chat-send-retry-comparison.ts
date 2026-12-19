import { isDeepStrictEqual } from "node:util";
import { classifyAgentRunTerminalOutcome } from "@openclaw/normalization-core/agent-run-terminal-outcome";
import { ErrorCodes, errorShape } from "../../../packages/gateway-protocol/src/index.js";
import { readSessionSubmittedInput } from "../../config/sessions/session-accessor.js";
import { compareSessionActiveSteerInput } from "../../config/sessions/session-active-steer.js";
import type { SessionPendingInputEndCause } from "../../config/sessions/session-pending-input-end-cause.types.js";
import { SessionTranscriptProjectionUnavailableError } from "../../config/sessions/session-transcript-projection-error.js";
import { extractTextFromChatContent } from "../../shared/chat-content.js";
import type { NormalizedChatSendRequest } from "./chat-send-request.js";
import type { LoadedChatSendSession } from "./chat-send-session.js";
import type { RespondFn } from "./types.js";

type ComparisonSession = Pick<
  LoadedChatSendSession,
  "agentId" | "storePath" | "sessionKey" | "clientRunId" | "entry"
>;
export type ChatSendRetryComparison = {
  agentId: string;
  storePath: string;
  sessionKey: string;
  sessionId: string;
  lifecycleRevision: string | undefined;
  clientRunId: string;
  submitted: Awaited<ReturnType<typeof readSessionSubmittedInput>>;
  source?: "pending" | "transcript";
  messageSeq?: number;
  state?: string;
  endCause?: SessionPendingInputEndCause;
  completion?: import("../../agents/agent-run-terminal-outcome.types.js").AgentRunTerminalOutcome;
};

export function chatSendRequestConflictError(unverifiable = false, activeSteer = false) {
  return errorShape(
    ErrorCodes.INVALID_REQUEST,
    unverifiable && activeSteer
      ? "The original steering delivery cannot be established. Keep the original message ID; do not submit the correction with a new message ID, which could deliver it twice."
      : unverifiable
        ? "The previous mention selections cannot be verified. Check the conversation history and use a new message ID to send again."
        : "This message ID was already used for different input. Check the conversation history and use a new message ID to send again.",
    { details: { reason: "chat-request-conflict" } },
  );
}

export function readChatSendRetryComparison(session: ComparisonSession) {
  if (!session.entry?.sessionId) {
    return undefined;
  }
  const { agentId, storePath, sessionKey, clientRunId } = session;
  const { sessionId, lifecycleRevision } = session.entry;
  return readSessionSubmittedInput(
    { agentId, storePath, sessionKey, sessionId },
    `${clientRunId}:user`,
    { includeSource: true, includeCompletion: true },
  ).then((submitted): ChatSendRetryComparison => {
    return {
      agentId,
      storePath,
      sessionKey,
      sessionId,
      lifecycleRevision,
      clientRunId,
      submitted: submitted?.message,
      source: submitted?.source,
      messageSeq: submitted?.messageSeq,
      state: submitted?.state,
      endCause: submitted?.endCause,
      completion: submitted?.completion,
    };
  });
}

export function readChatSendInputCompletion(comparison: ChatSendRetryComparison | undefined) {
  const completion = comparison?.completion;
  return comparison?.state !== "queued" && completion && !completion.activeSteer
    ? classifyAgentRunTerminalOutcome(completion)
    : undefined;
}

export function respondRecordedChatSend(
  respond: RespondFn,
  runId: string,
  comparison: ChatSendRetryComparison | undefined,
) {
  const meta = { cached: true, runId };
  const queued = comparison?.state === "queued";
  const inputCompletion = readChatSendInputCompletion(comparison);
  if (!queued && comparison?.completion?.status === "error") {
    const summary = "This message failed. Check the conversation before sending it again.";
    respond(
      false,
      { runId, status: "error", summary },
      errorShape(ErrorCodes.UNAVAILABLE, summary, {
        details: comparison.completion.activeSteer ? undefined : { reason: "chat-input-failed" },
      }),
      meta,
    );
    return;
  }
  const payload = {
    runId,
    status: queued ? "in_flight" : "ok",
    ...(inputCompletion ? { inputCompletion } : {}),
    ...(comparison?.messageSeq !== undefined ? { messageSeq: comparison.messageSeq } : {}),
  };
  respond(true, payload, undefined, meta);
}

export function matchesChatSendRetryComparison(
  session: ComparisonSession,
  comparison: ChatSendRetryComparison,
) {
  return (
    comparison.agentId === session.agentId &&
    comparison.storePath === session.storePath &&
    comparison.sessionKey === session.sessionKey &&
    comparison.sessionId === session.entry?.sessionId &&
    comparison.lifecycleRevision === session.entry?.lifecycleRevision &&
    comparison.clientRunId === session.clientRunId
  );
}

export function compareChatSendSubmittedInput(
  request: Pick<
    NormalizedChatSendRequest,
    | "requestIdentity"
    | "rawMessage"
    | "mentions"
    | "workContext"
    | "appContext"
    | "activeSteer"
    | "p"
  >,
  session: ComparisonSession,
  comparison?: ChatSendRetryComparison,
) {
  if (
    (!comparison && session.entry?.sessionId) ||
    (comparison && !matchesChatSendRetryComparison(session, comparison))
  ) {
    throw new SessionTranscriptProjectionUnavailableError(
      session.entry?.sessionId ?? comparison?.sessionId ?? session.clientRunId,
      "window-changed",
    );
  }
  const submitted = comparison?.submitted;
  if (!submitted) {
    return request.activeSteer ||
      request.mentions?.length ||
      request.workContext ||
      request.appContext
      ? "unverifiable"
      : false;
  }
  const activeComparison = compareSessionActiveSteerInput({
    submitted,
    intent: request.activeSteer
      ? { ...request.activeSteer, sessionId: request.p.sessionId }
      : undefined,
    requestIdentity: request.requestIdentity,
    message: request.p.message,
  });
  if (activeComparison !== undefined) {
    return activeComparison;
  }
  const storedIdentity = submitted["__openclaw"]?.chatRequestIdentity;
  if (typeof storedIdentity === "string") {
    return storedIdentity !== request.requestIdentity;
  }
  const storedMentions = submitted["__openclaw"]?.humanMentions;
  const storedContext = submitted["__openclaw"]?.workContext;
  const storedText =
    extractTextFromChatContent(submitted.content, {
      joinWith: "\n",
      normalizeText: (text) => text,
    }) ?? "";
  if (comparison?.source === "pending" && storedText !== request.rawMessage) {
    return "unverifiable";
  }
  if (
    !request.mentions?.length &&
    !storedMentions?.length &&
    !request.workContext &&
    !storedContext &&
    !request.appContext &&
    !submitted["__openclaw"]?.appContext
  ) {
    return false;
  }
  return (
    storedText !== request.rawMessage ||
    !isDeepStrictEqual(storedMentions ?? [], request.mentions ?? []) ||
    !isDeepStrictEqual(storedContext, request.workContext) ||
    !isDeepStrictEqual(submitted["__openclaw"]?.appContext, request.appContext)
  );
}
