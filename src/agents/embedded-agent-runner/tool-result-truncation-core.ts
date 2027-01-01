import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { hasUnsettledToolStatus } from "../../../packages/agent-core/src/harness/session/tool-result-pairing.js";
import type { AgentMessage } from "../../../packages/agent-core/src/types.js";
import { formatFullOutputFooter } from "../sessions/tools/tool-contracts.js";
import { resolveLiveToolResultMaxChars } from "../tool-result-limits.js";
import {
  estimateToolResultTextChars,
  getToolResultHistoryTextBudget,
  MIN_KEEP_CHARS,
  resolveEffectiveMinKeepChars,
  getToolResultTextBudget,
  isToolResultTextBlock,
  keepToolResultTextPrefix,
  prepareToolResultTextChars,
  sliceToolResultTextTailToBudget,
  sliceToolResultTextToBudget,
} from "./tool-result-text-budget.js";

const PROMPT_TOOL_RESULT_AGGREGATE_CAP_MULTIPLIER = 4;
const AGGREGATE_TOOL_RESULT_CONTEXT_SHARE = 0.5;
const RECOVERY_MIN_KEEP_CHARS = 0;
export type ToolResultTruncationOptions = {
  suffix?: (truncatedChars: number) => string;
  minKeepChars?: number;
  minimumRawWeight?: number;
};

export function formatOmittedCharsNotice(omittedChars: number): string {
  return `[... ${Math.max(1, Math.floor(omittedChars))} chars omitted]`;
}

const DEFAULT_SUFFIX = formatOmittedCharsNotice;
const COMPACT_RECOVERY_SUFFIX = (truncatedChars: number) =>
  `[... ${Math.max(1, Math.floor(truncatedChars))} chars truncated; narrow args]`;
const AGGREGATE_ELISION_MARKER =
  "[tool result elided: aggregate tool-result budget exceeded; rerun the command if the output is needed]";

function appendBoundedTruncationSuffix(params: {
  keptText: string;
  originalTextLength: number;
  maxChars: number;
  suffixFactory: (truncatedChars: number) => string;
  minimumRawWeight?: number;
}): string {
  let keptText = params.keptText;
  const budgetOptions = { minimumRawWeight: params.minimumRawWeight };
  while (true) {
    const suffix = params.suffixFactory(Math.max(1, params.originalTextLength - keptText.length));
    const suffixChars = estimateToolResultTextChars(suffix, budgetOptions);
    if (suffixChars >= params.maxChars) {
      const fullOmissionSuffix = params.suffixFactory(Math.max(1, params.originalTextLength));
      return sliceToolResultTextToBudget(fullOmissionSuffix, params.maxChars, budgetOptions);
    }
    const nextKeptText = sliceToolResultTextToBudget(
      keptText,
      params.maxChars - suffixChars,
      budgetOptions,
    );
    const finalText = nextKeptText + suffix;
    if (
      nextKeptText.length === keptText.length &&
      estimateToolResultTextChars(finalText, budgetOptions) <= params.maxChars
    ) {
      return finalText;
    }
    if (nextKeptText.length === 0 && keptText.length === 0) {
      return sliceToolResultTextToBudget(finalText, params.maxChars, budgetOptions);
    }
    keptText = nextKeptText;
  }
}

