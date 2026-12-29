import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveToolUseId } from "../chat/tool-content.js";
import { matchesPersistedClientRunId } from "../config/sessions/terminal-status.js";
import {
  isSubagentCoordinationInputProvenance,
  normalizeInputProvenance,
} from "../sessions/input-provenance.js";
import { readNestedToolActivity } from "../sessions/nested-tool-activity.js";
import {
  readSessionTranscriptFailureRunId,
  readSessionTranscriptRunId,
} from "../sessions/transcript-events.js";
import {
  extractAssistantTranscriptSourceText,
  isSilentAssistantTranscriptMessage,
  parseAssistantTextSignature,
  readAssistantTextBlocksForPhase,
  readTerminalSourceReplyDeliveryMirror,
  resolveAssistantMessagePhase,
} from "../shared/chat-message-content.js";
import { type ContextHandoffFact, readContextHandoffFact } from "../shared/context-handoff-fact.js";
import { readModelFallbackNotice } from "../shared/model-fallback-notice.js";
import { resolveAnsweringRunId } from "../shared/session-send-input.js";
import { isOpenClawDeliveryMirrorAssistantMessage } from "../shared/transcript-only-openclaw-assistant.js";
import {
  extractAssistantTextForSilentCheck,
  hasAssistantDisplayableNonTextContent,
  hasTranscriptMediaFacts,
  isAssistantInternalReasoningContentType,
  isAssistantTextContentType,
  isChatHistoryToolActivityBlock,
  isLegacySessionsSendFailureNoticeMessage,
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

/**
 * Returns the run that answers a visible message another session sent with `sessions_send`.
 * Chats hide messages from a chat's own subagents and old delivery failure notices.
 */
export function readSessionSendInputRunId(
  value: unknown,
  isSubagentSession?: (sessionKey: string) => boolean,
): string | undefined {
  const message = asOptionalRecord(value);
  const provenance = normalizeInputProvenance(message?.provenance);
  // Chat display projects these inputs as assistant rows, so the role does not identify them.
  if (provenance?.kind !== "inter_session" || provenance.sourceTool !== "sessions_send") {
    return undefined;
  }
  const source = provenance.sourceSessionKey;
  if (
    !message ||
    message.display === false ||
    isLegacySessionsSendFailureNoticeMessage(message) ||
    isSubagentCoordinationInputProvenance(provenance) ||
    (source && isSubagentSession?.(source))
  ) {
    return undefined;
  }
  const metadata = asOptionalRecord(message["__openclaw"]);
  return resolveAnsweringRunId(metadata, message.idempotencyKey ?? metadata?.idempotencyKey);
}

type SilentTurnResponse = { text?: true; commentary?: true; tools?: true; reasoning?: true };

/** Returns the tools a row starts, or the tools whose results it carries. */
export function readToolUseIds(value: unknown): { calls: string[]; results: string[] } {
  const message = asOptionalRecord(value);
  const isResult = message?.role === "toolResult" || message?.role === "tool";
  const content = Array.isArray(message?.content) ? message.content : [];
  const blocks = isResult ? [message] : content.filter(isChatHistoryToolActivityBlock);
  const ids = blocks.flatMap((block) => {
    const record = asOptionalRecord(block);
    return (record && resolveToolUseId(record)) ?? [];
  });
  return message?.role === "assistant" ? { calls: ids, results: [] } : { calls: [], results: ids };
}

function addSilentTurnResponse(response: SilentTurnResponse, value: unknown): void {
  const message = asOptionalRecord(value);
  if (message?.role !== "assistant") {
    // A result belongs to its call, which may precede the session message.
    if (!readToolUseIds(message).results.length) {
      response.tools = true;
    }
    return;
  }
  const content = Array.isArray(message.content) ? message.content : [];
  const blocks = content.map(asOptionalRecord);
  const hasTools = blocks.some(isChatHistoryToolActivityBlock);
  // Chats show commentary with a provider ID if set to. They show other commentary only in a tool
  // row whose text blocks carry no label of their own.
  const hidden = new Set<unknown>();
  const moved = new Set<unknown>();
  for (const block of readAssistantTextBlocksForPhase(message, "commentary")) {
    const signature = parseAssistantTextSignature(block);
    const hasId = Boolean(signature?.id?.trim());
    if (hasId && block.text.trim()) {
      response.commentary = true;
    }
    if (hasId && !signature?.phase) {
      moved.add(block);
    }
    if (hasId || signature?.phase || !hasTools) {
      hidden.add(block);
    }
  }
  const isCommentaryText =
    typeof message.content === "string" && resolveAssistantMessagePhase(message) === "commentary";
  const answer = hidden.size
    ? { ...message, content: content.filter((block) => !hidden.has(block)) }
    : message;
  if (!isCommentaryText && extractAssistantTranscriptSourceText(answer)?.trim()) {
    response.text = true;
  }
  // Chats hide the reasoning in a tool row together with its tools, never show empty reasoning, and
  // drop a row that is still commentary. Only commentary with an unlabelled ID leaves its row.
  const rest = { ...message, content: content.filter((block) => !moved.has(block)) };
  if (hasTools) {
    response.tools = true;
  } else if (
    resolveAssistantMessagePhase(rest) !== "commentary" &&
    blocks.some(
      (block) =>
        block?.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim(),
    )
  ) {
    response.reasoning = true;
  }
}

/**
 * Finds session messages whose run then ended silently without text or a delivery, with the
 * hideable work that followed. What the run delivered before the message does not answer it.
 */
function findUnansweredSessionSends(
  messages: unknown[],
  isSubagentSession?: (sessionKey: string) => boolean,
): ReadonlyMap<unknown, SilentTurnResponse> {
  const responses = new Map<string, SilentTurnResponse>();
  const unanswered = new Map<unknown, SilentTurnResponse>();
  for (const message of messages.toReversed()) {
    const sentRunId = readSessionSendInputRunId(message, isSubagentSession);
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
      const ended = response ?? {};
      // An end without text can still carry reasoning. Chats drop a NO_REPLY row entirely.
      if (!isSilentAssistantTranscriptMessage(message)) {
        addSilentTurnResponse(ended, message);
      }
      responses.set(runId, ended);
    } else if (response) {
      addSilentTurnResponse(response, message);
    }
  }
  return unanswered;
}

