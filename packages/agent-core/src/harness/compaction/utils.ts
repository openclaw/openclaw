import {
  hasRuntimeContextMarker,
  type AssistantMessage,
  type Message,
} from "@openclaw/llm-core/types";
import { asOptionalRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import { sliceUtf16Safe, truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { AgentMessage } from "../../types.js";

const ENTRY_SEPARATOR = "\n\n";
// Room kept for the elision marker inside a truncated tool result.
const ELISION_MARKER_RESERVE_CHARS = 64;

export type { FileOperations } from "../types.js";

export {
  collectFileOperationMessageFact,
  computeFileLists,
  createFileOps,
  extractFileOpsFromFacts,
  extractFileOpsFromMessages,
  formatFileOperations,
  mergeSummaryFileOperations,
  type FileOperationMessageFact,
} from "./file-operations.js";

/** Extract visible summary text without normalizing valid model output. */
export function extractSummaryText(response: AssistantMessage): string | undefined {
  const summary = response.content
    .filter((block): block is { type: "text"; text: string } => block.type === "text")
    .map((block) => block.text)
    .join("\n");
  return summary.trim() ? summary : undefined;
}

const TOOL_RESULT_MAX_CHARS = 2000;
const IMPORTANT_TOOL_RESULT_TAIL =
  /(error|exception|failed|fatal|traceback|panic|stack trace|errno|exit code)/i;

export function stringifyCompactionValue(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "undefined";
  } catch {
    return "[unserializable]";
  }
}

function truncateForSummary(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  const tailChars = Math.min(Math.floor(maxChars * 0.3), 600);
  const diagnosticSearch = sliceUtf16Safe(text, -maxChars);
  const diagnosticMatches = [
    ...diagnosticSearch.matchAll(new RegExp(IMPORTANT_TOOL_RESULT_TAIL.source, "gi")),
  ];
  const diagnosticMatch =
    diagnosticMatches.findLast((match) =>
      /^(error|exception|fatal|panic|errno)$/i.test(match[0]),
    ) ?? diagnosticMatches.at(-1);
  if (diagnosticMatch) {
    const head = truncateUtf16Safe(text, maxChars - tailChars);
    const displacedHead = sliceUtf16Safe(text, Math.max(0, head.length - 32), maxChars);
    // A routine footer can match failure words. Never shorten the original
    // retained head when doing so would discard an existing diagnostic.
    if (!IMPORTANT_TOOL_RESULT_TAIL.test(displacedHead)) {
      const diagnosticOffset = text.length - diagnosticSearch.length + (diagnosticMatch.index ?? 0);
      const tailStart = Math.min(diagnosticOffset, text.length - tailChars);
      // An early diagnostic already lives in the retained prefix; reusing it
      // as a tail would overlap the head and miscount omitted characters.
      if (tailStart >= head.length) {
        const tail = sliceUtf16Safe(text, tailStart, tailStart + tailChars);
        const truncatedChars = text.length - head.length - tail.length;
        const omissionPosition = tailStart + tail.length < text.length ? "middle/trailing" : "more";
        // Commands usually report their actual failure last; preserve that tail
        // so branch and ordinary compaction summaries can explain what failed.
        return `${head}\n\n[... ${truncatedChars} ${omissionPosition} characters truncated]\n\n${tail}`;
      }
    }
  }
  const headBudget = maxChars - tailChars - ELISION_MARKER_RESERVE_CHARS;
  const prefix = truncateUtf16Safe(text, maxChars);
  // Preserve diagnostics the old prefix already held; ordinary results also
  // need their terminal facts, with the marker inside the same budget.
  const tail = IMPORTANT_TOOL_RESULT_TAIL.test(prefix) ? "" : sliceUtf16Safe(text, -tailChars);
  const head = tail ? truncateUtf16Safe(prefix, headBudget) : prefix;
  const truncatedChars = text.length - head.length - tail.length;
  return `${head}\n\n[... ${truncatedChars} more characters truncated]${tail ? `\n\n${tail}` : ""}`;
}

/** One block projection shared by payload serialization and detached token facts. */
function projectCompactionContentBlock(block: { type: string; content?: unknown; text?: string }): {
  text: string;
  omission?: string;
} {
  let text = "";
  if (
    (block.type === "text" || block.type === "toolResult" || block.type === "tool_result") &&
    block.text
  ) {
    text = block.text;
  } else if (
    (block.type === "toolResult" || block.type === "tool_result") &&
    typeof block.content === "string"
  ) {
    text = block.content;
  }
  return {
    text,
    ...(block.type !== "text" && !text
      ? {
          omission:
            block.type === "image"
              ? "[image data omitted from summary input]"
              : "[non-text data omitted from summary input]",
        }
      : {}),
  };
}

/** Project summary content once so rendering and token accounting share omission facts. */
export function getCompactionContent(
  content: string | Array<{ type: string; content?: unknown; text?: string }>,
): { text: string; omissionText: string } {
  if (typeof content === "string") {
    return { text: content, omissionText: "" };
  }
  const omissions = new Set<string>();
  const parts = content.map((block) => {
    const projected = projectCompactionContentBlock(block);
    if (projected.omission) {
      omissions.add(projected.omission);
    }
    return projected.text;
  });
  return { text: parts.filter(Boolean).join("\n"), omissionText: [...omissions].join("\n") };
}

const MAX_OMISSION_MESSAGES = 8;
const OMISSION_OVERFLOW = "[More image/non-text data omitted from summary input]";

// Compaction sees both model messages and harness-only AgentMessages. Sender
// metadata is only meaningful on user turns, so this deliberately accepts the
// minimal shared shape rather than forcing token accounting through an unsafe
// Message cast.
type PersistedSenderCarrier = { role: string };

/**
 * Return exactly the persisted-sender text which is projected into a user
 * conversation label. Keep this shared with token accounting: adding a label
 * to the prompt without charging it can make bounded compaction overflow.
 */
function formatPersistedSenderSuffix(message: PersistedSenderCarrier): string {
  if (message.role !== "user") {
    return "";
  }
  const metadata = asRecord(Reflect.get(message, "__openclaw"));
  if (!metadata) {
    return "";
  }
  const normalize = (value: unknown): string | undefined => {
    if (typeof value !== "string") {
      return undefined;
    }
    const normalized = value.replaceAll("\u0000", "").trim();
    return normalized || undefined;
  };
  const sender = {
    id: normalize(metadata.senderId),
    name: normalize(metadata.senderName),
    username: normalize(metadata.senderUsername),
  };
  // Display names and usernames are mutable and non-unique. They are useful
  // labels only once a stable sender ID anchors them; on their own they must
  // not turn a legacy/partial record into asserted author provenance.
  return sender.id ? ` sender=${JSON.stringify(sender)}` : "";
}

/** Origin label of a user-role message; compaction indexes and labels share it. */
export function compactionUserRole(message: PersistedSenderCarrier): string {
  if (hasRuntimeContextMarker(message)) {
    return "Runtime context";
  }
  if (Reflect.get(message, "synthetic") === true) {
    return "Synthetic input";
  }
  if (Reflect.get(message, "operatorMessage") !== undefined) {
    return "Operator input";
  }
  const metadata = asRecord(Reflect.get(message, "__openclaw"));
  if (metadata?.beforeAgentRunBlocked !== undefined) {
    return "Internal system input";
  }
  const rawProvenance = Reflect.get(message, "provenance");
  // Unmarked external turns are a shipped transcript contract. An explicit
  // unrecognized record must not acquire that legacy meaning by normalization.
  if (rawProvenance === undefined) {
    return "User";
  }
  const provenance = asRecord(rawProvenance);
  switch (provenance?.kind) {
    case "external_user":
      return "User";
    case "realtime_voice":
      // Talk persists actual spoken user text outside the foreground turn.
      return provenance.sourceChannel === "talk" ? "User" : "Unknown-origin input";
    case "inter_session":
      return "Inter-session input";
    case "internal_system":
      return "Internal system input";
    default:
      return "Unknown-origin input";
  }
}

/** Compaction request attribution only; admitted internal inputs still start runtime turns. */
function isCompactionUserRequest(message: PersistedSenderCarrier): boolean {
  return message.role === "user" && compactionUserRole(message) === "User";
}

/** Callers retain their text projection; request attribution has one owner. */
export function findLatestCompactionUserMessage(
  messages: readonly AgentMessage[],
  getText: (message: Extract<AgentMessage, { role: "user" }>) => string,
): Extract<AgentMessage, { role: "user" }> | undefined {
  return messages.findLast(
    (message): message is Extract<AgentMessage, { role: "user" }> =>
      message.role === "user" &&
      isCompactionUserRequest(message) &&
      Boolean(getText(message).trim()),
  );
}

const CREDENTIAL_PATTERNS = [
  /\b(?:sk|pk|rk|ghp|gho|ghu|ghs|github_pat|xox[abprs]|glpat|AKIA|AIza)[-_A-Za-z0-9]{16,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g,
  /\b(?:api[_-]?key|token|secret|password|passwd|authorization|bearer)\b\s*[:=]\s*["']?[^\s"']{8,}/gi,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
];

/**
 * Text quoted verbatim into compaction artifacts. Summaries are persisted and replayed
 * on every later request, so credential shapes are redacted here, before any caller
 * clips an excerpt that could leave a fragment. The transcript itself stays raw.
 */
export function extractCompactionMessageText(message: AgentMessage): string {
  const content = Reflect.get(message, "content");
  // `trim()` is only a blankness test. Quoted text is persisted verbatim, so leading and
  // trailing whitespace must survive; only whitespace-only blocks are skipped.
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content
            .flatMap((block) => {
              const value =
                block && typeof block === "object" ? Reflect.get(block, "text") : undefined;
              return typeof value === "string" && value.trim() ? [value] : [];
            })
            .join("\n")
        : "";
  return CREDENTIAL_PATTERNS.reduce((value, pattern) => value.replace(pattern, "[redacted]"), text);
}

/** Shared by summary input, preserved excerpts, and their token accounting. */
export function formatCompactionUserLabel(message: PersistedSenderCarrier): string {
  return `${compactionUserRole(message)}${formatPersistedSenderSuffix(message)}`;
}

/** Serialize LLM messages to plain text for summarization prompts. */
export function serializeConversation(messages: Message[]): string {
  const parts: string[] = [];
  let omissionMessages = 0;
  for (const msg of messages) {
    // Carriers remain in replay for thinking-prefix binding, never in summaries.
    if (hasRuntimeContextMarker(msg)) {
      continue;
    }
    if (msg.role === "user" || msg.role === "toolResult") {
      const { text, omissionText } = getCompactionContent(msg.content);
      // At most eight per-message omission notes and one aggregate overflow note.
      const phase = omissionPhase(omissionMessages);
      if (omissionText) {
        omissionMessages += 1;
      }
      if (omissionText && phase === 1) {
        parts.push(OMISSION_OVERFLOW);
      }
      const content = [
        phase === 0 ? omissionText : "",
        msg.role === "toolResult" ? truncateForSummary(text, TOOL_RESULT_MAX_CHARS) : text,
      ]
        .filter(Boolean)
        .join("\n");
      if (content) {
        parts.push(
          msg.role === "toolResult"
            ? `[Tool result]: ${content}`
            : `[${formatCompactionUserLabel(msg)}]: ${content}`,
        );
      }
    } else if (msg.role === "assistant") {
      const textParts: string[] = [];
      const toolCalls: string[] = [];
      for (const block of msg.content) {
        if (block.type === "text") {
          textParts.push(block.text);
        } else if (block.type === "toolCall") {
          const argsStr = Object.entries(block.arguments)
            .map(([key, value]) => `${key}=${stringifyCompactionValue(value)}`)
            .join(", ");
          toolCalls.push(`${block.name}(${argsStr})`);
        }
      }
      if (textParts.length > 0) {
        parts.push(`[Assistant]: ${textParts.join("\n")}`);
      }
      if (toolCalls.length > 0) {
        parts.push(`[Assistant tool calls]: ${toolCalls.join("; ")}`);
      }
    }
  }
  return parts.join(ENTRY_SEPARATOR);
}

function omissionPhase(count: number): 0 | 1 | 2 {
  return count < MAX_OMISSION_MESSAGES ? 0 : count === MAX_OMISSION_MESSAGES ? 1 : 2;
}
