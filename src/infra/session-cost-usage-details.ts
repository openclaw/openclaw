import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import {
  hasInboundMetadataSentinel,
  stripInboundMetadata,
} from "../auto-reply/reply/strip-inbound-meta.js";
import { stripUserEnvelopeForDisplay } from "../auto-reply/reply/user-envelope-display.js";
import { isToolCallContentType } from "../chat/tool-content.js";
import { createUsageDayKeyFormatter } from "./session-cost-usage-projection.js";
import type {
  ParsedTranscriptEntry,
  SessionLogEntry,
  SessionUsageTimePoint,
  SessionUsageTimeSeries,
  UsageDailyBucket,
} from "./session-cost-usage.types.js";

export type UsageTimeFilter = {
  startMs: number;
  endMs: number;
  days: readonly string[];
  dayBucket?: UsageDailyBucket;
};

export function usageTimestampMatcher(filter?: UsageTimeFilter): (timestamp: number) => boolean {
  if (!filter) {
    return () => true;
  }
  const days = new Set(filter.days);
  const formatDay = createUsageDayKeyFormatter(filter.dayBucket);
  return (timestamp) =>
    timestamp >= filter.startMs &&
    timestamp <= filter.endMs &&
    (!days.size || days.has(formatDay(new Date(timestamp))));
}

type UsagePoint = Omit<
  SessionUsageTimePoint,
  "cumulativeTokens" | "cumulativeCost" | "cumulativeCostPartial"
>;

/** Known subtotal for one entry, flagged when some of its usage has no price. */
export function usagePointCost(
  entry: Pick<ParsedTranscriptEntry, "costTotal" | "costBreakdown">,
): Pick<UsagePoint, "cost" | "costPartial"> {
  const cost = entry.costTotal ?? 0;
  return completeEntryCost(entry) === undefined ? { cost, costPartial: true } : { cost };
}

/** The entry's whole cost, or undefined when some of its usage has no price. */
export function completeEntryCost(
  entry: Pick<ParsedTranscriptEntry, "costTotal" | "costBreakdown">,
): number | undefined {
  const status = entry.costBreakdown?.status;
  return status === "partial" || status === "unavailable" ? undefined : entry.costTotal;
}

export function isSessionLogRole(role: unknown): role is SessionLogEntry["role"] {
  return role === "user" || role === "assistant" || role === "tool" || role === "toolResult";
}

export async function foldSessionUsageTimeSeries(
  sessionId: string | undefined,
  ordered: Iterable<UsagePoint> | AsyncIterable<UsagePoint>,
  count: number,
  maxPoints: number,
): Promise<SessionUsageTimeSeries> {
  const step = Math.max(1, Math.ceil(count / maxPoints));
  const points: SessionUsageTimePoint[] = [];
  let bucket: UsagePoint | undefined;
  let index = 0;
  let cumulativeTokens = 0;
  let cumulativeCost = 0;
  let cumulativeCostPartial = false;
  const emit = (point: UsagePoint) => {
    cumulativeTokens += point.totalTokens;
    cumulativeCost += point.cost;
    cumulativeCostPartial ||= point.costPartial === true;
    points.push({
      ...point,
      cumulativeTokens,
      cumulativeCost,
      ...(cumulativeCostPartial ? { cumulativeCostPartial } : {}),
    });
  };
  for await (const point of ordered) {
    if (step === 1) {
      emit(point);
      continue;
    }
    if (index++ % step === 0) {
      if (bucket) {
        emit(bucket);
      }
      bucket = { ...point };
      continue;
    }
    if (bucket) {
      bucket.timestamp = point.timestamp;
      bucket.input += point.input;
      bucket.output += point.output;
      bucket.cacheRead += point.cacheRead;
      bucket.cacheWrite += point.cacheWrite;
      bucket.cacheUnmeasuredInput =
        (bucket.cacheUnmeasuredInput ?? 0) + (point.cacheUnmeasuredInput ?? 0);
      bucket.totalTokens += point.totalTokens;
      bucket.cost += point.cost;
      if (point.costPartial) {
        bucket.costPartial = true;
      }
    }
  }
  if (bucket) {
    emit(bucket);
  }
  return { sessionId, points };
}

export function renderSessionLogPreview(
  parsed: Record<string, unknown>,
): Pick<SessionLogEntry, "role" | "content"> | undefined {
  let role: SessionLogEntry["role"];
  let content: string;
  try {
    const message = parsed.message;
    if (!isRecord(message) || !isSessionLogRole(message.role)) {
      return undefined;
    }
    role = message.role;

    const contentParts: string[] = [];
    const rawToolName = message.toolName ?? message.tool_name ?? message.name ?? message.tool;
    const toolName = normalizeOptionalString(rawToolName);
    if (role === "tool" || role === "toolResult") {
      contentParts.push(`[Tool: ${toolName ?? "tool"}]`);
      contentParts.push("[Tool Result]");
    }

    const rawContent = message.content;
    if (typeof rawContent === "string") {
      contentParts.push(rawContent);
    } else if (Array.isArray(rawContent)) {
      if (rawContent.includes(null)) {
        return undefined;
      }
      const contentText = rawContent
        .map((block: unknown) => {
          if (typeof block === "string") {
            return block;
          }
          if (!isRecord(block)) {
            return "";
          }
          if (block.type === "text" && typeof block.text === "string") {
            return block.text;
          }
          if (isToolCallContentType(normalizeOptionalString(block.type))) {
            const name = typeof block.name === "string" ? block.name : "unknown";
            return `[Tool: ${name}]`;
          }
          if (block.type === "tool_result") {
            return "[Tool Result]";
          }
          return "";
        })
        .filter(Boolean)
        .join("\n");
      if (contentText) {
        contentParts.push(contentText);
      }
    }

    const rawToolCalls =
      message.tool_calls ?? message.toolCalls ?? message.function_call ?? message.functionCall;
    const toolCalls = Array.isArray(rawToolCalls)
      ? rawToolCalls
      : rawToolCalls
        ? [rawToolCalls]
        : [];
    for (const call of toolCalls) {
      if (call === null) {
        return undefined;
      }
      const directName = isRecord(call) && typeof call.name === "string" ? call.name : undefined;
      const fn = isRecord(call) ? call.function : undefined;
      const fnName = isRecord(fn) && typeof fn.name === "string" ? fn.name : undefined;
      const name = directName ?? fnName ?? "unknown";
      contentParts.push(`[Tool: ${name}]`);
    }

    const maxLen = 2000;
    const toolBody =
      (role === "tool" || role === "toolResult") && contentParts.length === 3
        ? contentParts[2]
        : undefined;
    if (toolBody && toolBody.length > maxLen && !contentParts.some(hasInboundMetadataSentinel)) {
      const header = `${contentParts[0]}\n${contentParts[1]}`;
      const body = toolBody.trimEnd().slice(0, maxLen + 1);
      content = body ? `${header}\n${body}` : header;
    } else {
      const rawText = contentParts.join("\n");
      content =
        role === "user"
          ? stripUserEnvelopeForDisplay(rawText).trim()
          : stripInboundMetadata(rawText.trim());
    }
    if (!content) {
      return undefined;
    }

    if (content.length > maxLen) {
      content = truncateUtf16Safe(content, maxLen) + "…";
    }
  } catch {
    return undefined;
  }

  return { role, content };
}
