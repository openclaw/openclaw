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
  TOOL_RESULT_SOURCE_HASH,
  getToolResultProjectionBaseKey,
  getToolResultProjectionKeys,
  hashToolResultText,
  TOOL_RESULT_PROJECTION_KEY,
} from "./tool-result-projection-key.js";
import { projectToolResultMessage } from "./tool-result-projection-message.js";
import {
  resolveLiveToolResultAggregateMaxChars,
  buildToolResultReplacementPlan,
  resolveVisibleToolResultSpill,
} from "./tool-result-truncation-core.js";

export {
  type ToolResultTruncationOptions,
  formatOmittedCharsNotice,
  truncateToolResultText,
  resolveLiveToolResultAggregateMaxChars,
  truncateToolResultMessage,
  getToolResultSpillDetails,
  buildToolResultReplacementPlan,
} from "./tool-result-truncation-core.js";

export {
  DEFAULT_MAX_LIVE_TOOL_RESULT_CHARS,
  resolveLiveToolResultMaxChars,
} from "../tool-result-limits.js";
const CACHE_TTL_IMAGE_CHARS = 8_000;
const CACHE_TTL_IMAGE_MARKER = "[image removed during context pruning]";
const CACHE_TTL_DEFAULT_PLACEHOLDER = "[Old tool result content cleared]";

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

export function pruneExpiredCacheTtlToolResults(params: {
  messages: AgentMessage[];
  settings: CacheTtlPruningSettings;
  contextWindowTokens: number;
  lastCacheTouchAt: number | null;
  dropThinkingBlocksForEstimate: boolean;
  now: number;
  projectionState: ToolResultPromptProjectionState;
  pruneNewRounds: boolean;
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
  if (
    !params.pruneNewRounds ||
    !params.lastCacheTouchAt ||
    settings.ttlMs <= 0 ||
    params.now - params.lastCacheTouchAt < settings.ttlMs
  ) {
    return unchanged;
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
          projectedMessage?.role === "toolResult" &&
          ((plan.changedIndices.has(index) && projectedMessage !== originalMessage) ||
            (TOOL_RESULT_SOURCE_HASH in originalMessage &&
              !projectionState.replacements.has(projectionKey)))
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
