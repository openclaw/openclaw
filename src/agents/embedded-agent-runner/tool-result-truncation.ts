import { estimateStringChars } from "@openclaw/normalization-core/cjk-chars";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { parseDurationMs } from "../../cli/parse-duration.js";
import type { AgentContextPruningConfig } from "../../config/types.agent-defaults.js";
import { freezeTrustedJsonSnapshot } from "../../shared/immutable-data.js";
import { compileGlobPatterns, matchesAnyGlobPattern } from "../glob-pattern.js";
import type { AgentMessage } from "../runtime/index.js";
import { formatFullOutputFooter } from "../sessions/tools/tool-contracts.js";
import { resolveLiveToolResultMaxChars } from "../tool-result-limits.js";
import { readCacheTtlCheckpoint } from "./cache-ttl-checkpoint.js";
import {
  recordToolResultPromptProjection,
  type ToolResultPromptProjectionState,
} from "./session-prompt-state.js";
import { dropThinkingBlocks } from "./thinking.js";
import {
  getToolResultProjectionBaseKey,
  getToolResultProjectionKeys,
  hashToolResultText,
  TOOL_RESULT_PROJECTION_KEY,
} from "./tool-result-projection-key.js";
import { projectToolResultMessage } from "./tool-result-projection-message.js";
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

export {
  DEFAULT_MAX_LIVE_TOOL_RESULT_CHARS,
  resolveLiveToolResultMaxChars,
} from "../tool-result-limits.js";
const PROMPT_TOOL_RESULT_AGGREGATE_CAP_MULTIPLIER = 4;
const AGGREGATE_TOOL_RESULT_CONTEXT_SHARE = 0.5;
const CACHE_TTL_IMAGE_CHARS = 8_000;
const CACHE_TTL_IMAGE_MARKER = "[image removed during context pruning]";
const CACHE_TTL_DEFAULT_PLACEHOLDER = "[Old tool result content cleared]";
const WARM_EVICTION_KEEP_RECENT_TOOL_RESULTS = 3;
const WARM_EVICTION_MIN_CANDIDATE_CHARS = 2_000;
const WARM_EVICTION_MIN_DEAD_CHARS_FLOOR = 32_000;
const WARM_EVICTION_DEAD_CHARS_PER_RATIO = 4_800;
const WARM_EVICTION_MIN_DS_RATIO_FLOOR = 0.5;
const WARM_EVICTION_DS_RATIO_DIVISOR = 12.5;

export function resolveCacheWriteToReadRatio(params: {
  cost?: { input?: number; cacheRead?: number; cacheWrite?: number };
  retention?: "none" | "short" | "long";
  isAnthropicFamily?: boolean;
}): number | undefined {
  if (params.retention === "none") {
    return undefined;
  }
  const input = params.cost?.input ?? 0;
  const read = params.cost?.cacheRead ?? 0;
  if (!(input > 0 && read > 0)) {
    return undefined;
  }
  const write =
    params.isAnthropicFamily && params.retention === "long"
      ? 2 * input
      : Math.max(params.cost?.cacheWrite ?? 0, input);
  const ratio = write / read;
  return Number.isFinite(ratio) && ratio > 1 ? ratio : undefined;
}

type CacheTtlPruningSettings = {
  ttlMs: number;
  hardClear: boolean;
  placeholder: string;
  isToolPrunable: (toolName: string) => boolean;
};
type CacheTtlToolResultMessage = Extract<AgentMessage, { role: "toolResult" }>;

