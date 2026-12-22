import {
  convertToLlm,
  estimateTokens,
  IMAGE_BLOCK_TOKENS,
  serializeConversation,
} from "openclaw/plugin-sdk/agent-core";
import type { AgentMessage } from "openclaw/plugin-sdk/agent-harness-runtime";
import { truncateUtf8Prefix } from "openclaw/plugin-sdk/text-utility-runtime";

function truncateUtf8Suffix(value: string, maxBytes: number): string {
  if (maxBytes <= 0) {
    return "";
  }
  if (value.length <= maxBytes && Buffer.byteLength(value) <= maxBytes) {
    return value;
  }
  // Extra UTF-16 unit shields split surrogates; fractional limits need the original byte length.
  const bytes = Buffer.from(Number.isInteger(maxBytes) ? value.slice(-maxBytes - 1) : value);
  let start = bytes.byteLength - maxBytes;
  while (start < bytes.byteLength && ((bytes[start] ?? 0) & 0xc0) === 0x80) {
    start += 1;
  }
  return bytes.subarray(start).toString("utf8");
}

const PART_SEPARATOR = "\n\n";
const CONTEXT_HEADER = "Conversation context before this turn:\n";
const HISTORY_OMITTED = "[Earlier conversation omitted to fit the prompt limit]";
const SUMMARY_EXCERPT = "[Summary excerpt: the rest was omitted to fit the prompt limit]";
const MIN_EXCERPT_BYTES = 1_024;
const MESSAGE_EXCERPT = "[Message excerpt: the beginning was omitted to fit the prompt limit]";

type SummaryMessage = Extract<AgentMessage, { role: "compactionSummary" | "branchSummary" }>;

function isSummaryMessage(message: AgentMessage): message is SummaryMessage {
  return message.role === "compactionSummary" || message.role === "branchSummary";
}

function serializeMessages(selected: AgentMessage[]) {
  return selected.length ? serializeConversation(convertToLlm(selected)).trim() : "";
}

function serializeReplay(messages: readonly AgentMessage[]) {
  const summaries = messages.filter(isSummaryMessage);
  return {
    summaries,
    summary: serializeMessages(summaries),
    turns: messages.flatMap((message) => {
      const text = isSummaryMessage(message) ? "" : serializeMessages([message]);
      return text ? [{ message, text }] : [];
    }),
  };
}

type ClippableMessage = Extract<AgentMessage, { role: "user" | "toolResult" | "assistant" }>;

function isClippable(message: AgentMessage): message is ClippableMessage {
  return message.role === "user" || message.role === "toolResult" || message.role === "assistant";
}

function messageText(message: ClippableMessage) {
  const { content } = message;
  return typeof content === "string"
    ? content
    : content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
}

function clipMessage(message: ClippableMessage, size: number) {
  const text = `${MESSAGE_EXCERPT}\n${truncateUtf8Suffix(messageText(message), size)}`;
  return serializeMessages([
    message.role === "user"
      ? { ...message, content: text }
      : { ...message, content: [{ type: "text", text }] },
  ]);
}

function clipSummary(summary: SummaryMessage, size: number) {
  return serializeMessages([
    { ...summary, summary: `${truncateUtf8Prefix(summary.summary, size)}\n${SUMMARY_EXCERPT}` },
  ]);
}

function estimateTextTokens(text: string) {
  return estimateTokens({ role: "user", content: text, timestamp: 0 });
}

function largestFitting(length: number, fits: (size: number) => boolean) {
  let low = 0;
  let high = length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(middle)) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  return low;
}

const REPLAY_PRIORITY = {
  notice: 0,
  summary: 1,
  excerpt: 2,
  newest: 3,
  newestAndSummary: 4,
} as const;

