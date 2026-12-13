import { calculateUsageCost, type ModelCostConfig } from "@openclaw/llm-core";
import { asFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { NormalizedUsage, UsageLike } from "../agents/usage.js";
import { hasRecordedUsageCost, normalizeUsage } from "../agents/usage.js";
import { isToolCallContentType } from "../chat/tool-content.js";
import {
  isCompactionAttemptReceiptEntry,
  readCompactionAttemptReceipt,
} from "../sessions/compaction-attempt-receipt.js";
import { NESTED_TOOL_ACTIVITY_CUSTOM_TYPE } from "../sessions/nested-tool-activity.js";
import { scanJsonObjectFields } from "../state/json-predicate-fields.js";
import type { CostBreakdown, ParsedTranscriptEntry } from "./session-cost-usage.types.js";

const extractCostBreakdown = (usageRaw?: UsageLike): CostBreakdown | undefined => {
  const cost = usageRaw?.cost;
  if (!cost) {
    return undefined;
  }

  const total = asFiniteNumber(cost.total);
  if (total === undefined || total < 0) {
    return undefined;
  }

  return {
    total,
    ...(cost.status === "partial" || cost.status === "complete" || cost.status === "unavailable"
      ? { status: cost.status }
      : {}),
    input: asFiniteNumber(cost.input),
    output: asFiniteNumber(cost.output),
    cacheRead: asFiniteNumber(cost.cacheRead),
    cacheWrite: asFiniteNumber(cost.cacheWrite),
    totalOrigin: cost.totalOrigin === "provider-billed" ? cost.totalOrigin : undefined,
  };
};

/** Code Mode control calls run other tools; each inner call is counted as itself instead. */
const isCodeModeControlCall = (name: string, args: unknown): boolean => {
  const record = asOptionalObjectRecord(args);
  return (
    (name === "exec" && typeof record?.code === "string") ||
    (name === "wait" && typeof record?.runId === "string")
  );
};

const parseTimestamp = (entry: Record<string, unknown>): Date | undefined => {
  const message = entry.message as Record<string, unknown> | undefined;
  const messageTimestamp = asFiniteNumber(message?.timestamp);
  if (messageTimestamp !== undefined) {
    const parsed = new Date(messageTimestamp);
    if (!Number.isNaN(parsed.valueOf())) {
      return parsed;
    }
  }
  const raw = entry.timestamp;
  if (typeof raw === "string") {
    const parsed = new Date(raw);
    if (!Number.isNaN(parsed.valueOf())) {
      return parsed;
    }
  }
  return undefined;
};

const usageEventFields = [
  "type",
  "id",
  "parentId",
  "targetId",
  "appendParentId",
  "appendMode",
  "billsDisplaced",
  "supersedesEntryId",
  "inheritedThrough",
  "timestamp",
  "customType",
  "data",
  "message",
  "usage",
  "provider",
  "model",
  "durationMs",
] as const;
const usageMessageFields = [
  "role",
  "customType",
  "details",
  "usage",
  "provider",
  "model",
  "timestamp",
  "durationMs",
  "stopReason",
  "content",
  "toolName",
  "tool_name",
  "isError",
  "is_error",
] as const;

/** Read accounting fields from a large record without expanding opaque JSON bodies. */
export function readLargeUsageCostTranscriptRecord(json: string, includeTools = true) {
  const root = scanJsonObjectFields(json, usageEventFields);
  if (!root.valid || json.includes("\0")) {
    // The lexical scanner has a nesting limit and permits SQLite's trailing NUL.
    return { event: JSON.parse(json) as unknown };
  }
  const readFields = (fields: typeof root.last) =>
    Object.fromEntries([...fields].map(([key, token]) => [key, JSON.parse(token.text) as unknown]));
  const message = root.last.get("message");
  const data = root.last.get("data");
  root.last.delete("message");
  root.last.delete("data");
  const event: Record<string, unknown> = readFields(root.last);
  if (data?.kind === "object" && isCompactionAttemptReceiptEntry(event)) {
    event.data = JSON.parse(data.text) as unknown;
  }
  if (message?.kind !== "object") {
    return { event, usage: parseUsageCostTranscriptRecord(event) };
  }
  const { last: fields } = scanJsonObjectFields(message.text, usageMessageFields);
  const content = fields.get("content");
  const details = fields.get("details");
  fields.delete("content");
  fields.delete("details");
  const projected: Record<string, unknown> = readFields(fields);
  event.message = projected;
  if (
    projected.role === "custom" &&
    projected.customType === NESTED_TOOL_ACTIVITY_CUSTOM_TYPE &&
    details?.kind === "object"
  ) {
    projected.details = readFields(scanJsonObjectFields(details.text, ["toolName"]).last);
  }
  const usage = parseUsageCostTranscriptRecord(event, (visit) => {
    if (!includeTools || content?.kind !== "array") {
      return;
    }
    scanJsonObjectFields(content.text, [], (text) => {
      if (text[0] !== "{") {
        return;
      }
      const { last: block } = scanJsonObjectFields(text, ["type", "name", "is_error", "arguments"]);
      const args = block.get("arguments");
      block.delete("arguments");
      const projectedBlock = readFields(block);
      const name = normalizeOptionalString(projectedBlock.name);
      if (args?.kind === "object" && (name === "exec" || name === "wait")) {
        const { last: selected } = scanJsonObjectFields(args.text, ["code", "runId"]);
        projectedBlock.arguments = {
          ...(selected.get("code")?.kind === "string" ? { code: "" } : {}),
          ...(selected.get("runId")?.kind === "string" ? { runId: "" } : {}),
        };
      }
      visit(projectedBlock);
    });
  });
  return { event, usage };
}

export const parseUsageCostTranscriptRecord = (
  entry: Record<string, unknown>,
  visitContent?: (visit: (block: unknown) => void) => void,
): ParsedTranscriptEntry | null => {
  const receipt = readCompactionAttemptReceipt(entry);
  const compactionSummary =
    receipt !== undefined ||
    (entry.type === "compaction" && asOptionalObjectRecord(entry.usage) !== undefined);
  const message: Record<string, unknown> | undefined = compactionSummary
    ? {}
    : (entry.message as Record<string, unknown> | undefined);
  if (!message || typeof message !== "object") {
    return null;
  }

  const roleRaw = message.role;
  if (roleRaw === "custom" && message.customType === NESTED_TOOL_ACTIVITY_CUSTOM_TYPE) {
    const toolName = normalizeOptionalString(asOptionalObjectRecord(message.details)?.toolName);
    return toolName
      ? {
          timestamp: parseTimestamp(entry),
          toolNames: [toolName],
          toolResultCounts: { total: 0, errors: 0 },
        }
      : null;
  }
  const role = roleRaw === "user" || roleRaw === "assistant" ? roleRaw : undefined;
  const isStandaloneToolResult = roleRaw === "tool" || roleRaw === "toolResult";
  if (!role && !isStandaloneToolResult && !compactionSummary) {
    return null;
  }

  const usageRaw =
    (message.usage as UsageLike | undefined) ??
    (receipt?.usage as UsageLike | undefined) ??
    (entry.usage as UsageLike | undefined);
  // Usage reports count only measured turns. A turn whose provider usage is unknown (a failed or
  // interrupted request) adds no tokens or cost; it still counts as a message.
  const reported = usageRaw?.usageReport?.state === "unavailable" ? undefined : usageRaw;
  const usage = reported ? (normalizeUsage(reported) ?? undefined) : undefined;

  const provider =
    (typeof message.provider === "string" ? message.provider : undefined) ??
    receipt?.provider ??
    (typeof entry.provider === "string" ? entry.provider : undefined);
  const model =
    (typeof message.model === "string" ? message.model : undefined) ??
    receipt?.model ??
    (typeof entry.model === "string" ? entry.model : undefined);

  const costBreakdown = extractCostBreakdown(reported);
  const stopReason = typeof message.stopReason === "string" ? message.stopReason : undefined;
  const durationMs = asFiniteNumber(message.durationMs ?? entry.durationMs);
  const toolNames: string[] = [];
  const toolResultCounts = { total: 0, errors: 0 };
  if (isStandaloneToolResult) {
    toolResultCounts.total = 1;
    toolResultCounts.errors = message.isError === true || message.is_error === true ? 1 : 0;
  } else {
    let unmatchedTopLevelName = normalizeOptionalString(message.toolName ?? message.tool_name);
    if (unmatchedTopLevelName) {
      toolNames.push(unmatchedTopLevelName);
    }
    const countToolContent = (contentEntry: unknown) => {
      const block = asOptionalObjectRecord(contentEntry);
      if (!block) {
        return;
      }
      const type = normalizeOptionalString(block.type)?.toLowerCase();
      if (isToolCallContentType(type)) {
        const name = normalizeOptionalString(block.name);
        // Suppress only the first legacy mirror; repeated calls still count.
        if (name && name === unmatchedTopLevelName) {
          unmatchedTopLevelName = undefined;
        } else if (name && !isCodeModeControlCall(name, block.arguments)) {
          toolNames.push(name);
        }
      } else if (type === "tool_result" || type === "tool_result_error") {
        toolResultCounts.total += 1;
        if (block.is_error === true) {
          toolResultCounts.errors += 1;
        }
      }
    };
    if (visitContent) {
      visitContent(countToolContent);
    } else if (Array.isArray(message.content)) {
      message.content.forEach(countToolContent);
    }
  }

  return {
    role,
    timestamp: parseTimestamp(entry),
    durationMs,
    usage,
    costTotal: costBreakdown?.total,
    costBreakdown,
    provider,
    model,
    stopReason,
    toolNames,
    toolResultCounts,
  };
};

export const computeUsageTokenTotals = (usage: NormalizedUsage) => {
  const input = usage.input ?? 0;
  const output = usage.output ?? 0;
  const cacheRead = usage.cacheRead ?? 0;
  const cacheWrite = usage.cacheWrite ?? 0;
  const componentTotal = input + output + cacheRead + cacheWrite;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens: usage.total ?? componentTotal,
  };
};