export function truncateToolResultText(
  text: string,
  maxChars: number,
  options: ToolResultTruncationOptions = {},
): string {
  const suffixFactory = options.suffix ?? DEFAULT_SUFFIX;
  const budgetOptions = { minimumRawWeight: options.minimumRawWeight };
  const minKeepChars = resolveEffectiveMinKeepChars(maxChars, options, suffixFactory);
  if (text.length <= maxChars && estimateToolResultTextChars(text, budgetOptions) <= maxChars) {
    return text;
  }
  const defaultSuffix = suffixFactory(text.length);
  const budget = Math.max(
    minKeepChars,
    maxChars - estimateToolResultTextChars(defaultSuffix, budgetOptions),
  );

  if (budget > minKeepChars * 2) {
    const tailBudget = Math.floor(budget * 0.3);
    const headBudget = budget - tailBudget - estimateToolResultTextChars("\n\n\n\n", budgetOptions);

    if (headBudget > minKeepChars) {
      let headText = sliceToolResultTextToBudget(text, headBudget, budgetOptions);
      const headNewline = headText.lastIndexOf("\n");
      if (headNewline > headText.length * 0.8) {
        headText = sliceUtf16Safe(headText, 0, headNewline);
      }

      let tailText = sliceToolResultTextTailToBudget(text, tailBudget, budgetOptions);
      const tailNewline = tailText.indexOf("\n");
      if (tailNewline !== -1 && tailNewline < tailText.length * 0.2) {
        tailText = sliceUtf16Safe(tailText, tailNewline + 1);
      }

      if (headText.length + tailText.length < text.length) {
        const notice = suffixFactory(text.length - headText.length - tailText.length);
        const bounded = `${headText}\n\n${notice}\n\n${tailText}`;
        if (estimateToolResultTextChars(bounded, budgetOptions) <= maxChars) {
          return bounded;
        }
      }
    }
  }

  let keptText = sliceToolResultTextToBudget(text, budget, budgetOptions);
  const lastNewline = keptText.lastIndexOf("\n");
  if (lastNewline > keptText.length * 0.8) {
    keptText = sliceUtf16Safe(keptText, 0, lastNewline);
  }
  return appendBoundedTruncationSuffix({
    keptText,
    originalTextLength: text.length,
    maxChars,
    suffixFactory,
    minimumRawWeight: options.minimumRawWeight,
  });
}

export function resolveLiveToolResultAggregateMaxChars(params: {
  contextWindowTokens: number;
  perResultMaxChars?: number;
}): number {
  const perResultMaxChars = Math.max(
    1,
    Math.floor(
      params.perResultMaxChars ??
        resolveLiveToolResultMaxChars({
          contextWindowTokens: params.contextWindowTokens,
        }),
    ),
  );
  const contextWindowTokens = Number.isFinite(params.contextWindowTokens)
    ? Math.max(1, Math.floor(params.contextWindowTokens))
    : 1;
  const contextShareChars = Math.floor(
    contextWindowTokens * 4 * AGGREGATE_TOOL_RESULT_CONTEXT_SHARE,
  );
  return Math.max(
    perResultMaxChars * PROMPT_TOOL_RESULT_AGGREGATE_CAP_MULTIPLIER,
    contextShareChars,
  );
}

