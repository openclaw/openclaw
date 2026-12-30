import { sha256HexPrefixCore } from "@openclaw/normalization-core/node-crypto";
import { z } from "zod";
import { resolveWorkspaceStateIdentity } from "../agents/workspace-state-identity.js";
import type {
  pluginStateEntriesInKeyRange,
  registerPluginStateSequencedJournalEntry,
} from "../plugin-state/plugin-state-store.js";
import type { LegacyMemoryHostEventRecord, MemoryHostEventRecord } from "./event-types.js";

const MEMORY_HOST_EVENTS_PLUGIN_ID = "memory-core";
const MEMORY_HOST_EVENTS_NAMESPACE = "memory-host.events";
const MEMORY_HOST_EVENT_CURSORS_NAMESPACE = "memory-host.event-cursors";
const MAX_MEMORY_HOST_EVENTS = 10_000;
const MAX_MEMORY_HOST_EVENT_CURSORS = 1_000;
const MAX_MEMORY_HOST_EVENT_JSON_BYTES = 8 * 1024;
const MAX_MEMORY_HOST_EVENT_ITEMS = 10;
const MAX_MEMORY_HOST_EVENT_TEXT_BYTES = 2 * 1024;
const MAX_MEMORY_HOST_EVENT_PATH_BYTES = 256;
const WORKSPACE_HASH_BYTES = 24;

type StoredMemoryHostEvent = {
  kind: "event";
  event: MemoryHostEventRecord;
  recordedAt: number;
  sequence: number;
};

let maxMemoryHostEventsForTests: number | undefined;

export type PersistedMemoryHostEvent = {
  key: string;
  value: StoredMemoryHostEvent;
  createdAt: number;
};

const memoryHostFiniteNumberSchema = z.number().finite();
const memoryHostRecallResultSchema = z.looseObject({
  path: z.string(),
  startLine: memoryHostFiniteNumberSchema,
  endLine: memoryHostFiniteNumberSchema,
  score: memoryHostFiniteNumberSchema,
});
const memoryHostSkippedRecallResultSchema = memoryHostRecallResultSchema.extend({
  reason: z.literal("non-short-term-memory-path"),
});
const memoryHostPromotionCandidateSchema = z.looseObject({
  key: z.string(),
  path: z.string(),
  startLine: memoryHostFiniteNumberSchema,
  endLine: memoryHostFiniteNumberSchema,
  score: memoryHostFiniteNumberSchema,
  recallCount: memoryHostFiniteNumberSchema,
});

function boundedEventItems<T extends z.ZodType>(itemSchema: T, message: string) {
  const itemsSchema = z.array(itemSchema);
  return z.array(z.unknown()).transform((values, context) => {
    const parsed = itemsSchema.safeParse(values.slice(0, MAX_MEMORY_HOST_EVENT_ITEMS));
    if (!parsed.success) {
      context.addIssue({ code: "custom", message });
      return z.NEVER;
    }
    return { items: parsed.data, truncated: values.length > MAX_MEMORY_HOST_EVENT_ITEMS };
  });
}

const memoryHostEventRecordSchema = z.discriminatedUnion("type", [
  z.looseObject({
    type: z.literal("memory.recall.recorded"),
    timestamp: z.string(),
    storageTruncated: z.unknown().optional(),
    query: z.string(),
    resultCount: memoryHostFiniteNumberSchema,
    results: boundedEventItems(memoryHostRecallResultSchema, "invalid recall result"),
  }),
  z.looseObject({
    type: z.literal("memory.recall.skipped"),
    timestamp: z.string(),
    storageTruncated: z.unknown().optional(),
    query: z.string(),
    reason: z.literal("non-short-term-memory-path"),
    eligibleResultCount: memoryHostFiniteNumberSchema,
    skippedResultCount: memoryHostFiniteNumberSchema,
    results: boundedEventItems(
      memoryHostSkippedRecallResultSchema,
      "invalid skipped recall result",
    ),
  }),
  z.looseObject({
    type: z.literal("memory.promotion.applied"),
    timestamp: z.string(),
    storageTruncated: z.unknown().optional(),
    memoryPath: z.string(),
    applied: memoryHostFiniteNumberSchema,
    candidates: boundedEventItems(
      memoryHostPromotionCandidateSchema,
      "invalid promotion candidate",
    ),
  }),
  z.looseObject({
    type: z.literal("memory.dream.completed"),
    timestamp: z.string(),
    storageTruncated: z.unknown().optional(),
    phase: z.enum(["light", "deep", "rem"]),
    outcome: z.enum(["completed", "failed"]).optional(),
    error: z.string().optional(),
    inlinePath: z.string().optional(),
    reportPath: z.string().optional(),
    lineCount: memoryHostFiniteNumberSchema,
    storageMode: z.enum(["inline", "separate", "both"]),
  }),
]);