/**
 * Marks the activity of silent runs so chats can hide it. Work that starts after another session's
 * message in its run stays unmarked; `sessionSendRuns` holds runs whose message is on an older page, with the tools started since.
 */
export function markSilentTurnActivity(
  messages: unknown[],
  keepActivityFor?: ReadonlySet<string>,
  sessionSendRuns?: ReadonlyMap<string, ReadonlySet<string>>,
  isSubagentSession?: (sessionKey: string) => boolean,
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
  const unanswered = findUnansweredSessionSends(messages, isSubagentSession);
  const callsAfterSend = new Map<string, Set<string>>();
  sessionSendRuns?.forEach((calls, runId) => callsAfterSend.set(runId, new Set(calls)));
  return mapChatDisplayMessages(messages, (message) => {
    const sentRunId = readSessionSendInputRunId(message, isSubagentSession);
    if (sentRunId) {
      if (!callsAfterSend.has(sentRunId)) {
        callsAfterSend.set(sentRunId, new Set());
      }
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
    const started = callsAfterSend.get(runId);
    const { calls, results } = readToolUseIds(message);
    calls.forEach((id) => started?.add(id));
    // Imported rows can arrive already marked, before their session message is known.
    return attachOpenClawTranscriptMeta(message, {
      silentTurnActivity:
        !started || (results.length > 0 && !results.some((id) => started.has(id))),
    });
  });
}