function boundReplayContext(
  replay: {
    summaries: SummaryMessage[];
    summary: string;
    turns: Array<{ message: AgentMessage; text: string }>;
  },
  maxBytes: number,
  maxTokens: number,
) {
  const join = (...parts: string[]) => parts.filter(Boolean).join(PART_SEPARATOR);
  const fits = (text: string) =>
    Buffer.byteLength(text) <= maxBytes && estimateTextTokens(text) <= maxTokens;
  const full = join(replay.summary, ...replay.turns.map((turn) => turn.text));
  if (!full || fits(full)) {
    return full ? { text: full, priority: REPLAY_PRIORITY.newestAndSummary } : undefined;
  }
  const newest = replay.turns.at(-1);
  const separatorBytes = Buffer.byteLength(PART_SEPARATOR);
  const separatorTokens = estimateTextTokens(PART_SEPARATOR);
  const costs = replay.turns.map((turn) => ({
    bytes: Buffer.byteLength(turn.text),
    tokens: estimateTextTokens(turn.text),
  }));
  const withSuffix = (prefix: string, first: number) =>
    join(prefix, ...replay.turns.slice(first).map((turn) => turn.text));
  const suffixStart = (prefix: string) => {
    const base = newest ? join(prefix, newest.text) : "";
    if (!newest || !fits(base)) {
      return replay.turns.length;
    }
    let bytes = Buffer.byteLength(base);
    let tokens = estimateTextTokens(base);
    let first = replay.turns.length - 1;
    while (first > 0) {
      const cost = costs[first - 1];
      const nextBytes = bytes + separatorBytes + (cost?.bytes ?? 0);
      const nextTokens = tokens + separatorTokens + (cost?.tokens ?? 0);
      if (nextBytes > maxBytes || nextTokens > maxTokens) {
        const exact = withSuffix(prefix, first - 1);
        if (!fits(exact)) {
          break;
        }
        bytes = Buffer.byteLength(exact);
        tokens = estimateTextTokens(exact);
      } else {
        bytes = nextBytes;
        tokens = nextTokens;
      }
      first -= 1;
    }
    return first;
  };
  if (replay.summary && newest && fits(join(replay.summary, newest.text))) {
    const plain = suffixStart(replay.summary);
    if (plain < suffixStart(join(replay.summary, HISTORY_OMITTED))) {
      return {
        text: withSuffix(replay.summary, plain),
        priority: REPLAY_PRIORITY.newestAndSummary,
      };
    }
  }
  if (newest && fits(newest.text) && !fits(join(HISTORY_OMITTED, newest.text))) {
    return {
      text: withSuffix("", suffixStart("")),
      priority: replay.summary ? REPLAY_PRIORITY.newest : REPLAY_PRIORITY.newestAndSummary,
    };
  }
  if (!fits(HISTORY_OMITTED)) {
    return undefined;
  }
  const clipTurn = (
    turn: { message: AgentMessage } | undefined,
    before: string,
    after: string,
    maxSize = Number.POSITIVE_INFINITY,
    within = fits,
  ) => {
    const message = turn?.message;
    if (!message || !isClippable(message)) {
      return "";
    }
    const length = Math.min(Buffer.byteLength(messageText(message)), maxSize);
    const size = largestFitting(length, (n) =>
      within(join(before, clipMessage(message, n), after)),
    );
    return size > 0 && truncateUtf8Suffix(messageText(message), size).trim()
      ? clipMessage(message, size)
      : "";
  };
  const latest = replay.summaries.at(-1);
  const halfFits = (text: string) =>
    Buffer.byteLength(text) <= maxBytes / 2 && estimateTextTokens(text) <= maxTokens / 2;
  const newestWhole = newest !== undefined && fits(join(HISTORY_OMITTED, newest.text));
  const reserved = newestWhole
    ? newest.text
    : clipTurn(newest, HISTORY_OMITTED, "", MIN_EXCERPT_BYTES, halfFits);
  const summaryFits = (size: number) =>
    latest !== undefined && fits(join(clipSummary(latest, size), HISTORY_OMITTED, reserved));
  const summary = fits(join(replay.summary, HISTORY_OMITTED, reserved))
    ? replay.summary
    : latest && summaryFits(0)
      ? clipSummary(latest, largestFitting(Buffer.byteLength(latest.summary), summaryFits))
      : "";
  const head = join(summary, HISTORY_OMITTED);
  if (!newestWhole) {
    const excerpt = clipTurn(newest, head, "");
    const alone = excerpt ? "" : clipTurn(newest, "", "");
    if (alone) {
      return { text: alone, priority: REPLAY_PRIORITY.excerpt };
    }
    return {
      text: join(head, excerpt),
      priority: excerpt
        ? REPLAY_PRIORITY.excerpt
        : summary
          ? REPLAY_PRIORITY.summary
          : REPLAY_PRIORITY.notice,
    };
  }
  const first = suffixStart(head);
  const plain = suffixStart(summary);
  const priority =
    summary === replay.summary ? REPLAY_PRIORITY.newestAndSummary : REPLAY_PRIORITY.newest;
  if (plain < first) {
    return { text: withSuffix(summary, plain), priority };
  }
  const kept = withSuffix("", first);
  return {
    text: join(head, clipTurn(replay.turns[first - 1], head, kept), kept),
    priority,
  };
}

export function buildAcpReplayPrompt(params: {
  previous: readonly AgentMessage[];
  instructions?: string;
  prompt: string;
  windowTokens: number;
  occupiedTokens: number;
  imageCount: number;
  agent: string;
}) {
  const instructions = params.instructions
    ? `Conversation instructions:\n${params.instructions}`
    : "";
  const currentTurn = `Current turn:\n${params.prompt}`;
  const fixed = [instructions, currentTurn].filter(Boolean).join(PART_SEPARATOR);
  const tokens =
    params.windowTokens - params.occupiedTokens - params.imageCount * IMAGE_BLOCK_TOKENS;
  const bytes = Math.min(tokens * 4, params.agent === "antigravity" ? 160 * 1024 : Infinity);
  const reserved = `${CONTEXT_HEADER}${PART_SEPARATOR}${fixed}`;
  const availableBytes = bytes - Buffer.byteLength(reserved);
  const availableTokens = tokens - estimateTextTokens(reserved);
  if (availableBytes <= 0 || availableTokens <= 0 || !params.previous.length) {
    return fixed;
  }
  const replay = boundReplayContext(
    serializeReplay(params.previous),
    availableBytes,
    availableTokens,
  );
  return [instructions, replay ? CONTEXT_HEADER + replay.text : "", currentTurn]
    .filter(Boolean)
    .join(PART_SEPARATOR);
}
