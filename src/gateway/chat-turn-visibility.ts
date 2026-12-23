import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveToolUseId } from "../chat/tool-content.js";
import { matchesPersistedClientRunId } from "../config/sessions/terminal-status.js";
import { readNestedToolActivity } from "../sessions/nested-tool-activity.js";
import {
  readSessionTranscriptFailureRunId,
  readSessionTranscriptRunId,
} from "../sessions/transcript-events.js";
import {
  extractAssistantTranscriptSourceText,
  isSilentAssistantTranscriptMessage,
  readTerminalSourceReplyDeliveryMirror,
  resolveAssistantMessagePhase,
} from "../shared/chat-message-content.js";
import { type ContextHandoffFact, readContextHandoffFact } from "../shared/context-handoff-fact.js";
import { readModelFallbackNotice } from "../shared/model-fallback-notice.js";
import { readSessionSendInputRunId } from "../shared/session-send-input.js";
import { isOpenClawDeliveryMirrorAssistantMessage } from "../shared/transcript-only-openclaw-assistant.js";
import {
  extractAssistantTextForSilentCheck,
  hasAssistantDisplayableNonTextContent,
  hasTranscriptMediaFacts,
  isAssistantInternalReasoningContentType,
  isAssistantTextContentType,
  isChatHistoryToolActivityBlock,
} from "./chat-display-projection.helpers.js";
import { projectPluginInlineView } from "./chat-display-projection.inline-view.js";
import { mapChatDisplayMessages } from "./chat-display-projection.map.js";
import { attachOpenClawTranscriptMeta } from "./session-transcript-entry-message.js";

function turnRowKind(row: unknown): "visible" | "silent" | "activity" | undefined {
  const message = asOptionalRecord(row);
  if (!message) {
    return undefined;
  }
  if (
    message.stopReason === "error" ||
    message.stopReason === "aborted" ||
    message.openclawRunError ||
    message.customType === "run-failed-before-reply"
  ) {
    return "visible";
  }
  const blocks = Array.isArray(message.content) ? message.content : undefined;
  if (
    blocks?.some((value: unknown) => {
      const block = asOptionalRecord(value);
      if (
        block?.type !== "tool_result" ||
        block.name !== "mcp__openclaw__message" ||
        block.is_error !== false ||
        !Array.isArray(block.content)
      ) {
        return false;
      }
      const text = asOptionalRecord(block.content[0])?.text;
      const line = typeof text === "string" ? text.split("\n", 1)[0] : undefined;
      return (
        line === "Sent visible reply to the current source conversation via internal-ui." ||
        line ===
          "Recorded reply in the current chat history via internal-ui. This send did not deliver it to an external channel."
      );
    })
  ) {
    return "visible";
  }
  if (message.role === "toolResult" || message.role === "tool") {
    return projectPluginInlineView(message.details, message) ? "visible" : "activity";
  }
  if (message.role === "custom") {
    const nested = readNestedToolActivity(message)?.details;
    if (nested) {
      return projectPluginInlineView(nested.result.details, nested) ? "visible" : "activity";
    }
  }
  if (message.role !== "assistant") {
    return message.role === "user" &&
      blocks?.length &&
      blocks.every((block: unknown) => asOptionalRecord(block)?.type === "tool_result")
      ? "activity"
      : undefined;
  }
  if (
    message.display === true ||
    message.openclawDisplayContent ||
    hasTranscriptMediaFacts(message) ||
    readTerminalSourceReplyDeliveryMirror(message) ||
    isOpenClawDeliveryMirrorAssistantMessage(message)
  ) {
    return "visible";
  }
  let hasActivity = false;
  for (const block of blocks ?? []) {
    const type = asOptionalRecord(block)?.type;
    if (isAssistantTextContentType(type)) {
      continue;
    }
    if (!isAssistantInternalReasoningContentType(type) && !isChatHistoryToolActivityBlock(block)) {
      return "visible";
    }
    hasActivity = true;
  }
  if (message.stopReason === "toolUse" || resolveAssistantMessagePhase(message) === "commentary") {
    return "activity";
  }
  const finished = message.stopReason === "stop" || message.stopReason === "end_turn";
  if (finished && message.display !== false) {
    if (isSilentAssistantTranscriptMessage(message)) {
      return "silent";
    }
    if (extractAssistantTranscriptSourceText(message)?.trim()) {
      return "visible";
    }
    if (
      (message.stopReason === "end_turn" ||
        asOptionalRecord(message["__openclaw"])?.runTerminal === true) &&
      (typeof message.content === "string" || Array.isArray(message.content)) &&
      !hasAssistantDisplayableNonTextContent(message) &&
      !extractAssistantTextForSilentCheck(message)?.trim()
    ) {
      return "silent";
    }
  }
  if (hasActivity) {
    return "activity";
  }
  if (message.display !== false && extractAssistantTextForSilentCheck(message)?.trim()) {
    return "visible";
  }
  return undefined;
}

