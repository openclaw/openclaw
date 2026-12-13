import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { COMPACTION_ATTEMPT_CUSTOM_TYPE } from "../sessions/compaction-attempt-receipt.js";
import { collectCompactionChargeTimes, readEntryTime } from "./session-cost-usage-charge-time.js";
import {
  projectUsageScanFields,
  selectBilledUsageEntries,
} from "./session-cost-usage-inherited.js";
import { parseUsageCostTranscriptRecord } from "./session-cost-usage-pricing.js";
import { scanMemoryUsageCostRollup } from "./session-cost-usage-rollup-scan.js";
import { createSqliteUsageSelection } from "./session-cost-usage-sqlite-selection.js";
import type { ParsedTranscriptEntry } from "./session-cost-usage.types.js";

const at = (iso: string) => `2026-10-${iso}Z`;
const usage = (tokens: number) => ({
  input: tokens,
  output: 0,
  totalTokens: tokens,
  cost: { total: tokens / 1000 },
});
const compaction = (id: string, parentId: string, timestamp: string, extra = {}) => ({
  type: "compaction",
  id,
  parentId,
  timestamp: at(timestamp),
  summary: "summary",
  firstKeptEntryId: "u1",
  tokensBefore: 500,
  usage: usage(1_000),
  ...extra,
});
const receipt = (id: string, parentId: string, timestamp: string, extra = {}) => ({
  type: "custom",
  id,
  parentId,
  timestamp: at(timestamp),
  customType: COMPACTION_ATTEMPT_CUSTOM_TYPE,
  data: { usage: usage(50) },
  ...extra,
});
const reply = (id: string, parentId: string, timestamp: string, tokens: number, extra = {}) => ({
  type: "message",
  id,
  parentId,
  timestamp: at(timestamp),
  message: {
    role: "assistant",
    content: [{ type: "text", text: "reply" }],
    timestamp: Date.parse(at(timestamp)),
    usage: usage(tokens),
  },
  ...extra,
});

const events = [
  {
    type: "message",
    id: "u1",
    parentId: null,
    timestamp: at("18T23:00:00.000"),
    message: { role: "user", content: "first", timestamp: Date.parse(at("18T23:00:00.000")) },
  },
  compaction("c0", "u1", "18T23:30:00.000"),
  receipt("r0", "c0", "18T23:31:00.000"),
  compaction("c1", "r0", "20T00:10:00.000", { supersedesEntryId: "c0" }),
  receipt("r1", "c1", "20T00:10:01.000", { supersedesEntryId: "r0" }),
  compaction("c2", "r1", "21T00:10:00.000", { supersedesEntryId: "c1" }),
  receipt("r2", "c2", "21T00:10:01.000", { supersedesEntryId: "r1" }),
  compaction("c3", "r2", "22T00:10:00.000", { supersedesEntryId: "pruned" }),
  reply("m", "c3", "22T01:00:00.000", 7),
  receipt("r4", "m", "22T02:00:00.000", { supersedesEntryId: "m" }),
  compaction("c6", "r4", "23T00:00:00.000", { supersedesEntryId: "c7" }),
  compaction("c7", "c6", "23T00:01:00.000", { supersedesEntryId: "c6" }),
  compaction("c5", "c7", "23T00:02:00.000", { supersedesEntryId: "c6" }),
  reply("a", "c5", "23T01:00:00.000", 10),
];

const expected = [
  [at("18T23:30:00.000"), 1_000],
  [at("18T23:31:00.000"), 50],
  [at("22T00:10:00.000"), 1_000],
  [at("22T02:00:00.000"), 50],
  [at("23T00:02:00.000"), 1_000],
  [at("23T01:00:00.000"), 10],
];

const byTime = (entries: Iterable<ParsedTranscriptEntry>) =>
  [...entries]
    .filter((entry) => entry.usage)
    .map((entry) => [entry.timestamp?.toISOString(), entry.usage?.total])
    .toSorted((left, right) => String(left[0]).localeCompare(String(right[0])));

it("bills rewritten summary charges at their original time in memory and SQLite selection", () => {
  const records = events.map((event) => {
    const record: Record<string, unknown> & { usageEntry: ParsedTranscriptEntry | null } = {
      usageEntry: parseUsageCostTranscriptRecord(event),
    };
    projectUsageScanFields(event, record);
    return record;
  });
  expect(byTime(selectBilledUsageEntries(records).entries)).toEqual(expected);

  const database = new DatabaseSync(":memory:");
  try {
    const selection = createSqliteUsageSelection(database);
    events.forEach((event, index) => selection.append(index + 1, event));
    expect(byTime(selection.select("rollup").entries)).toEqual(expected);
  } finally {
    database.close();
  }
});

it("places a rewritten charge in its original rollup bucket", async () => {
  const json = events.map((event) => JSON.stringify(event));
  const result = await scanMemoryUsageCostRollup({
    file: {
      kind: "sqlite",
      filePath: "synthetic-charge-time",
      sourcePath: "synthetic-charge-time",
      sessionId: "charge-time",
      size: json.reduce((bytes, row) => bytes + Buffer.byteLength(row), 0),
      mtimeMs: 1,
      maxSeq: json.length,
      eventCount: json.length,
    },
    events: json.map((eventJson, index) => ({ seq: index + 1, eventJson })),
    pricingFingerprint: "fixture",
    resolveCosts: async (pairs) => pairs.map(() => undefined),
  });
  expect(
    Object.values(result.rollup.buckets)
      .filter((bucket) => bucket.totals.totalTokens > 0)
      .map((bucket) => [new Date(bucket.timestampMs).toISOString(), bucket.totals.totalTokens])
      .toSorted((left, right) => String(left[0]).localeCompare(String(right[0]))),
  ).toEqual(expected);
});

it("resolves every copy of a long rewrite chain in linear work", () => {
  const length = 5_000;
  const chain = Array.from({ length }, (_, index) =>
    compaction(`c${index}`, index === 0 ? "u1" : `c${index - 1}`, "18T23:30:00.000", {
      ...(index > 0 ? { supersedesEntryId: `c${index - 1}` } : {}),
      timestamp: new Date(Date.parse(at("18T23:30:00.000")) + index * 60_000).toISOString(),
    }),
  );
  const charges = collectCompactionChargeTimes(chain, readEntryTime);
  const lookups = vi.spyOn(Map.prototype, "get");
  const resolved = chain.toReversed().map((record) => charges.chargedAt(record));
  const work = lookups.mock.calls.length;
  lookups.mockRestore();
  expect(new Set(resolved.slice(0, -1))).toEqual(new Set([Date.parse(at("18T23:30:00.000"))]));
  expect(resolved.at(-1)).toBeUndefined();
  expect(work).toBeLessThanOrEqual(6 * length);
});