export function truncateToolResultMessage<T extends object>(
  msg: T,
  maxChars: number,
  options: ToolResultTruncationOptions = {},
): T {
  const budgetOptions = { minimumRawWeight: options.minimumRawWeight };
  const content = "content" in msg ? msg.content : undefined;
  if (!Array.isArray(content)) {
    return msg;
  }

  const blockTextChars = content.map((block) =>
    isToolResultTextBlock(block)
      ? prepareToolResultTextChars(block, block.text, budgetOptions.minimumRawWeight ?? 1)
      : 0,
  );
  const totalTextChars = blockTextChars.reduce((sum, chars) => sum + chars, 0);
  if (totalTextChars <= maxChars) {
    return msg;
  }
  const suffixFactory = options.suffix ?? DEFAULT_SUFFIX;
  const minKeepChars = resolveEffectiveMinKeepChars(maxChars, options, suffixFactory);

  let smallBlockChars = 0;
  let largeBlockNoticeChars = 0;
  let totalNoticeChars = 0;
  const blocks = content.map((block, index) => {
    const textChars = blockTextChars[index] ?? 0;
    const text = textChars > 0 && isToolResultTextBlock(block) ? block.text : undefined;
    const small =
      text !== undefined &&
      text.length <= minKeepChars &&
      estimateToolResultTextChars(text) <= minKeepChars;
    const noticeChars =
      text === undefined
        ? 0
        : estimateToolResultTextChars(suffixFactory(Math.max(1, text.length)), budgetOptions);
    smallBlockChars += small ? textChars : 0;
    largeBlockNoticeChars += small ? 0 : noticeChars;
    totalNoticeChars += noticeChars;
    return { block, textChars, small, noticeChars };
  });
  const preserveSmallBlocks = smallBlockChars + largeBlockNoticeChars <= maxChars;
  const preservedChars = preserveSmallBlocks ? smallBlockChars : 0;
  const remainingBudget = Math.max(0, maxChars - preservedChars);
  const reducibleChars = totalTextChars - preservedChars;
  const reducibleNoticeChars = preserveSmallBlocks ? largeBlockNoticeChars : totalNoticeChars;
  if (reducibleNoticeChars > remainingBudget || largeBlockNoticeChars === 0) {
    return {
      ...msg,
      content: keepToolResultTextPrefix(blocks, maxChars, suffixFactory, budgetOptions),
    };
  }
  const distributableBudget = remainingBudget - reducibleNoticeChars;
  const newContent = blocks.map(({ block, textChars, small, noticeChars }) => {
    if (!isToolResultTextBlock(block)) {
      return block;
    }
    const preserveBlock = preserveSmallBlocks && small;
    const blockShare = reducibleChars > 0 ? textChars / reducibleChars : 0;
    const blockBudget = preserveBlock
      ? textChars
      : Math.floor(noticeChars + distributableBudget * blockShare);
    const blockMinKeepChars = preserveBlock ? textChars : Math.floor(minKeepChars * blockShare);
    const truncatedText = truncateToolResultText(block.text, blockBudget, {
      suffix: suffixFactory,
      minKeepChars: blockMinKeepChars,
      minimumRawWeight: options.minimumRawWeight,
    });
    if (truncatedText === block.text && typeof block.content !== "string") {
      return block;
    }
    const nextBlock = Object.assign({}, block, { text: truncatedText });
    if (typeof block.content === "string") {
      nextBlock.content = truncatedText;
    }
    return nextBlock;
  });

  return { ...msg, content: newContent };
}

export function getToolResultSpillDetails(message: object) {
  const details = "details" in message ? message.details : undefined;
  if (!isRecord(details)) {
    return undefined;
  }
  const spill = isRecord(details.spill) ? details.spill : undefined;
  if (typeof spill?.path !== "string" || spill.path.length === 0) {
    return undefined;
  }
  return {
    path: spill.path,
    truncated: spill.truncated === true,
    ...(typeof spill.chars === "number" && Number.isFinite(spill.chars)
      ? { chars: Math.max(0, Math.floor(spill.chars)) }
      : {}),
  };
}

type AggregateElisionMarkers = {
  full: string;
  compact: string;
  truncationSuffix: (truncatedChars: number) => string;
};

export function resolveVisibleToolResultSpill(message: AgentMessage) {
  const spill = getToolResultSpillDetails(message);
  if (!spill) {
    return undefined;
  }
  const content = "content" in message ? message.content : undefined;
  const footer = formatFullOutputFooter(spill.path);
  const escapedFooter = JSON.stringify(footer).slice(1, -1);
  if (
    !Array.isArray(content) ||
    !content.some(
      (block) =>
        isToolResultTextBlock(block) &&
        (block.text.includes(footer) || block.text.includes(escapedFooter)),
    )
  ) {
    return undefined;
  }
  return spill;
}

