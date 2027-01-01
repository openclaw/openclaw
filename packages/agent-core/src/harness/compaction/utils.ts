import {
  hasRuntimeContextMarker,
  type AssistantMessage,
  type Message,
} from "@openclaw/llm-core/types";
import { asOptionalRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import { sliceUtf16Safe, truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { AgentMessage } from "../../types.js";

const ENTRY_SEPARATOR = "\n\n";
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
    if (!IMPORTANT_TOOL_RESULT_TAIL.test(displacedHead)) {
      const diagnosticOffset = text.length - diagnosticSearch.length + (diagnosticMatch.index ?? 0);
      const tailStart = Math.min(diagnosticOffset, text.length - tailChars);
      if (tailStart >= head.length) {
        const tail = sliceUtf16Safe(text, tailStart, tailStart + tailChars);
        const truncatedChars = text.length - head.length - tail.length;
        const omissionPosition = tailStart + tail.length < text.length ? "middle/trailing" : "more";
        return `${head}\n\n[... ${truncatedChars} ${omissionPosition} characters truncated]\n\n${tail}`;
      }
    }
  }
  const headBudget = maxChars - tailChars - ELISION_MARKER_RESERVE_CHARS;
  const prefix = truncateUtf16Safe(text, maxChars);
  const tail = IMPORTANT_TOOL_RESULT_TAIL.test(prefix) ? "" : sliceUtf16Safe(text, -tailChars);
  const head = tail ? truncateUtf16Safe(prefix, headBudget) : prefix;
  const truncatedChars = text.length - head.length - tail.length;
  return `${head}\n\n[... ${truncatedChars} more characters truncated]${tail ? `\n\n${tail}` : ""}`;
}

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

type PersistedSenderCarrier = { role: string };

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
  return sender.id ? ` sender=${JSON.stringify(sender)}` : "";
}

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
  if (rawProvenance === undefined) {
    return "User";
  }
  const provenance = asRecord(rawProvenance);
  switch (provenance?.kind) {
    case "external_user":
      return "User";
    case "realtime_voice":
      return provenance.sourceChannel === "talk" ? "User" : "Unknown-origin input";
    case "inter_session":
      return "Inter-session input";
    case "internal_system":
      return "Internal system input";
    default:
      return "Unknown-origin input";
  }
}

function isCompactionUserRequest(message: PersistedSenderCarrier): boolean {
  return message.role === "user" && compactionUserRole(message) === "User";
}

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

export function extractCompactionMessageText(message: AgentMessage): string {
  const content = Reflect.get(message, "content");
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content
            .flatMap((block) => {
              const value =
                block && typeof block === "object" ? Reflect.get(block, "text") : undefined;
              return typeof value === "string" ? [value] : [];
            })
            .join("\n")
        : "";
  return CREDENTIAL_PATTERNS.reduce((value, pattern) => value.replace(pattern, "[redacted]"), text);
}

export function formatCompactionUserLabel(message: PersistedSenderCarrier): string {
  return `${compactionUserRole(message)}${formatPersistedSenderSuffix(message)}`;
}

export function serializeConversation(
  messages: Message[],
  toolResultMaxChars = TOOL_RESULT_MAX_CHARS,
): string {
  const parts: string[] = [];
  let omissionMessages = 0;
  for (const msg of messages) {
    if (hasRuntimeContextMarker(msg)) {
      continue;
    }
    if (msg.role === "user" || msg.role === "toolResult") {
      const { text, omissionText } = getCompactionContent(msg.content);
      const phase = omissionPhase(omissionMessages);
      if (omissionText) {
        omissionMessages += 1;
      }
      if (omissionText && phase === 1) {
        parts.push(OMISSION_OVERFLOW);
      }
      const content = [
        phase === 0 ? omissionText : "",
        msg.role === "toolResult" ? truncateForSummary(text, toolResultMaxChars) : text,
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
