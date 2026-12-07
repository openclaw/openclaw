import type { AgentMessage } from "openclaw/plugin-sdk/agent-harness-runtime";

export const DEFAULT_ACP_PREVIOUS_CONTEXT_MAX_CHARS = 80_000;
export const MIN_ACP_PREVIOUS_CONTEXT_MAX_CHARS = 8_000;
export const DEFAULT_ACP_PREVIOUS_MESSAGE_MAX_CHARS = 6_000;
const TOOL_RESULT_PREVIEW_MAX_CHARS = 400;

type CompactPreviousMessage = {
  role: string;
  content: string;
};

type CompactPreviousEntry = CompactPreviousMessage | { note: string };

// Compaction and branch summaries carry their text in `summary`, not `content`.
const SUMMARY_ROLES = new Set(["compactionSummary", "branchSummary"]);

function isSummaryMessage(message: AgentMessage): boolean {
  const role = (message as unknown as Record<string, unknown> | undefined)?.role;
  return typeof role === "string" && SUMMARY_ROLES.has(role);
}

function truncateText(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length <= maxChars) {
    return trimmed;
  }
  if (maxChars <= 1) {
    return "…";
  }
  return `${trimmed.slice(0, maxChars - 1)}…`;
}

function extractBlockSummary(block: unknown): string | undefined {
  if (!block || typeof block !== "object") {
    return undefined;
  }
  const record = block as Record<string, unknown>;
  const type = typeof record.type === "string" ? record.type : "";
  if (type === "text" && typeof record.text === "string") {
    const trimmed = record.text.trim();
    return trimmed || undefined;
  }
  if (type === "toolCall" || type === "tool_use") {
    const name =
      typeof record.name === "string" && record.name.trim() ? record.name.trim() : "tool";
    return `[toolCall:${name}]`;
  }
  if (type === "toolResult" || type === "tool_result") {
    const text =
      typeof record.text === "string"
        ? truncateText(record.text, TOOL_RESULT_PREVIEW_MAX_CHARS)
        : "";
    return text ? `[toolResult:${text}]` : "[toolResult]";
  }
  if (type === "image") {
    return "[image]";
  }
  // Omit thinking/reasoning blocks and opaque metadata to keep handoff prompts bounded.
  return undefined;
}

function compactMessage(
  message: AgentMessage,
  maxMessageChars: number,
): CompactPreviousMessage | undefined {
  if (!message || typeof message !== "object") {
    return undefined;
  }
  const record = message as unknown as Record<string, unknown>;
  const role =
    typeof record.role === "string" && record.role.trim() ? record.role.trim() : "message";
  const rawContent = record.content;
  let body = "";
  if (SUMMARY_ROLES.has(role) && typeof record.summary === "string") {
    body = truncateText(record.summary, maxMessageChars);
  } else if (typeof rawContent === "string") {
    body = truncateText(rawContent, maxMessageChars);
  } else if (Array.isArray(rawContent)) {
    const parts: string[] = [];
    for (const block of rawContent) {
      const summary = extractBlockSummary(block);
      if (summary) {
        parts.push(summary);
      }
    }
    body = truncateText(parts.join("\n"), maxMessageChars);
  }
  if (!body) {
    return undefined;
  }
  return { role, content: body };
}

export function resolveAcpPreviousContextMaxChars(options?: {
  maxChars?: number;
  contextTokenBudget?: number;
}): number {
  if (
    typeof options?.maxChars === "number" &&
    Number.isFinite(options.maxChars) &&
    options.maxChars > 0
  ) {
    return Math.floor(options.maxChars);
  }
  const tokenBudget = options?.contextTokenBudget;
  if (typeof tokenBudget === "number" && Number.isFinite(tokenBudget) && tokenBudget > 0) {
    // Reserve at most ~20% of the model context window (~4 chars/token => 0.8 chars/token),
    // capped at DEFAULT_ACP_PREVIOUS_CONTEXT_MAX_CHARS so large windows still stay fast and safe.
    const scaled = Math.floor(tokenBudget * 0.8);
    return Math.min(
      DEFAULT_ACP_PREVIOUS_CONTEXT_MAX_CHARS,
      Math.max(MIN_ACP_PREVIOUS_CONTEXT_MAX_CHARS, scaled),
    );
  }
  return DEFAULT_ACP_PREVIOUS_CONTEXT_MAX_CHARS;
}