function resolveAggregateElisionMarkers(
  message: AgentMessage,
): AggregateElisionMarkers | undefined {
  const spill = resolveVisibleToolResultSpill(message);
  if (!spill) {
    return undefined;
  }
  const kind = spill.truncated ? "partial" : "full";
  const count = spill.truncated
    ? ` (${spill.chars === undefined ? "capped content" : `first ${spill.chars} chars`})`
    : "";
  const output = `${kind} output`;
  return {
    full: `[tool result elided: ${output} preserved at ${spill.path}${count}; read it if the output is needed]`,
    compact: spill.truncated ? `[partial: ${spill.path}]` : `[read ${spill.path}]`,
    truncationSuffix: (truncatedChars) =>
      `[... ${Math.max(1, Math.floor(truncatedChars))} chars truncated; ${output} at ${spill.path}]`,
  };
}

function clearToolResultText(
  message: AgentMessage,
  maxTextChars: number,
  resolvedSpillMarkers?: AggregateElisionMarkers,
): AgentMessage {
  if (message.role !== "toolResult" || !Array.isArray(message.content)) {
    return message;
  }
  const content = message.content;
  let remainingTextBudget = Math.max(0, Math.floor(maxTextChars));
  const spillMarkers = resolvedSpillMarkers ?? resolveAggregateElisionMarkers(message);
  if (spillMarkers) {
    remainingTextBudget = Math.max(
      remainingTextBudget,
      estimateToolResultTextChars(spillMarkers.compact),
    );
  }
  return {
    ...message,
    content: content.map((block) => {
      if (!isToolResultTextBlock(block)) {
        return block;
      }
      const replacementText =
        [spillMarkers?.full, spillMarkers?.compact].find(
          (marker): marker is string =>
            typeof marker === "string" &&
            estimateToolResultTextChars(marker) <= remainingTextBudget,
        ) ?? sliceToolResultTextToBudget(AGGREGATE_ELISION_MARKER, remainingTextBudget);
      remainingTextBudget = Math.max(
        0,
        remainingTextBudget - estimateToolResultTextChars(replacementText),
      );
      return Object.assign({}, block, {
        text: replacementText,
        ...(typeof block.content === "string" ? { content: replacementText } : {}),
      });
    }),
  };
}

