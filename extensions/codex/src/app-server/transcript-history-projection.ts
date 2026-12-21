import { Buffer } from "node:buffer";
import type { AgentMessage } from "openclaw/plugin-sdk/agent-harness-runtime";
import type { AssistantMessage, Usage } from "openclaw/plugin-sdk/llm";
import type { SessionTranscriptMessageEntry } from "openclaw/plugin-sdk/session-transcript-runtime";
import { isRecord, normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { truncateUtf8Prefix } from "openclaw/plugin-sdk/text-utility-runtime";
import { readCodexAsyncQuestions } from "./async-questions.js";
import { projectCodexModelHistory } from "./codex-model-history.js";
import {
  codexProviderRefusalDiagnostics,
  readCodexProviderRefusal,
} from "./event-projector-values.js";
import type { CodexThread, CodexThreadItem, CodexTurn, JsonValue } from "./protocol.js";
import { attachCodexMirrorIdentity } from "./upstream-prompt-provenance.js";
import { redactAudioText } from "./voice-privacy.js";

const CODEX_HISTORY_IMPORT_MAX_MESSAGES = 200;
const CODEX_HISTORY_IMPORT_MAX_BYTES = 512 * 1024;
const CODEX_HISTORY_IMPORT_MAX_MESSAGE_BYTES = 64 * 1024;
const CODEX_HISTORY_TRUNCATION_SUFFIX = "\n\n[Message truncated during Codex history import.]";
const CODEX_HISTORY_ASSISTANT_PROVIDER = "openai";
const CODEX_HISTORY_ZERO_USAGE: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

type BoundedCodexThreadHistoryProjection = {
  responseItems: JsonValue[];
  transcriptMessages: AgentMessage[];
};

type ProjectedCodexHistoryMessage = {
  message: Extract<AgentMessage, { role: "user" | "assistant" }>;
  nativeOffset?: number;
  responseItem: JsonValue;
  messageBytes: number;
};

function projectCodexHistoryMessage(
  message: ProjectedCodexHistoryMessage["message"],
  text: string,
): ProjectedCodexHistoryMessage {
  const phase =
    message.role === "assistant" &&
    "phase" in message &&
    (message.phase === "commentary" || message.phase === "final_answer")
      ? message.phase
      : undefined;
  return {
    message,
    responseItem: {
      type: "message",
      role: message.role,
      content: [{ type: message.role === "assistant" ? "output_text" : "input_text", text }],
      ...(phase ? { phase } : {}),
    },
    messageBytes:
      Buffer.byteLength(text, "utf8") +
      (message.role === "assistant"
        ? Buffer.byteLength(message.errorMessage ?? "", "utf8") +
          (message.diagnostics ? Buffer.byteLength(JSON.stringify(message.diagnostics), "utf8") : 0)
        : 0),
  };
}

function normalizeImportedHistoryText(value: unknown): string | undefined {
  const source = normalizeOptionalString(value);
  const text = source && redactAudioText(source);
  if (!text) {
    return undefined;
  }
  if (Buffer.byteLength(text, "utf8") <= CODEX_HISTORY_IMPORT_MAX_MESSAGE_BYTES) {
    return text;
  }
  const suffixBytes = Buffer.byteLength(CODEX_HISTORY_TRUNCATION_SUFFIX, "utf8");
  const contentLimitBytes = Math.max(0, CODEX_HISTORY_IMPORT_MAX_MESSAGE_BYTES - suffixBytes);
  return `${truncateUtf8Prefix(text, contentLimitBytes)}${CODEX_HISTORY_TRUNCATION_SUFFIX}`;
}

export function projectCodexUserItemText(item: Record<string, unknown>): string | undefined {
  if (!Array.isArray(item.content)) {
    return undefined;
  }
  const parts: string[] = [];
  for (const input of item.content) {
    if (!isRecord(input)) {
      continue;
    }
    if (input.type === "text") {
      const text = normalizeImportedHistoryText(input.text);
      if (text) {
        parts.push(text);
      }
      continue;
    }
    if (input.type === "image" || input.type === "localImage") {
      parts.push("[Image attachment]");
      continue;
    }
    if (input.type === "audio" || input.type === "localAudio" || input.type === "local_audio") {
      parts.push("[Audio attachment]");
    }
    if (input.type === "skill" || input.type === "mention") {
      const name = normalizeOptionalString(input.name);
      if (name) {
        parts.push(`${input.type === "skill" ? "$" : "@"}${name}`);
      }
    }
  }
  return normalizeImportedHistoryText(parts.join("\n"));
}

function selectTurnsThroughBoundary(
  thread: CodexThread,
  throughTurnId: string | null,
): NonNullable<CodexThread["turns"]> {
  if (throughTurnId === null) {
    return [];
  }
  const turns = thread.turns ?? [];
  const boundaryIndex = turns.findIndex((turn) => turn.id === throughTurnId);
  if (boundaryIndex < 0) {
    throw new Error(`Codex history boundary turn not found: ${throughTurnId}`);
  }
  const boundary = turns[boundaryIndex];
  if (
    boundary?.status !== "completed" &&
    boundary?.status !== "interrupted" &&
    boundary?.status !== "failed"
  ) {
    throw new Error(`Codex history boundary turn is not terminal: ${throughTurnId}`);
  }
  return turns.slice(0, boundaryIndex + 1);
}

// Each gap counts discarded native rows before, between or after retained messages.
// Their payloads are unnecessary, but their positions affect timestamps and fallback IDs.
const omittedItems = Symbol("omitted history items");
type HistoryTurn = CodexTurn & {
  [omittedItems]?: { gaps: number[]; hasAnswer: boolean; capped: boolean };
};

function isTerminalHistoryAnswer(item: CodexThreadItem) {
  return (
    item.type === "agentMessage" &&
    item.phase !== "commentary" &&
    item.delivery !== "async" &&
    Boolean(normalizeOptionalString(item.text))
  );
}

function projectCodexThreadHistory(params: {
  partialTurn?: boolean;
  thread: CodexThread;
  turns: HistoryTurn[];
  importedAt: number;
  modelProvider?: string;
}): ProjectedCodexHistoryMessage[] {
  const projected: ProjectedCodexHistoryMessage[] = [];
  const assistantFields = {
    api: "openai-chatgpt-responses" as const,
    provider:
      normalizeOptionalString(params.modelProvider) ??
      normalizeOptionalString(params.thread.modelProvider) ??
      CODEX_HISTORY_ASSISTANT_PROVIDER,
    model: "native-history",
    usage: CODEX_HISTORY_ZERO_USAGE,
  };
  const threadTimestamp =
    typeof params.thread.createdAt === "number" && Number.isFinite(params.thread.createdAt)
      ? params.thread.createdAt * 1000
      : params.importedAt;
  let itemOffset = 0;
  for (const turn of params.turns) {
    const refusal =
      turn.status === "failed"
        ? readCodexProviderRefusal(turn.error?.message, turn.error?.codexErrorInfo, {
            misalignment: turn.error?.misalignment,
            nativeThreadId: params.thread.id,
            nativeTurnId: turn.id,
          })
        : undefined;
    const omitted = turn[omittedItems];
    itemOffset += omitted?.gaps[0] ?? 0;
    let hasAssistantMessage = omitted?.hasAnswer ?? false;
    for (const [index, item] of turn.items.entries()) {
      const nativeOffset = itemOffset;
      const itemId = normalizeOptionalString(item.id);
      const identity = `${turn.id}:${itemId ?? itemOffset}`;
      const timestampSeconds =
        item.type === "agentMessage"
          ? (turn.completedAt ?? turn.startedAt)
          : (turn.startedAt ?? turn.completedAt);
      const timestamp =
        typeof timestampSeconds === "number" && Number.isFinite(timestampSeconds)
          ? timestampSeconds * 1000 + itemOffset
          : threadTimestamp + itemOffset;
      const text =
        item.type === "userMessage"
          ? projectCodexUserItemText(item)
          : item.type === "agentMessage"
            ? normalizeImportedHistoryText(item.text)
            : undefined;
      const role =
        item.type === "userMessage"
          ? ("user" as const)
          : item.type === "agentMessage"
            ? ("assistant" as const)
            : undefined;
      itemOffset += 1 + (omitted?.gaps[index + 1] ?? 0);
      if (!text || !role) {
        continue;
      }
      const phase =
        item.phase === "commentary" || item.phase === "final_answer" ? item.phase : undefined;
      const asyncDelivery = item.delivery === "async";
      const terminalAssistant = isTerminalHistoryAnswer(item);
      hasAssistantMessage ||= terminalAssistant;
      const questions = asyncDelivery ? readCodexAsyncQuestions(item.questions) : undefined;
      const message =
        role === "assistant"
          ? attachCodexMirrorIdentity(
              {
                role,
                content: [{ type: "text", text }],
                ...assistantFields,
                stopReason:
                  turn.status === "interrupted"
                    ? "aborted"
                    : turn.status === "failed"
                      ? "error"
                      : "stop",
                ...(turn.status === "failed" && turn.error?.message
                  ? { errorMessage: redactAudioText(turn.error.message) }
                  : {}),
                ...codexProviderRefusalDiagnostics(
                  terminalAssistant ? refusal : undefined,
                  timestamp,
                ),
                ...(phase ? { phase } : {}),
                ...(asyncDelivery && itemId
                  ? { openclawAsyncDelivery: { itemId, ...(questions ? { questions } : {}) } }
                  : {}),
                timestamp,
              } satisfies AssistantMessage,
              identity,
            )
          : attachCodexMirrorIdentity({ role, content: text, timestamp }, identity);
      projected.push({ ...projectCodexHistoryMessage(message, text), nativeOffset });
    }
    if (
      !params.partialTurn &&
      !hasAssistantMessage &&
      turn.status === "failed" &&
      turn.error?.message
    ) {
      const timestamp = (turn.completedAt ?? turn.startedAt ?? threadTimestamp / 1000) * 1000;
      const text = normalizeImportedHistoryText(turn.error.message) ?? "Codex turn failed.";
      const message: AssistantMessage = attachCodexMirrorIdentity(
        {
          role: "assistant",
          content: [],
          ...assistantFields,
          stopReason: "error",
          errorMessage: text,
          ...codexProviderRefusalDiagnostics(refusal, timestamp),
          timestamp,
        },
        `${turn.id}:assistant`,
      );
      projected.push(projectCodexHistoryMessage(message, ""));
    }
  }
  return projected;
}

function createHistoryTailBudget() {
  let remainingMessages = CODEX_HISTORY_IMPORT_MAX_MESSAGES;
  let remainingBytes = CODEX_HISTORY_IMPORT_MAX_BYTES;
  return {
    take: ({ messageBytes }: ProjectedCodexHistoryMessage) => {
      if (remainingMessages === 0 || messageBytes > remainingBytes) {
        return false;
      }
      remainingMessages--;
      remainingBytes -= messageBytes;
      return true;
    },
    get full() {
      return remainingMessages === 0 || remainingBytes === 0;
    },
  };
}

function selectBoundedCodexHistoryTail(projected: ProjectedCodexHistoryMessage[]) {
  const budget = createHistoryTailBudget();
  let start = projected.length;
  while (start) {
    const candidate = projected[start - 1];
    if (!candidate || !budget.take(candidate)) {
      break;
    }
    start--;
  }
  return { selected: projected.slice(start), capped: start > 0 || budget.full };
}

function compactHistoryItem(item: CodexThreadItem): CodexThreadItem | undefined {
  const user = item.type === "userMessage";
  const text = user
    ? projectCodexUserItemText(item)
    : item.type === "agentMessage"
      ? normalizeImportedHistoryText(item.text)
      : undefined;
  if (!text) {
    return undefined;
  }
  return {
    id: item.id,
    type: item.type,
    title: null,
    status: null,
    name: null,
    tool: null,
    server: null,
    command: null,
    cwd: null,
    query: null,
    aggregatedOutput: null,
    changes: [],
    text: user ? "" : text,
    ...(user ? { content: [{ type: "text", text }] } : {}),
    ...(item.phase === "final_answer" || item.phase === "commentary" ? { phase: item.phase } : {}),
    ...(item.delivery === "async"
      ? { delivery: "async", questions: readCodexAsyncQuestions(item.questions) }
      : {}),
  };
}

export function createCodexHistoryTailReader(thread: CodexThread) {
  const budget = createHistoryTailBudget();
  const importedAt = Date.now();
  return async (
    turn: CodexTurn,
    pages: AsyncIterable<CodexTurn["items"]>,
    options: { importing: boolean; baseline: boolean },
  ) => {
    const items: CodexThreadItem[] = [];
    const gaps: number[] = [];
    let skipped = 0;
    let hasAnswer = false;
    let userMessageCount = 0;
    let more = true;
    let missingAnswer =
      options.importing && turn.status === "failed" && Boolean(turn.error?.message);
    for await (const page of pages) {
      if (options.baseline) {
        userMessageCount += page.filter((item) => item.type === "userMessage").length;
      }
      if (options.importing && (more || missingAnswer)) {
        for (const raw of page) {
          if (!more) {
            skipped++;
            if (missingAnswer && isTerminalHistoryAnswer(raw)) {
              hasAnswer = true;
              missingAnswer = false;
            }
            continue;
          }
          const item = compactHistoryItem(raw);
          if (!item) {
            skipped++;
            continue;
          }
          const [projected] = projectCodexThreadHistory({
            thread,
            turns: [{ ...turn, items: [item] }],
            importedAt,
            partialTurn: true,
          });
          const answer = missingAnswer && isTerminalHistoryAnswer(item);
          if (projected && budget.take(projected)) {
            items.push(item);
            gaps.push(skipped);
            skipped = 0;
            more = !budget.full;
          } else {
            skipped++;
            hasAnswer = answer;
            more = false;
          }
          missingAnswer &&= !answer;
        }
      } else if (options.importing) {
        skipped += page.length;
      }
      if (!more && !missingAnswer && !options.baseline) {
        break;
      }
    }
    if (missingAnswer && more) {
      const [failure] = projectCodexThreadHistory({
        thread,
        turns: [{ ...turn, items: [] }],
        importedAt,
      });
      more = Boolean(failure && budget.take(failure) && !budget.full);
    }
    const selected: HistoryTurn = { ...turn, items: items.toReversed() };
    if (!more || skipped || gaps.some(Boolean)) {
      gaps.push(skipped);
      selected[omittedItems] = { gaps: gaps.toReversed(), hasAnswer, capped: !more };
    }
    return { selected, userMessageCount, more };
  };
}

export function projectBoundedCodexThreadHistory(params: {
  thread: CodexThread;
  throughTurnId: string | null;
  importedAt: number;
  modelProvider?: string | null;
}): BoundedCodexThreadHistoryProjection {
  const turns: HistoryTurn[] = selectTurnsThroughBoundary(params.thread, params.throughTurnId);
  const projected = projectCodexThreadHistory({
    thread: params.thread,
    turns,
    importedAt: params.importedAt,
    ...(params.modelProvider ? { modelProvider: params.modelProvider } : {}),
  });
  const { selected, capped } = selectBoundedCodexHistoryTail(projected);
  // Page cursors don't expose an absolute position. When a budget binds,
  // both readers count from the first retained native item. Synthetic errors
  // use the turn timestamp directly and do not contribute an item offset.
  if (capped || turns[0]?.[omittedItems]?.capped) {
    const origin = selected.find((row) => row.nativeOffset !== undefined)?.nativeOffset ?? 0;
    for (const { message, nativeOffset } of selected) {
      if (nativeOffset === undefined) {
        continue;
      }
      message.timestamp -= origin;
      if (message.role === "assistant") {
        for (const diagnostic of message.diagnostics ?? []) {
          diagnostic.timestamp = message.timestamp;
        }
      }
    }
  }
  return {
    responseItems: selected
      .filter(
        ({ message }) =>
          message.role !== "assistant" ||
          (message.stopReason !== "aborted" &&
            message.stopReason !== "error" &&
            !("openclawAsyncDelivery" in message)),
      )
      .map(({ responseItem }) => responseItem),
    transcriptMessages: selected.map(({ message }) => message),
  };
}

export function projectBoundedCodexVisibleSessionHistory(
  entries: readonly SessionTranscriptMessageEntry[],
): JsonValue[] {
  const projected: ProjectedCodexHistoryMessage[] = [];
  for (const message of projectCodexModelHistory(entries.map((entry) => entry.message))) {
    if ((message.role !== "user" && message.role !== "assistant") || !("content" in message)) {
      continue;
    }
    if (
      message.role === "assistant" &&
      (message.stopReason === "aborted" ||
        message.stopReason === "error" ||
        "openclawAsyncDelivery" in message)
    ) {
      continue;
    }
    const content = message.content;
    const text = normalizeImportedHistoryText(
      typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content
              .flatMap((part) =>
                part && typeof part === "object" && "text" in part && typeof part.text === "string"
                  ? [part.text]
                  : [],
              )
              .join("\n")
          : undefined,
    );
    if (!text) {
      continue;
    }
    projected.push(projectCodexHistoryMessage(message, text));
  }
  return selectBoundedCodexHistoryTail(projected).selected.map(({ responseItem }) => responseItem);
}