export function resolveCacheTtlPruningSettings(
  config: AgentContextPruningConfig | undefined,
): CacheTtlPruningSettings | undefined {
  if (config?.mode !== "cache-ttl") {
    return undefined;
  }
  let ttlMs = 5 * 60_000;
  try {
    ttlMs = config.ttl ? parseDurationMs(config.ttl, { defaultUnit: "m" }) : ttlMs;
  } catch {}
  const normalize = normalizeLowercaseStringOrEmpty;
  const deny = compileGlobPatterns({ raw: config.tools?.deny, normalize });
  const allow = compileGlobPatterns({ raw: config.tools?.allow, normalize });
  return {
    ttlMs,
    hardClear: config.hardClear?.enabled ?? true,
    placeholder: config.hardClear?.placeholder?.trim() || CACHE_TTL_DEFAULT_PLACEHOLDER,
    isToolPrunable: (toolName) => {
      const normalized = normalize(toolName);
      return (
        !matchesAnyGlobPattern(normalized, deny) &&
        (allow.length === 0 || matchesAnyGlobPattern(normalized, allow))
      );
    },
  };
}

function cacheTtlText(block: unknown, serializeMalformed = true): string | undefined {
  if (!isRecord(block) || block.type !== "text") {
    return undefined;
  }
  if (typeof block.text === "string") {
    return block.text;
  }
  if (!serializeMalformed) {
    return undefined;
  }
  try {
    return JSON.stringify(block) ?? "[malformed text block]";
  } catch {
    return "[malformed text block]";
  }
}

function cacheTtlMessageChars(message: AgentMessage): number {
  if (message.role === "user" && typeof message.content === "string") {
    return estimateStringChars(message.content);
  }
  if (message.role !== "user" && message.role !== "assistant" && message.role !== "toolResult") {
    return 256;
  }
  const content: unknown[] = Array.isArray(message.content) ? message.content : [];
  return content.reduce<number>((chars, block) => {
    if (!isRecord(block)) {
      return chars;
    }
    const text = cacheTtlText(block, message.role !== "assistant");
    if (text !== undefined) {
      return chars + estimateStringChars(text);
    }
    if (block.type === "image") {
      return chars + CACHE_TTL_IMAGE_CHARS;
    }
    if (message.role !== "assistant") {
      return chars;
    }
    if (block.type === "thinking" || block.type === "redacted_thinking") {
      const values = [
        block.thinking,
        block.thinkingSignature,
        ...(block.type === "redacted_thinking" ? [block.data] : []),
      ];
      return values.reduce<number>(
        (sum, value) => sum + (typeof value === "string" ? estimateStringChars(value) : 0),
        chars,
      );
    }
    if (block.type !== "toolCall") {
      return chars;
    }
    try {
      return chars + JSON.stringify(block.arguments ?? {}).length;
    } catch {
      return chars + 128;
    }
  }, 0);
}

function softPruneCacheTtlToolResult(
  message: CacheTtlToolResultMessage,
): CacheTtlToolResultMessage {
  const content = Array.isArray(message.content) ? message.content : [];
  const hasImage = content.some((block) => isRecord(block) && block.type === "image");
  const text = content
    .flatMap(
      (block) =>
        cacheTtlText(block) ??
        (isRecord(block) && block.type === "image" ? CACHE_TTL_IMAGE_MARKER : []),
    )
    .join("\n");
  if (!hasImage && text.length <= 4_000) {
    return message;
  }
  const headAndTail =
    text.length <= 4_000
      ? text
      : `${sliceUtf16Safe(text, 0, 1_500)}\n...\n${sliceUtf16Safe(text, -1_500)}`;
  const spill = text.length > 4_000 ? resolveVisibleToolResultSpill(message) : undefined;
  const spillFooter = spill ? formatFullOutputFooter(spill.path) : undefined;
  const spillNote = spillFooter && !headAndTail.includes(spillFooter) ? ` ${spillFooter}.` : "";
  const projected =
    text.length <= 4_000
      ? text
      : `${headAndTail}\n\n` +
        `[Tool result trimmed: kept first 1500 chars and last 1500 chars of ${text.length} chars.${spillNote}]`;
  return { ...message, content: freezeTrustedJsonSnapshot([{ type: "text", text: projected }]) };
}