export function chatTurnRunId(message: unknown): string | undefined {
  return (
    readSessionTranscriptRunId(message) ??
    readSessionTranscriptFailureRunId(message) ??
    readNestedToolActivity(message)?.details.runId
  );
}

export class ChatTurnVisibility {
  private readonly outcomes = new Map<string, "silent" | "visible">();

  observe(key: string | undefined, message: unknown): void {
    if (!key || this.outcomes.get(key) === "visible") {
      return;
    }
    const kind = turnRowKind(message);
    if (kind === "silent" || kind === "visible") {
      this.outcomes.set(key, kind);
    }
  }

  observeRun(message: unknown): void {
    this.observe(chatTurnRunId(message), message);
  }

  observeNative(message: unknown): void {
    const key = asOptionalRecord(asOptionalRecord(message)?.["__openclaw"])?.turnExternalId;
    if (typeof key === "string") {
      this.observe(key, message);
    }
  }

  /** Forgets what a run showed before a new input joined it. */
  restart(key: string): void {
    this.outcomes.delete(key);
  }

  outcome(key: unknown): "silent" | "visible" | undefined {
    return typeof key === "string" ? this.outcomes.get(key) : undefined;
  }
}

export function isChatTurnActivity(message: unknown): boolean {
  const kind = turnRowKind(message);
  return kind === "activity";
}

export function isSilentChatTurnEnd(message: unknown): boolean {
  const stop = asOptionalRecord(message)?.stopReason;
  return (
    (stop === "stop" || stop === "end_turn") &&
    Boolean(readSessionTranscriptRunId(message)) &&
    turnRowKind(message) === "silent"
  );
}

type SilentTurnResponse = { text?: true; tools?: true; reasoning?: true };

function addSilentTurnResponse(response: SilentTurnResponse, value: unknown): void {
  const message = asOptionalRecord(value);
  if (message?.role !== "assistant") {
    response.tools = true;
    return;
  }
  if (extractAssistantTranscriptSourceText(message)?.trim()) {
    response.text = true;
  }
  const blocks = Array.isArray(message.content) ? message.content : [];
  // Chats hide the reasoning in a tool row together with its tools.
  if (blocks.some(isChatHistoryToolActivityBlock)) {
    response.tools = true;
  } else if (
    blocks.some((block) => isAssistantInternalReasoningContentType(asOptionalRecord(block)?.type))
  ) {
    response.reasoning = true;
  }
}

function readToolUseIds(value: unknown): string[] {
  const message = asOptionalRecord(value);
  const isResult = message?.role === "toolResult" || message?.role === "tool";
  const content = Array.isArray(message?.content) ? message.content : [];
  const blocks = isResult ? [message] : content.filter(isChatHistoryToolActivityBlock);
  return blocks.flatMap((block) => {
    const record = asOptionalRecord(block);
    return (record && resolveToolUseId(record)) ?? [];
  });
}