function normalizeMemoryHostWorkspaceKey(workspaceDir: string): string {
  const resolved = resolveWorkspaceStateIdentity(workspaceDir).workspacePath.replace(/\\/g, "/");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function memoryHostWorkspacePrefix(workspaceDir: string): string {
  return sha256HexPrefixCore(normalizeMemoryHostWorkspaceKey(workspaceDir), WORKSPACE_HASH_BYTES);
}

function truncateUtf8(value: string, maxBytes: number): { value: string; truncated: boolean } {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) {
    return { value, truncated: false };
  }
  let low = 0;
  let high = value.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(value.slice(0, middle), "utf8") <= maxBytes - 3) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  const end = low > 0 && /[\uD800-\uDBFF]/u.test(value.charAt(low - 1)) ? low - 1 : low;
  return { value: `${value.slice(0, end)}…`, truncated: true };
}

export function normalizeMemoryHostEventRecordForStorage(
  value: unknown,
): LegacyMemoryHostEventRecord | null {
  const parsed = memoryHostEventRecordSchema.safeParse(value);
  if (!parsed.success) {
    return null;
  }
  const event = parsed.data;
  let truncated = event.storageTruncated === true;
  const boundText = (text: string, maxBytes: number) => {
    const bounded = truncateUtf8(text, maxBytes);
    truncated ||= bounded.truncated;
    return bounded.value;
  };
  const timestamp = boundText(event.timestamp, 128);

  if (event.type === "memory.recall.recorded" || event.type === "memory.recall.skipped") {
    const query = boundText(event.query, MAX_MEMORY_HOST_EVENT_TEXT_BYTES);
    truncated ||= event.results.truncated;
    const results = event.results.items.map((result) => {
      return {
        path: boundText(result.path, MAX_MEMORY_HOST_EVENT_PATH_BYTES),
        startLine: result.startLine,
        endLine: result.endLine,
        score: result.score,
      };
    });
    const normalized =
      event.type === "memory.recall.recorded"
        ? {
            type: "memory.recall.recorded" as const,
            timestamp,
            query,
            resultCount: event.resultCount,
            results,
            ...(truncated ? { storageTruncated: true as const } : {}),
          }
        : {
            type: "memory.recall.skipped" as const,
            timestamp,
            query,
            reason: "non-short-term-memory-path" as const,
            eligibleResultCount: event.eligibleResultCount,
            skippedResultCount: event.skippedResultCount,
            results: results.map((result) =>
              Object.assign(result, { reason: "non-short-term-memory-path" as const }),
            ),
            ...(truncated ? { storageTruncated: true as const } : {}),
          };
    return Buffer.byteLength(JSON.stringify(normalized), "utf8") <= MAX_MEMORY_HOST_EVENT_JSON_BYTES
      ? normalized
      : { ...normalized, results: [], storageTruncated: true as const };
  }

  if (event.type === "memory.promotion.applied") {
    const memoryPath = boundText(event.memoryPath, MAX_MEMORY_HOST_EVENT_PATH_BYTES);
    truncated ||= event.candidates.truncated;
    const candidates = event.candidates.items.map((candidate) => {
      return {
        key: boundText(candidate.key, MAX_MEMORY_HOST_EVENT_PATH_BYTES),
        path: boundText(candidate.path, MAX_MEMORY_HOST_EVENT_PATH_BYTES),
        startLine: candidate.startLine,
        endLine: candidate.endLine,
        score: candidate.score,
        recallCount: candidate.recallCount,
      };
    });
    const normalized = {
      type: "memory.promotion.applied" as const,
      timestamp,
      memoryPath,
      applied: event.applied,
      candidates,
      ...(truncated ? { storageTruncated: true as const } : {}),
    };
    return Buffer.byteLength(JSON.stringify(normalized), "utf8") <= MAX_MEMORY_HOST_EVENT_JSON_BYTES
      ? normalized
      : { ...normalized, candidates: [], storageTruncated: true as const };
  }

  const error = event.error ? boundText(event.error, MAX_MEMORY_HOST_EVENT_TEXT_BYTES) : undefined;
  const inlinePath = event.inlinePath
    ? boundText(event.inlinePath, MAX_MEMORY_HOST_EVENT_PATH_BYTES)
    : undefined;
  const reportPath = event.reportPath
    ? boundText(event.reportPath, MAX_MEMORY_HOST_EVENT_PATH_BYTES)
    : undefined;
  return {
    type: event.type,
    timestamp,
    phase: event.phase,
    ...(event.outcome ? { outcome: event.outcome } : {}),
    ...(error ? { error } : {}),
    ...(inlinePath ? { inlinePath } : {}),
    ...(reportPath ? { reportPath } : {}),
    lineCount: event.lineCount,
    storageMode: event.storageMode,
    ...(truncated ? { storageTruncated: true } : {}),
  };
}