export function buildToolResultReplacementPlan(params: {
  messages: AgentMessage[];
  aggregateEligible?: boolean[];
  maxChars: number;
  aggregateBudgetChars: number;
  protectTrailingToolResults?: boolean;
  preserveSentToolResults?: boolean;
}) {
  const { textLengths, totalChars, largestChars } = getToolResultHistoryTextBudget(params.messages);
  if (largestChars <= params.maxChars && totalChars <= params.aggregateBudgetChars) {
    return {
      messages: params.messages,
      changedIndices: new Set<number>(),
      oversizedReplacementCount: 0,
      aggregateReplacementCount: 0,
      aggregatePressureExceeded: false,
      oversizedReducibleChars: 0,
      aggregateReducibleChars: 0,
    };
  }
  const lastAssistant =
    params.protectTrailingToolResults || params.preserveSentToolResults
      ? params.messages.findLastIndex((message) => message.role === "assistant")
      : -1;
  const trailingStart = params.protectTrailingToolResults
    ? lastAssistant + 1
    : params.messages.length;
  const eligibleStart = params.preserveSentToolResults
    ? lastAssistant < 0
      ? params.messages.length
      : lastAssistant + 1
    : 0;
  const candidates = params.messages.flatMap((message, index) => {
    const textLength = textLengths[index]!;
    return index >= eligibleStart && message.role === "toolResult" && textLength > 0
      ? [{ index, source: message, message, textLength, aggregateTextLength: textLength }]
      : [];
  });
  const changedIndices = new Set<number>();
  let messages = params.messages;
  const replace = (
    candidate: (typeof candidates)[number],
    message: AgentMessage,
    textLength: number,
  ) => {
    const reduction = Math.max(0, candidate.textLength - textLength);
    if (messages === params.messages) {
      messages = messages.slice();
    }
    messages[candidate.index] = message;
    changedIndices.add(candidate.index);
    candidate.textLength = textLength;
    return reduction;
  };
  let oversizedReplacementCount = 0;
  let oversizedReducibleChars = 0;
  for (const candidate of candidates) {
    if (candidate.textLength <= params.maxChars) {
      continue;
    }
    const suffix = resolveAggregateElisionMarkers(candidate.source)?.truncationSuffix;
    candidate.message = truncateToolResultMessage(
      candidate.message,
      Math.max(
        params.maxChars,
        suffix ? estimateToolResultTextChars(suffix(candidate.textLength)) : 0,
      ),
      {
        minKeepChars: candidate.index >= trailingStart ? MIN_KEEP_CHARS : RECOVERY_MIN_KEEP_CHARS,
        ...(suffix ? { suffix } : {}),
      },
    );
    oversizedReducibleChars += replace(
      candidate,
      candidate.message,
      candidate.message === candidate.source
        ? candidate.textLength
        : getToolResultTextBudget(candidate.message),
    );
    candidate.aggregateTextLength = candidate.textLength;
    oversizedReplacementCount++;
  }
  const aggregateCandidates = candidates.filter((candidate) => candidate.textLength > 0);
  const remainingChars = aggregateCandidates.reduce((sum, item) => sum + item.textLength, 0);
  const aggregatePressureExceeded =
    aggregateCandidates.length >= 2 && remainingChars > params.aggregateBudgetChars;
  const suffixFactory =
    params.aggregateBudgetChars <
    aggregateCandidates.length * estimateToolResultTextChars(DEFAULT_SUFFIX(1))
      ? COMPACT_RECOVERY_SUFFIX
      : DEFAULT_SUFFIX;
  if (aggregatePressureExceeded) {
    aggregateCandidates.sort(
      (a, b) =>
        Number(hasUnsettledToolStatus(a.source.details)) -
        Number(hasUnsettledToolStatus(b.source.details)),
    );
  }
  const aggregateIndices = new Set<number>();
  let remainingReduction = aggregatePressureExceeded
    ? remainingChars - params.aggregateBudgetChars
    : 0;
  for (const clear of [false, true]) {
    for (const candidate of aggregateCandidates) {
      if (remainingReduction <= 0) {
        break;
      }
      if (
        params.aggregateEligible?.[candidate.index] === false ||
        candidate.index >= trailingStart
      ) {
        continue;
      }
      const spillMarkers = resolveAggregateElisionMarkers(candidate.source);
      const suffix = spillMarkers?.truncationSuffix ?? suffixFactory;
      const suffixChars = estimateToolResultTextChars(suffix(candidate.textLength));
      if (!clear && candidate.textLength <= suffixChars) {
        continue;
      }
      const message = clear
        ? clearToolResultText(
            candidate.message,
            Math.max(
              params.protectTrailingToolResults
                ? estimateToolResultTextChars(spillMarkers?.compact ?? AGGREGATE_ELISION_MARKER)
                : 0,
              candidate.textLength - remainingReduction,
            ),
            spillMarkers,
          )
        : truncateToolResultMessage(
            candidate.message,
            Math.max(suffixChars, candidate.textLength - remainingReduction),
            { minKeepChars: RECOVERY_MIN_KEEP_CHARS, suffix },
          );
      const textLength =
        message === candidate.message
          ? candidate.aggregateTextLength
          : getToolResultTextBudget(message);
      const reduction = Math.max(0, candidate.textLength - textLength);
      if (reduction <= 0 && (!clear || !spillMarkers)) {
        continue;
      }
      remainingReduction -= replace(candidate, message, textLength);
      aggregateIndices.add(candidate.index);
    }
  }
  const aggregateReducibleChars = candidates.reduce((sum, candidate) => {
    return aggregateIndices.has(candidate.index)
      ? sum + Math.max(0, candidate.aggregateTextLength - candidate.textLength)
      : sum;
  }, 0);
  return {
    messages,
    changedIndices,
    oversizedReplacementCount,
    aggregateReplacementCount: aggregateIndices.size,
    aggregatePressureExceeded,
    oversizedReducibleChars,
    aggregateReducibleChars,
  };
}