function formatHardClearCacheTtlText(
  placeholder: string,
  source: AgentMessage | undefined,
): string {
  if (source?.role !== "toolResult") {
    return placeholder;
  }
  const spill = resolveVisibleToolResultSpill(source);
  if (!spill) {
    return placeholder;
  }
  const kind = spill.truncated ? "partial" : "full";
  const count = spill.truncated
    ? ` (${spill.chars === undefined ? "capped content" : `first ${spill.chars} chars`})`
    : "";
  return `${placeholder}\n[${kind} output preserved — ${formatFullOutputFooter(spill.path)}${count}; read it if the output is needed]`;
}

function selectWarmCacheBustCandidates(params: {
  messages: AgentMessage[];
  rawMessages: AgentMessage[];
  messageChars: number[];
  settings: CacheTtlPruningSettings;
  projectionState: ToolResultPromptProjectionState;
  projectionKeys: Array<string | undefined>;
  cacheWriteToReadRatio: number;
}): number[] | undefined {
  const { messages, rawMessages, messageChars, settings, projectionState, projectionKeys } = params;
  const firstUserIndex = messages.findIndex((message) => message.role === "user");
  const lastAssistantIndex = messages.findLastIndex((message) => message.role === "assistant");
  if (firstUserIndex < 0 || lastAssistantIndex <= firstUserIndex) {
    return undefined;
  }
  const allToolResultIndices: number[] = [];
  for (let index = firstUserIndex; index < messages.length; index++) {
    if (messages[index]?.role === "toolResult") {
      allToolResultIndices.push(index);
    }
  }
  if (allToolResultIndices.length <= WARM_EVICTION_KEEP_RECENT_TOOL_RESULTS) {
    return undefined;
  }
  const protectedTail = new Set(
    allToolResultIndices.slice(-WARM_EVICTION_KEEP_RECENT_TOOL_RESULTS),
  );
  const candidates: Array<{ index: number; deadChars: number; stubChars: number }> = [];
  for (const index of allToolResultIndices) {
    if (index >= lastAssistantIndex || protectedTail.has(index)) {
      continue;
    }
    const message = messages[index];
    if (
      message?.role !== "toolResult" ||
      !settings.isToolPrunable(typeof message.toolName === "string" ? message.toolName : "")
    ) {
      continue;
    }
    const key = projectionKeys[index];
    if (key && projectionState.replacements.get(key)?.cacheTtl === "hard") {
      continue;
    }
    const chars = messageChars[index] ?? 0;
    if (chars <= WARM_EVICTION_MIN_CANDIDATE_CHARS) {
      continue;
    }
    const stubChars = estimateStringChars(
      formatHardClearCacheTtlText(settings.placeholder, rawMessages[index]),
    );
    const deadChars = chars - stubChars;
    if (deadChars > 0) {
      candidates.push({ index, deadChars, stubChars });
    }
  }
  if (candidates.length === 0) {
    return undefined;
  }

  const ratio = params.cacheWriteToReadRatio;
  const minDeadChars = Math.max(
    WARM_EVICTION_MIN_DEAD_CHARS_FLOOR,
    Math.round(WARM_EVICTION_DEAD_CHARS_PER_RATIO * ratio),
  );
  const minDsRatio = Math.max(
    WARM_EVICTION_MIN_DS_RATIO_FLOOR,
    ratio / WARM_EVICTION_DS_RATIO_DIVISOR,
  );

  // Prefix sum over [0 .. lastAssistantIndex] so each candidate suffix evaluates in O(1).
  const prefixChars = new Array<number>(lastAssistantIndex + 2).fill(0);
  for (let index = 0; index <= lastAssistantIndex; index++) {
    prefixChars[index + 1] = prefixChars[index]! + (messageChars[index] ?? 0);
  }
  const cachedTotalChars = prefixChars[lastAssistantIndex + 1]!;

  let suffixDeadChars = 0;
  let bestStart = -1;
  let bestDs = -1;
  let bestDead = -1;
  for (let c = candidates.length - 1; c >= 0; c--) {
    const candidate = candidates[c]!;
    suffixDeadChars += candidate.deadChars;
    if (suffixDeadChars < minDeadChars) {
      continue;
    }
    const earliest = candidate.index;
    const rawCachedSuffix = cachedTotalChars - prefixChars[earliest]!;
    const survivingCachedSuffix = Math.max(1, rawCachedSuffix - suffixDeadChars);
    const ds = suffixDeadChars / survivingCachedSuffix;
    if (ds < minDsRatio) {
      continue;
    }
    if (ds > bestDs || (ds === bestDs && suffixDeadChars > bestDead)) {
      bestDs = ds;
      bestDead = suffixDeadChars;
      bestStart = c;
    }
  }
  if (bestStart < 0) {
    return undefined;
  }
  return candidates.slice(bestStart).map((candidate) => candidate.index);
}