export async function registerMemoryHostEvent(params: {
  workspaceDir: string;
  event: MemoryHostEventRecord;
  env?: NodeJS.ProcessEnv;
}): Promise<void> {
  const event = normalizeMemoryHostEventRecordForStorage(params.event);
  if (event?.type !== "memory.recall.recorded" && event?.type !== "memory.recall.skipped") {
    throw new TypeError("Memory host event is invalid");
  }
  const workspacePrefix = memoryHostWorkspacePrefix(params.workspaceDir);
  const keyStartInclusive = `${workspacePrefix}:event:`;
  const recordedAt = Date.now();
  const journal: Parameters<typeof registerPluginStateSequencedJournalEntry>[0] = {
    pluginId: MEMORY_HOST_EVENTS_PLUGIN_ID,
    cursorOptions: {
      namespace: MEMORY_HOST_EVENT_CURSORS_NAMESPACE,
      maxEntries: MAX_MEMORY_HOST_EVENT_CURSORS,
      ...(params.env ? { env: params.env } : {}),
    },
    cursorKey: `${workspacePrefix}:cursor`,
    journalOptions: {
      namespace: MEMORY_HOST_EVENTS_NAMESPACE,
      maxEntries: maxMemoryHostEventsForTests ?? MAX_MEMORY_HOST_EVENTS,
      ...(params.env ? { env: params.env } : {}),
    },
    journalKeyPrefix: `${keyStartInclusive}1:`,
    journalKeyRange: {
      keyStartInclusive,
      keyEndExclusive: `${workspacePrefix}:event;`,
      valueKind: "event",
    },
    journalValue: { kind: "event", event, recordedAt },
  };
  const pluginState = await import("../plugin-state/plugin-state-store.js");
  await pluginState.registerPluginStateSequencedJournalEntry(journal);
}

export async function listStoredMemoryHostEvents(params: {
  workspaceDir: string;
  limit?: number;
  type?: MemoryHostEventRecord["type"];
  env?: NodeJS.ProcessEnv;
}): Promise<PersistedMemoryHostEvent[]> {
  const capacity = maxMemoryHostEventsForTests ?? MAX_MEMORY_HOST_EVENTS;
  const limit = Number.isFinite(params.limit)
    ? Math.max(1, Math.min(capacity, Math.floor(params.limit as number)))
    : capacity;
  const workspacePrefix = memoryHostWorkspacePrefix(params.workspaceDir);
  const query: Parameters<typeof pluginStateEntriesInKeyRange>[0] = {
    pluginId: MEMORY_HOST_EVENTS_PLUGIN_ID,
    namespace: MEMORY_HOST_EVENTS_NAMESPACE,
    keyStartInclusive: `${workspacePrefix}:event:`,
    keyEndExclusive: `${workspacePrefix}:event;`,
    limit,
    order: "desc",
    ...(params.type ? { valueFilter: { path: "$.event.type", equals: params.type } } : {}),
    ...(params.env ? { env: params.env } : {}),
  };
  const pluginState = await import("../plugin-state/plugin-state-store.js");
  const entries: PersistedMemoryHostEvent[] = [];
  let remaining = capacity;
  while (remaining > 0) {
    const batch = await pluginState.pluginStateEntriesInKeyRange(query);
    for (const entry of batch) {
      const value = entry.value as StoredMemoryHostEvent;
      if (
        value.kind === "event" &&
        (value.event.type === "memory.recall.recorded" ||
          value.event.type === "memory.recall.skipped")
      ) {
        entries.push({ ...entry, value });
        if (entries.length === limit) {
          return entries.toReversed();
        }
      }
    }
    if (batch.length < query.limit) {
      break;
    }
    remaining -= batch.length;
    query.keyEndExclusive = batch[batch.length - 1]!.key;
    query.limit = Math.min(remaining, query.limit * 2);
  }
  return entries.toReversed();
}

export function setMaxMemoryHostEventsForTests(maxEntries?: number): void {
  maxMemoryHostEventsForTests = maxEntries;
}
