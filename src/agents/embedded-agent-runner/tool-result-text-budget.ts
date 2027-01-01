import {
  estimateStringCharsWithMinimumRawWeight as estimateToolResultTextChars,
  type StringCharBudgetOptions,
} from "@openclaw/normalization-core/cjk-chars";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { AgentMessage } from "../../../packages/agent-core/src/types.js";
import { sha256Base64Url } from "../../infra/crypto-digest.js";
import { memoizeFrozenPlainDataProjection } from "../../shared/immutable-data.js";

export { estimateToolResultTextChars };

const getToolResultContentBudget = memoizeFrozenPlainDataProjection((content: unknown[]) => {
  let chars = 0;
  for (const block of content) {
    if (isToolResultTextBlock(block)) {
      chars += prepareToolResultTextChars(block, block.text, 1);
    }
  }
  return chars;
});

export function getToolResultTextBudget(msg: AgentMessage): number {
  if (!msg || msg.role !== "toolResult") {
    return 0;
  }
  const content = msg.content;
  return Array.isArray(content) ? getToolResultContentBudget(content) : 0;
}

export function getToolResultHistoryTextBudget(messages: AgentMessage[]) {
  let totalChars = 0;
  let largestChars = 0;
  const textLengths = messages.map((message) => {
    const chars = getToolResultTextBudget(message);
    totalChars += chars;
    largestChars = Math.max(largestChars, chars);
    return chars;
  });
  return { textLengths, totalChars, largestChars };
}

type ToolResultTextEstimate = { text: string; minimumRawWeight: number; chars: number };
const defaultTextEstimates = new WeakMap<object, ToolResultTextEstimate>();
const weightedTextEstimates = new WeakMap<object, ToolResultTextEstimate>();

export function prepareToolResultTextChars(
  block: object,
  text: string,
  minimumRawWeight: number,
): number {
  const estimates = minimumRawWeight === 1 ? defaultTextEstimates : weightedTextEstimates;
  const cached = estimates.get(block);
  if (cached?.text === text && cached.minimumRawWeight === minimumRawWeight) {
    return cached.chars;
  }
  const chars = estimateToolResultTextChars(text, { minimumRawWeight });
  estimates.set(block, { text, minimumRawWeight, chars });
  return chars;
}

export function isToolResultTextBlock(
  block: unknown,
): block is { type: "text" | "toolResult"; text: string; content?: unknown } {
  if (!block || typeof block !== "object") {
    return false;
  }
  const type: unknown = Reflect.get(block, "type");
  return (
    (type === "text" || type === "toolResult") && typeof Reflect.get(block, "text") === "string"
  );
}

export const MIN_KEEP_CHARS = 2_000;

export function resolveEffectiveMinKeepChars(
  maxChars: number,
  options: StringCharBudgetOptions & { minKeepChars?: number },
  suffixFactory: (truncatedChars: number) => string,
): number {
  const minKeepChars = options.minKeepChars ?? MIN_KEEP_CHARS;
  const budgetOptions = { minimumRawWeight: options.minimumRawWeight };
  const suffixFloor = estimateToolResultTextChars(suffixFactory(1), budgetOptions);
  return Math.max(0, Math.min(minKeepChars, maxChars - suffixFloor));
}

export function keepToolResultTextPrefix(
  blocks: { block: unknown; textChars: number }[],
  maxChars: number,
  suffix: (omittedChars: number) => string,
  options: StringCharBudgetOptions,
): unknown[] {
  const rawChars = blocks.reduce(
    (sum, { block }) => sum + (isToolResultTextBlock(block) ? block.text.length : 0),
    0,
  );
  const noticeBudget = estimateToolResultTextChars(suffix(rawChars), options);
  let remaining = Math.max(0, maxChars - noticeBudget);
  let omittedChars = 0;
  let noticeIndex = -1;
  const retained = blocks.flatMap(({ block, textChars }, index) => {
    if (!isToolResultTextBlock(block)) {
      return [block];
    }
    if (omittedChars === 0 && textChars <= remaining) {
      remaining -= textChars;
      return [block];
    }
    omittedChars += block.text.length;
    if (noticeIndex === -1) {
      noticeIndex = index;
      return [block];
    }
    return [];
  });
  const notice = sliceToolResultTextToBudget(
    suffix(omittedChars),
    Math.min(maxChars, noticeBudget + remaining),
    options,
  );
  const firstOmitted = retained[noticeIndex];
  if (isToolResultTextBlock(firstOmitted)) {
    retained[noticeIndex] = {
      ...firstOmitted,
      text: notice,
      ...(typeof firstOmitted.content === "string" ? { content: notice } : {}),
    };
  }
  return retained;
}

function sliceToolResultTextBudget(
  text: string,
  maxChars: number,
  options: StringCharBudgetOptions,
  fromEnd: boolean,
): string {
  const budget = Math.max(0, Math.floor(maxChars));
  if (text.length <= budget && estimateToolResultTextChars(text, options) <= budget) {
    return text;
  }
  let best = "";
  let low = 0;
  let high = Math.min(text.length, budget);
  const additive = [1, 2].includes(Math.max(1, options.minimumRawWeight ?? 1));
  let measuredLength = 0;
  let measuredChars = 0;
  while (low <= high) {
    const midpoint = Math.floor((low + high) / 2);
    const candidate = fromEnd
      ? sliceUtf16Safe(text, text.length - midpoint)
      : sliceUtf16Safe(text, 0, midpoint);
    if (additive) {
      const start = Math.min(measuredLength, candidate.length);
      const end = Math.max(measuredLength, candidate.length);
      const delta = fromEnd
        ? text.slice(text.length - end, text.length - start)
        : text.slice(start, end);
      const deltaChars = estimateToolResultTextChars(delta, options);
      measuredChars += candidate.length >= measuredLength ? deltaChars : -deltaChars;
      measuredLength = candidate.length;
    } else {
      measuredChars = estimateToolResultTextChars(candidate, options);
    }
    if (measuredChars <= budget) {
      best = candidate;
      low = midpoint + 1;
    } else {
      high = midpoint - 1;
    }
  }
  return best;
}

export function sliceToolResultTextToBudget(
  text: string,
  maxChars: number,
  options: StringCharBudgetOptions = {},
): string {
  return sliceToolResultTextBudget(text, maxChars, options, false);
}

export function sliceToolResultTextTailToBudget(
  text: string,
  maxChars: number,
  options: StringCharBudgetOptions = {},
): string {
  return sliceToolResultTextBudget(text, maxChars, options, true);
}

export function getToolResultTextBlocks(message: AgentMessage): string[] {
  if (message.role !== "toolResult") {
    return [];
  }
  const content = message.content;
  return Array.isArray(content)
    ? content.flatMap((block) =>
        isRecord(block) && block.type === "text"
          ? [typeof block.text === "string" ? block.text : ""]
          : [],
      )
    : [];
}

export const TOOL_RESULT_SOURCE_HASH = Symbol("toolResultSourceHash");

export const hashToolResultText = memoizeFrozenPlainDataProjection(
  (message: AgentMessage): string => {
    const hash = sha256Base64Url(JSON.stringify(getToolResultTextBlocks(message)));
    const source =
      TOOL_RESULT_SOURCE_HASH in message ? message[TOOL_RESULT_SOURCE_HASH] : undefined;
    return isRecord(source) && source.projected === hash && typeof source.original === "string"
      ? source.original
      : hash;
  },
);