export function pruneExpiredCacheTtlToolResults(params: {
  messages: AgentMessage[];
  settings: CacheTtlPruningSettings;
  contextWindowTokens: number;
  lastCacheTouchAt: number | null;
  dropThinkingBlocksForEstimate: boolean;
  now: number;
  projectionState: ToolResultPromptProjectionState;
  pruneNewRounds: boolean;
  cacheWriteToReadRatio?: number;
  onPruned?: () => void;
}): AgentMessage[] {
  const { settings, projectionState } = params;
  const projection = projectToolResultMessages({
    messages: params.messages,
    projectionState,
  });
  const messages = projection.messages;
  const unchanged = messages.some((message, index) => message !== params.messages[index])
    ? messages
    : params.messages;
  let next: AgentMessage[] | undefined;
  const recordProjection = (
    index: number,
    message: CacheTtlToolResultMessage,
    mode: "soft" | "hard",
  ) => {
    const key = projection.keys[index];
    const replacement = key
      ? Object.assign({}, message, { [TOOL_RESULT_PROJECTION_KEY]: key })
      : message;
    if (key) {
      recordToolResultPromptProjection(projectionState, key, replacement, mode);
      projectionState.frozen.add(key);
    }
    (next ??= messages.slice())[index] = replacement;
  };
  if (!params.pruneNewRounds || !params.lastCacheTouchAt || settings.ttlMs <= 0) {
    return unchanged;
  }
  const cacheIsWarm = params.now - params.lastCacheTouchAt < settings.ttlMs;
  if (cacheIsWarm) {
    if (
      !settings.hardClear ||
      !params.cacheWriteToReadRatio ||
      !Number.isFinite(params.cacheWriteToReadRatio) ||
      params.cacheWriteToReadRatio <= 1
    ) {
      return unchanged;
    }
    const estimate = params.dropThinkingBlocksForEstimate ? dropThinkingBlocks(messages) : messages;
    const messageChars = estimate.map(cacheTtlMessageChars);
    const evictIndices = selectWarmCacheBustCandidates({
      messages,
      rawMessages: params.messages,
      messageChars,
      settings,
      projectionState,
      projectionKeys: projection.keys,
      cacheWriteToReadRatio: params.cacheWriteToReadRatio,
    });
    if (!evictIndices || evictIndices.length === 0) {
      return unchanged;
    }
    for (const index of evictIndices) {
      const message = (next ?? messages)[index];
      if (message?.role !== "toolResult") {
        continue;
      }
      const cleared = {
        ...message,
        content: freezeTrustedJsonSnapshot([
          {
            type: "text" as const,
            text: formatHardClearCacheTtlText(settings.placeholder, params.messages[index]),
          },
        ]),
      };
      recordProjection(index, cleared, "hard");
    }
    if (next) {
      params.onPruned?.();
    }
    return next ?? unchanged;
  }
  const cutoff =
    messages.flatMap((message, index) => (message.role === "assistant" ? [index] : [])).at(-3) ??
    -1;
  const start = messages.findIndex((message) => message.role === "user");
  if (cutoff < 0 || start < 0) {
    return unchanged;
  }
  const estimate = params.dropThinkingBlocksForEstimate ? dropThinkingBlocks(messages) : messages;
  const messageChars = estimate.map(cacheTtlMessageChars);
  let totalChars = messageChars.reduce((sum, chars) => sum + chars, 0);
  const charWindow = params.contextWindowTokens * 4;
  if (totalChars / charWindow < 0.3) {
    return unchanged;
  }
  const eligible: { index: number; chars: number }[] = [];
  for (let index = start; index < cutoff; index++) {
    const message = messages[index];
    if (
      message?.role !== "toolResult" ||
      !settings.isToolPrunable(typeof message.toolName === "string" ? message.toolName : "")
    ) {
      continue;
    }
    const key = projection.keys[index];
    const previousMode = key ? projectionState.replacements.get(key)?.cacheTtl : undefined;
    if (previousMode === "hard") {
      continue;
    }
    const candidate = { index, chars: messageChars[index]! };
    eligible.push(candidate);
    if (previousMode === "soft") {
      continue;
    }
    const source = params.messages[index];
    const projected = source?.role === "toolResult" ? softPruneCacheTtlToolResult(source) : source;
    if (projected && projected !== source && projected.role === "toolResult") {
      const projectedChars = cacheTtlMessageChars(projected);
      totalChars += projectedChars - candidate.chars;
      candidate.chars = projectedChars;
      recordProjection(index, projected, "soft");
    }
  }
  if (
    totalChars / charWindow >= 0.5 &&
    settings.hardClear &&
    eligible.reduce((sum, candidate) => sum + candidate.chars, 0) >= 50_000
  ) {
    for (const { index, chars } of eligible) {
      if (totalChars / charWindow < 0.5) {
        break;
      }
      const message = (next ?? messages)[index];
      if (message?.role !== "toolResult") {
        continue;
      }
      const cleared = {
        ...message,
        content: freezeTrustedJsonSnapshot([
          {
            type: "text" as const,
            text: formatHardClearCacheTtlText(settings.placeholder, params.messages[index]),
          },
        ]),
      };
      totalChars += cacheTtlMessageChars(cleared) - chars;
      recordProjection(index, cleared, "hard");
    }
  }
  if (next) {
    params.onPruned?.();
  }
  return next ?? unchanged;
}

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