function fitEncodedMessage(
  role: string,
  content: string,
  maxEncodedChars: number,
): CompactPreviousMessage | undefined {
  const emptyLen = JSON.stringify({ role, content: "" }).length;
  if (maxEncodedChars <= emptyLen) {
    return undefined;
  }
  const full: CompactPreviousMessage = { role, content };
  if (JSON.stringify(full).length <= maxEncodedChars) {
    return full;
  }
  let low = 1;
  let high = content.length;
  let best: CompactPreviousMessage | undefined;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const candidate: CompactPreviousMessage = { role, content: truncateText(content, mid) };
    if (JSON.stringify(candidate).length <= maxEncodedChars) {
      best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

/**
 * Formats prior OpenClaw messages for an ACP harness handoff turn while keeping
 * the serialized payload bounded and free of thinking/usage/binary bloat.
 */
export function formatAcpPreviousContext(
  previous: AgentMessage[],
  options?: {
    maxChars?: number;
    maxMessageChars?: number;
    contextTokenBudget?: number;
  },
): string | undefined {
  if (!Array.isArray(previous) || previous.length === 0) {
    return undefined;
  }
  const maxChars = resolveAcpPreviousContextMaxChars(options);
  const maxMessageChars =
    typeof options?.maxMessageChars === "number" &&
    Number.isFinite(options.maxMessageChars) &&
    options.maxMessageChars > 0
      ? Math.floor(options.maxMessageChars)
      : DEFAULT_ACP_PREVIOUS_MESSAGE_MAX_CHARS;

  const omissionNotice: CompactPreviousEntry = {
    note: "Earlier conversation messages were omitted to stay within the context budget.",
  };
  const noticeOverhead = JSON.stringify(omissionNotice).length + 1;

  // A leading compaction summary stands in for every older turn: keep it ahead of the recent
  // window (up to half the budget) so trimming never drops the only copy of earlier decisions.
  const pinnedBudget = Math.floor(maxChars / 2);
  const pinned: CompactPreviousMessage[] = [];
  let start = 0;
  let usedChars = 2; // outer "[]"
  while (start < previous.length && isSummaryMessage(previous[start])) {
    const summary = compactMessage(previous[start], pinnedBudget);
    const fitted = summary
      ? fitEncodedMessage(summary.role, summary.content, pinnedBudget - usedChars)
      : undefined;
    if (fitted) {
      pinned.push(fitted);
      usedChars += JSON.stringify(fitted).length + 1;
    }
    start += 1;
  }

  const selectedReversed: CompactPreviousMessage[] = [];
  let omitted = false;

  for (let i = previous.length - 1; i >= start; i -= 1) {
    const compacted = compactMessage(previous[i], maxMessageChars);
    if (!compacted) {
      continue;
    }
    const encodedLen = JSON.stringify(compacted).length + (selectedReversed.length > 0 ? 1 : 0);
    const hasMoreOlder = i > start;
    const budget = hasMoreOlder ? Math.max(0, maxChars - noticeOverhead) : maxChars;
    if (usedChars + encodedLen > budget) {
      omitted = true;
      if (selectedReversed.length === 0) {
        const fitted = fitEncodedMessage(
          compacted.role,
          compacted.content,
          Math.max(0, maxChars - usedChars - noticeOverhead),
        );
        if (fitted) {
          selectedReversed.push(fitted);
        }
      }
      break;
    }
    selectedReversed.push(compacted);
    usedChars += encodedLen;
  }

  if (selectedReversed.length === 0 && pinned.length === 0) {
    return undefined;
  }
  const ordered: CompactPreviousEntry[] = [
    ...pinned,
    ...(omitted ? [omissionNotice] : []),
    ...selectedReversed.toReversed(),
  ];
  return JSON.stringify(ordered);
}