export type UsageCostResolver = (params: {
  provider?: string;
  model?: string;
}) => ModelCostConfig | undefined;

type UsageCostEstimateEntry = ParsedTranscriptEntry & { usage: NormalizedUsage };

export function needsUsageCostEstimate(
  entry: ParsedTranscriptEntry | null,
): entry is UsageCostEstimateEntry {
  // Recorded estimates include request-time service tiers the current catalog cannot recover.
  return (
    Boolean(entry?.usage) &&
    !entry?.costBreakdown?.status &&
    !((entry?.costTotal ?? 0) > 0 || hasRecordedUsageCost(entry?.costBreakdown))
  );
}

/**
 * Counters above the context marker's prompt cover several model calls, and their sum cannot
 * recover each request's tier. A sum inside the lowest tier keeps every call there, so it is exact.
 */
function hasAmbiguousRequestTier(usage: NormalizedUsage, cost: ModelCostConfig): boolean {
  const secondTier = cost.tieredPricing?.[1];
  const context = usage.contextUsage;
  if (!secondTier || context?.state !== "available") {
    return false;
  }
  const promptTokens = (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
  return promptTokens > context.promptTokens && promptTokens >= secondTier.range[0];
}

/** Prices one transcript row's counters, or returns undefined when their sum hides request tiers. */
export function estimateTranscriptUsageCost(
  usage: NormalizedUsage,
  cost: ModelCostConfig,
): ReturnType<typeof calculateUsageCost> | undefined {
  if (hasAmbiguousRequestTier(usage, cost)) {
    return undefined;
  }
  const estimated = calculateUsageCost(usage, cost);
  return Number.isFinite(estimated.total) ? estimated : undefined;
}

/** Whether the catalog price can change this entry's estimate; read before applying it. */
export function usageCostEstimateUsesPricing(entry: UsageCostEstimateEntry): boolean {
  return entry.costTotal === undefined || computeUsageTokenTotals(entry.usage).totalTokens > 0;
}

export function applyUsageCostEstimate(
  entry: UsageCostEstimateEntry,
  resolveCost: UsageCostResolver,
): ParsedTranscriptEntry {
  const cost = resolveCost({ provider: entry.provider, model: entry.model });
  const { totalTokens } = computeUsageTokenTotals(entry.usage);
  if (!cost && totalTokens > 0) {
    entry.costTotal = undefined;
    entry.costBreakdown = undefined;
  } else if (entry.costTotal === undefined || totalTokens > 0) {
    entry.costBreakdown = cost ? estimateTranscriptUsageCost(entry.usage, cost) : undefined;
    entry.costTotal = entry.costBreakdown?.total;
  }
  return entry;
}