function resolveVisibleToolResultSpill(message: AgentMessage) {
  const spill = getToolResultSpillDetails(message);
  if (!spill) {
    return undefined;
  }
  const content = (message as { content?: unknown }).content;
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

export function truncateOversizedToolResultsInMessages(
  messages: AgentMessage[],
  contextWindowTokens: number,
  maxCharsOverride?: number,
  aggregateMaxCharsOverride?: number,
  projectionState?: ToolResultPromptProjectionState,
  preview = false,
): {
  messages: AgentMessage[];
  truncatedCount: number;
  aggregateTruncatedCount: number;
  aggregatePressureEngaged: boolean;
} {
  const { maxChars, aggregateBudgetChars } = resolveToolResultBudgets({
    contextWindowTokens,
    maxCharsOverride,
    aggregateMaxCharsOverride,
  });
  const projection = projectionState
    ? projectToolResultMessages({
        messages,
        projectionState,
      })
    : undefined;
  const plan = buildToolResultReplacementPlan({
    messages: projection?.messages ?? messages,
    aggregateEligible: projection?.aggregateEligible,
    maxChars,
    aggregateBudgetChars,
    protectTrailingToolResults: Boolean(projectionState),
  });
  if (projectionState && !preview) {
    for (const [index, originalMessage] of messages.entries()) {
      const projectedMessage = plan.messages[index];
      const projectionKey = projection?.keys[index];
      if (projectionKey) {
        projectionState.frozen.add(projectionKey);
        if (
          plan.changedIndices.has(index) &&
          projectedMessage?.role === "toolResult" &&
          projectedMessage !== originalMessage
        ) {
          plan.messages[index] = recordToolResultPromptProjection(
            projectionState,
            projectionKey,
            projectedMessage,
          );
        }
      }
    }
  }
  return {
    messages: plan.messages.some((message, index) => message !== messages[index])
      ? plan.messages
      : messages,
    truncatedCount: plan.changedIndices.size,
    aggregateTruncatedCount: plan.aggregateReplacementCount,
    aggregatePressureEngaged: plan.aggregatePressureExceeded,
  };
}

export function resolveToolResultBudgets(params: {
  contextWindowTokens: number;
  maxCharsOverride?: number;
  aggregateMaxCharsOverride?: number;
}): { maxChars: number; aggregateBudgetChars: number } {
  const maxChars = Math.max(
    1,
    params.maxCharsOverride ??
      resolveLiveToolResultMaxChars({ contextWindowTokens: params.contextWindowTokens }),
  );
  return {
    maxChars,
    aggregateBudgetChars: Math.max(
      1,
      params.aggregateMaxCharsOverride ??
        resolveLiveToolResultAggregateMaxChars({
          contextWindowTokens: params.contextWindowTokens,
          perResultMaxChars: maxChars,
        }),
    ),
  };
}

export function restoreCacheTtlToolResultProjections(
  projectionState: ToolResultPromptProjectionState,
  entries: readonly { type?: unknown; customType?: unknown; data?: unknown }[],
): void {
  const checkpoint = readCacheTtlCheckpoint(entries);
  projectionState.cacheTtlCheckpoint = checkpoint;
  if (!checkpoint) {
    return;
  }
  for (const key of checkpoint.snapshot.ambiguousToolResultBaseKeys) {
    projectionState.ambiguousBaseKeys.add(key);
  }
  for (const { key, sourceHash, texts } of checkpoint.snapshot.frozenToolResults) {
    if (projectionState.sourceHashByKey.has(key)) {
      continue;
    }
    projectionState.sourceHashByKey.set(key, sourceHash);
    projectionState.frozen.add(key);
    if (texts) {
      Object.freeze(texts);
      projectionState.replacements.set(key, { texts });
    }
  }
  for (const { key, ...mark } of checkpoint.snapshot.prunedToolResults) {
    if (!projectionState.replacements.get(key)?.cacheTtl) {
      projectionState.restoredCacheTtl.set(key, mark);
    }
  }
}

export function reconcileToolResultPromptProjectionState(
  messages: AgentMessage[],
  projectionState: ToolResultPromptProjectionState,
): void {
  const keys = getToolResultProjectionKeys(messages, projectionState);
  const canonicalKeys = new Set<string>();
  for (let index = 0; index < keys.length; index++) {
    const key = keys[index];
    const source = key ? projectionState.sourceHashByKey.get(key) : undefined;
    if (key && (!source || source === hashToolResultText(messages[index]!))) {
      canonicalKeys.add(key);
    }
  }
  for (const key of [
    ...projectionState.frozen,
    ...projectionState.replacements.keys(),
    ...projectionState.sourceHashByKey.keys(),
  ]) {
    if (!canonicalKeys.has(key)) {
      projectionState.frozen.delete(key);
      projectionState.replacements.delete(key);
      projectionState.sourceHashByKey.delete(key);
    }
  }
  if (projectionState.ambiguousBaseKeys.size) {
    const representedBaseKeys = new Set(messages.map(getToolResultProjectionBaseKey));
    for (const baseKey of projectionState.ambiguousBaseKeys) {
      if (!representedBaseKeys.has(baseKey)) {
        projectionState.ambiguousBaseKeys.delete(baseKey);
      }
    }
  }
}

export function projectToolResultMessages(params: {
  messages: AgentMessage[];
  projectionState: ToolResultPromptProjectionState;
  recovering?: true;
}) {
  const keys = getToolResultProjectionKeys(params.messages, params.projectionState);
  materializeRestoredCacheTtl(params.messages, keys, params.projectionState);
  const aggregateEligible: boolean[] = [];
  return {
    keys,
    aggregateEligible,
    messages: params.messages.map((source, index) => {
      const key = keys[index];
      const frozen = key !== undefined && params.projectionState.frozen.has(key);
      const projected =
        key && (!params.recovering || frozen)
          ? params.projectionState.replacements.get(key)
          : undefined;
      if (key && !params.recovering && !params.projectionState.sourceHashByKey.has(key)) {
        params.projectionState.sourceHashByKey.set(key, hashToolResultText(source));
      }
      const message = projected
        ? projectToolResultMessage(
            source,
            projected,
            key,
            key ? params.projectionState.sourceHashByKey.get(key) : undefined,
          )
        : source;
      aggregateEligible.push(params.recovering || !key || !frozen);
      return message;
    }),
  };
}

function materializeRestoredCacheTtl(
  messages: AgentMessage[],
  keys: Array<string | undefined>,
  state: ToolResultPromptProjectionState,
): void {
  if (state.restoredCacheTtl.size === 0) {
    return;
  }
  for (const [index, message] of messages.entries()) {
    const key = keys[index];
    if (!key || message.role !== "toolResult" || state.replacements.get(key)?.cacheTtl) {
      continue;
    }
    const baseKey = getToolResultProjectionBaseKey(message);
    const exact = state.restoredCacheTtl.get(key);
    const mark = exact ?? (baseKey ? state.restoredCacheTtl.get(baseKey) : undefined);
    if (!mark) {
      continue;
    }
    if (!exact && baseKey) {
      state.restoredCacheTtl.delete(baseKey);
    }
    const projected =
      mark.mode === "hard"
        ? {
            ...message,
            content: freezeTrustedJsonSnapshot([{ type: "text" as const, text: mark.placeholder }]),
          }
        : softPruneCacheTtlToolResult(message);
    recordToolResultPromptProjection(state, key, projected, mark.mode);
    state.frozen.add(key);
    if (!state.sourceHashByKey.has(key)) {
      state.sourceHashByKey.set(key, hashToolResultText(message));
    }
  }
  state.restoredCacheTtl.clear();
}

function clearToolResultText(
  message: AgentMessage,
  maxTextChars: number,
  resolvedSpillMarkers?: AggregateElisionMarkers,
): AgentMessage {
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) {
    return message;
  }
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
  } as AgentMessage;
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

export function estimateToolResultReductionPotential(params: {
  messages: AgentMessage[];
  contextWindowTokens: number;
  maxCharsOverride?: number;
  aggregateMaxCharsOverride?: number;
  preserveSentToolResults?: boolean;
}) {
  const { maxChars, aggregateBudgetChars } = resolveToolResultBudgets(params);
  const plan = buildToolResultReplacementPlan({
    ...params,
    maxChars,
    aggregateBudgetChars,
  });
  const maxReducibleChars = plan.oversizedReducibleChars + plan.aggregateReducibleChars;

  return {
    oversizedCount: plan.oversizedReplacementCount,
    aggregateReducibleChars: plan.aggregateReducibleChars,
    maxReducibleChars,
  };
}

export function sessionLikelyHasOversizedToolResults(params: {
  messages: AgentMessage[];
  contextWindowTokens: number;
  maxCharsOverride?: number;
  preserveSentToolResults?: boolean;
}): boolean {
  const estimate = estimateToolResultReductionPotential(params);
  return estimate.oversizedCount > 0 || estimate.aggregateReducibleChars > 0;
}