/** Finds results that follow a session message but belong to tools that were already running. */
function findEarlierToolResults(
  messages: unknown[],
  sessionSendRuns?: ReadonlySet<string>,
): ReadonlySet<unknown> {
  const sentRuns = new Set(sessionSendRuns);
  const earlierCalls = new Set<string>();
  const results = new Set<unknown>();
  for (const message of messages) {
    const sentRunId = readSessionSendInputRunId(message);
    if (sentRunId) {
      sentRuns.add(sentRunId);
      continue;
    }
    const runId = chatTurnRunId(message);
    if (!runId || !isChatTurnActivity(message)) {
      continue;
    }
    const ids = readToolUseIds(message);
    if (!sentRuns.has(runId)) {
      ids.forEach((id) => earlierCalls.add(id));
    } else if (
      asOptionalRecord(message)?.role !== "assistant" &&
      ids.length > 0 &&
      ids.every((id) => earlierCalls.has(id))
    ) {
      results.add(message);
    }
  }
  return results;
}

/**
 * Finds session messages whose run then ended silently without text or a delivery, with the
 * hideable work that followed. What the run delivered before the message does not answer it.
 */
function findUnansweredSessionSends(
  messages: unknown[],
  earlierToolResults: ReadonlySet<unknown>,
): ReadonlyMap<unknown, SilentTurnResponse> {
  const responses = new Map<string, SilentTurnResponse>();
  const unanswered = new Map<unknown, SilentTurnResponse>();
  for (const message of messages.toReversed()) {
    const sentRunId = readSessionSendInputRunId(message);
    if (sentRunId) {
      const response = responses.get(sentRunId);
      if (response && !response.text) {
        unanswered.set(message, { ...response });
      }
      continue;
    }
    const runId = chatTurnRunId(message);
    const kind = turnRowKind(message);
    if (!runId || !kind) {
      continue;
    }
    const response = responses.get(runId);
    if (kind === "visible") {
      responses.set(runId, { text: true });
    } else if (kind === "silent") {
      responses.set(runId, response ?? {});
    } else if (response && !earlierToolResults.has(message)) {
      addSilentTurnResponse(response, message);
    }
  }
  return unanswered;
}

/**
 * Marks the activity of silent runs so chats can hide it. Work that starts after another session's
 * message in its run stays unmarked; `sessionSendRuns` names runs whose message is on an older page.
 */
export function markSilentTurnActivity(
  messages: unknown[],
  keepActivityFor?: ReadonlySet<string>,
  sessionSendRuns?: ReadonlySet<string>,
): unknown[] {
  if (messages.length < 2 || !messages.some(isSilentChatTurnEnd)) {
    return messages;
  }
  const turns = new ChatTurnVisibility();
  const handoffs = new Map<string, ContextHandoffFact>();
  for (const message of messages) {
    turns.observeRun(message);
    const handoff = readContextHandoffFact(message);
    if (handoff && !handoff.idle && isSilentChatTurnEnd(message)) {
      const runId = chatTurnRunId(message);
      if (runId) {
        handoffs.set(runId, handoff);
      }
    }
  }
  const isSilent = (runId: string) =>
    turns.outcome(runId) === "silent" && !keepActivityFor?.has(runId);
  const earlierToolResults = findEarlierToolResults(messages, sessionSendRuns);
  const unanswered = findUnansweredSessionSends(messages, earlierToolResults);
  const sentRuns = new Set(sessionSendRuns);
  return mapChatDisplayMessages(messages, (message) => {
    const sentRunId = readSessionSendInputRunId(message);
    if (sentRunId) {
      sentRuns.add(sentRunId);
      const silentTurnInput = unanswered.get(message);
      return silentTurnInput ? attachOpenClawTranscriptMeta(message, { silentTurnInput }) : message;
    }
    const runId = chatTurnRunId(message);
    const handoff = runId && handoffs.get(runId);
    if (handoff) {
      const fallback = readModelFallbackNotice(message);
      if (
        fallback?.toModel === handoff.route &&
        matchesPersistedClientRunId(fallback.runId, runId)
      ) {
        return attachOpenClawTranscriptMeta(message, {
          contextHandoff: { omitted: handoff.omitted, previousModel: handoff.previousModel },
        });
      }
    }
    if (!runId || !isSilent(runId) || !isChatTurnActivity(message)) {
      return message;
    }
    // Imported rows can arrive already marked, before their session message is known.
    return attachOpenClawTranscriptMeta(message, {
      silentTurnActivity: !sentRuns.has(runId) || earlierToolResults.has(message),
    });
  });
}
