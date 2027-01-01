import { describe, expect, it } from "vitest";
import { withUsageRowAttribution } from "../gateway/server-methods/usage-row-attribution.js";
import type { SessionCostUsageRollupRow } from "./session-cost-usage-cache.kernel.js";
import {
  projectCostUsageSummary,
  projectSessionCostSummaries,
  type UsageCostRollupRowSource,
} from "./session-cost-usage-projection.js";
import {
  USAGE_COST_ROLLUP_VERSION,
  encodeUsageCostRollup,
  type UsageCostRollupEntry,
} from "./session-cost-usage-rollup-codec.js";
import {
  appendSessionUsageRollupContribution,
  createSessionUsageRollupData,
} from "./session-cost-usage-rollup.js";
import { createEmptyCostUsageTotals } from "./session-cost-usage-totals.js";
import type { UsageCostTranscriptFile } from "./session-cost-usage.types.js";

const pricingFingerprint = "synthetic-pricing";
const dayStart = Date.UTC(2026, 8, 18);
const utcDayBucket = { mode: "utc-offset", utcOffsetMinutes: 0 } as const;

function createFile(name: string): UsageCostTranscriptFile & { kind: "jsonl" } {
  return {
    filePath: `/synthetic/${name}.jsonl`,
    sourcePath: `/synthetic/${name}.jsonl.gz`,
    kind: "jsonl",
    size: 100,
    mtimeMs: 1_000,
    device: 1,
    inode: 2,
  };
}

function createRow(
  file: UsageCostTranscriptFile & { kind: "jsonl" },
  contributions: Array<{ timestamp?: number; cost: number; provider?: string; model?: string }>,
  scannedAt = 100,
  version = USAGE_COST_ROLLUP_VERSION,
): SessionCostUsageRollupRow & { blob: Uint8Array } {
  const rollup = createSessionUsageRollupData();
  for (const contribution of contributions) {
    appendSessionUsageRollupContribution(rollup, {
      timestamp: contribution.timestamp,
      provider: contribution.provider,
      model: contribution.model,
      role: "assistant",
      toolNames: [],
      toolResultCounts: { total: 0, errors: 0 },
      usageTotals: {
        ...createEmptyCostUsageTotals(),
        input: 1,
        totalTokens: 1,
        inputCost: contribution.cost,
        totalCost: contribution.cost,
      },
    });
  }
  const entry: UsageCostRollupEntry = {
    version,
    pricingFingerprint,
    checkpoint: {
      kind: "jsonl",
      parsedOffset: file.size,
      observedSize: file.size,
      observedMtimeMs: file.mtimeMs,
      device: file.device ?? 0,
      inode: file.inode ?? 0,
      anchorHash: "synthetic-anchor",
    },
    scannedAt,
    parsedRecords: contributions.length,
    countedRecords: contributions.filter((contribution) => contribution.timestamp !== undefined)
      .length,
    rollup,
  };
  return { key: file.filePath, ...encodeUsageCostRollup(entry), updatedAt: scannedAt + 10_000 };
}

function createSource(
  rows: Array<SessionCostUsageRollupRow & { blob?: Uint8Array }>,
  files: ReadonlyArray<UsageCostTranscriptFile | undefined>,
): UsageCostRollupRowSource {
  const byPath = new Map(rows.map((row) => [row.key, row]));
  const requestedPaths = new Set(files.flatMap((file) => (file ? [file.filePath] : [])));
  return {
    readRow: (filePath) => byPath.get(filePath),
    readBody: (row) => byPath.get(row.key)?.blob ?? null,
    onInvalidBody: () => {},
    remainingRows: rows.filter((row) => !requestedPaths.has(row.key)),
  };
}

describe("usage cache projections", () => {
  it("loads the pre-comparison version 13 history with the same ordinary model rows", async () => {
    const file = createFile("before-comparison");
    const row = {
      key: file.filePath,
      valueJson:
        '{"version":13,"pricingFingerprint":"synthetic-pricing","checkpoint":{"kind":"jsonl","parsedOffset":100,"observedSize":100,"observedMtimeMs":1000,"device":1,"inode":2,"anchorHash":"synthetic-anchor"},"scannedAt":100,"parsedRecords":3,"countedRecords":3,"format":1,"body":{"encoding":"zstd","bytes":2554,"storedBytes":437,"utf16Length":2554,"sha256":"a6d6cc3693741a9254eea0f80bbed0458ec6cad3dadde8a10c1c0fd1d8f78f27"}}',
      blob: Buffer.from(
        "KLUv/WD6CF0NABaTOSJAbaoDPrnRBCnIErpEyvhCFICQgYzJtLw+HqMdYlQUxQUBMQAvAC4A7fEqDNWxDO0WEZjShTYstW5Oy705ivSWD9ic6u0v6eeccxJIkUAKAeRLOrc6llT4Ek6yLtxuO6cUt9sNVXNjVlFZ3iDpUK6iDIpZ3808BUyjZKUPHrC22JCgeRUG2JgDCzfpbPB4qllf65vGlLtuDh8WOqB8+plct54elTWHjY8vyvbdNBLS2e02x41RO3M2zmEK5c1EiJXrAafWOoQAkCRJkoCDzJwn/UmGUO/msLaxoa4v6RELaivHaI4tTajhITIBUTAkUtC4ZoCiqSqNHRJIFB0EYwwyxghrQsSMaAQTTjg5aTeFVWInsvHvQsATggTIjJAEWXqUJkTJ7/x32n2y0IsG1ytCeS4Ydit6OkTNjb/vVpz/q07KcfSGZDERowEU6yq8FURrhqKoCBttsKa8FcforBi+VWqxUGMaKRlJA4pBKHIuFnJPGsA/iD7/mZ53vmiLwHtlPNCHpt76tcOdNgf8puzcvXixf9jVUb5ObnIBeE3snbCkRz/Pmyo=",
        "base64",
      ),
      updatedAt: 10_100,
    };
    const result = await projectSessionCostSummaries({
      ...createSource([row], [file]),
      files: [file],
      sessions: [{ sessionFile: file.filePath }],
      pricingFingerprint,
      dayBucket: utcDayBucket,
      modelMode: "search",
    });
    expect(result.cacheStatus.status).toBe("fresh");
    const summary = result.summaries[0];
    const published = withUsageRowAttribution({ key: "before-comparison", usage: summary ?? null });
    expect(published).toMatchObject({
      modelProvider: "cloud",
      model: "unknown",
      usage: {
        totalTokens: 190,
        modelUsage: [
          { provider: "cloud", model: "unknown", count: 2, totals: { totalTokens: 100 } },
          { provider: "local", model: "Atlas", count: 1, totals: { totalTokens: 90 } },
        ],
      },
    });
    const zeroTotals = {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      totalCost: 0,
      inputCost: 0,
      outputCost: 0,
      cacheReadCost: 0,
      cacheWriteCost: 0,
      missingCostEntries: 0,
      cacheUnmeasuredInput: 0,
    };
    expect(published.usage?.modelUsage).toEqual([
      {
        provider: "cloud",
        model: "unknown",
        count: 2,
        totals: { ...zeroTotals, input: 100, totalTokens: 100 },
      },
      {
        provider: "local",
        model: "Atlas",
        count: 1,
        totals: { ...zeroTotals, input: 90, totalTokens: 90 },
      },
    ]);
    expect(published.usage?.dailyModelUsage).toEqual([
      { date: "2026-09-18", provider: "cloud", model: "unknown", tokens: 100, cost: 0, count: 2 },
      { date: "2026-09-18", provider: "local", model: "Atlas", tokens: 90, cost: 0, count: 1 },
    ]);
  });

  it.each(["model", "provider"] as const)(
    "keeps the first %s label per packed month",
    async (axis) => {
      const file = createFile("monthly");
      const pair = axis === "model" ? { provider: "cloud" } : { model: "Atlas" };
      const row = createRow(file, [
        { ...pair, timestamp: Date.UTC(2026, 0, 31, 23, 30), cost: 1 },
        { ...pair, [axis]: "unknown", timestamp: Date.UTC(2026, 0, 31, 23, 45), cost: 2 },
        { ...pair, [axis]: "unknown", timestamp: Date.UTC(2026, 1, 1), cost: 4 },
      ]);
      const result = await projectSessionCostSummaries({
        ...createSource([row], [file]),
        files: [file],
        sessions: [{ sessionFile: file.filePath }],
        pricingFingerprint,
        dayBucket: { mode: "utc-offset", utcOffsetMinutes: 120 },
        modelMode: "monthly",
      });
      expect(
        result.summaries[0]?.modelUsage?.map((entry) => [
          entry[axis],
          entry.count,
          entry.totals.totalCost,
        ]),
      ).toEqual([
        [undefined, 2, 3],
        ["unknown", 1, 4],
      ]);
      expect(result.summaries[0]?.dailyModelUsage).toMatchObject([
        { date: "2026-02-01", [axis]: "unknown", count: 3, cost: 7 },
      ]);
    },
  );
  it.each(["missing", "truncated"])(
    "repairs %s bodies despite partition budget deferral",
    async (mode) => {
      const file = createFile("corrupt-deferred");
      const row = createRow(file, [{ timestamp: dayStart, cost: 1 }]);
      const invalid: string[] = [];
      const result = await projectSessionCostSummaries({
        ...createSource(
          [{ ...row, bodyBytes: mode === "missing" ? 0 : row.blob.byteLength - 1 }],
          [file],
        ),
        deferredPaths: new Set([row.key]),
        onInvalidBody: (key) => invalid.push(key),
        files: [file],
        sessions: [{ sessionFile: file.filePath }],
        pricingFingerprint,
      });
      expect(result).toMatchObject({
        summaries: [null],
        staleSessionFiles: [file.sourcePath],
        cacheStatus: { staleFiles: 1 },
      });
      expect(invalid).toEqual([row.key]);
    },
  );

  it.each([false, true])(
    "refreshes a budget-deferred aggregate only when stale=%s",
    async (stale) => {
      const file = createFile("deferred");
      const row = createRow(file, [{ timestamp: dayStart, cost: 1 }]);
      const result = await projectCostUsageSummary({
        ...createSource([row], [file]),
        readEntry: async () => null,
        files: [stale ? { ...file, size: file.size + 1, mtimeMs: file.mtimeMs + 1 } : file],
        pricingFingerprint,
        startMs: dayStart,
        endMs: dayStart + 86_400_000 - 1,
        dayBucket: utcDayBucket,
      });
      expect(result.cacheStatus).toMatchObject({
        status: stale ? "stale" : "partial",
        cachedFiles: 0,
        pendingFiles: 1,
        staleFiles: stale ? 1 : 0,
      });
      expect(result.totals.totalTokens).toBe(0);
    },
  );

  it("requests a refresh for rollups computed before pricing availability was preserved", async () => {
    const file = createFile("old-pricing");
    const rows = [createRow(file, [{ timestamp: dayStart, cost: 0 }], 100, 5)];
    const result = await projectSessionCostSummaries({
      ...createSource(rows, [file]),
      sessions: [{ sessionId: "old-pricing", sessionFile: file.filePath }],
      files: [file],
      pricingFingerprint,
      dayBucket: utcDayBucket,
    });
    expect(result.summaries).toEqual([null]);
    expect(result.staleSessionFiles).toEqual([file.sourcePath]);
    expect(result.cacheStatus.cachedFiles).toBe(0);
  });

  it("preserves file-major and timestamp-major addition, including duplicate files", async () => {
    const largeFile = createFile("large");
    const smallFile = createFile("small");
    const orphanFile = createFile("orphan");
    const files = [largeFile, smallFile, smallFile];
    const rows = [
      createRow(smallFile, [
        { timestamp: dayStart + 1, cost: 1 },
        { timestamp: dayStart + 2, cost: 1 },
      ]),
      createRow(orphanFile, [{ timestamp: dayStart, cost: 999 }], 900),
      createRow(largeFile, [
        { timestamp: dayStart + 3, cost: 1 },
        { timestamp: dayStart, cost: 1e16 },
      ]),
      { key: "broken-orphan", valueJson: "{", updatedAt: 99_999 },
    ];
    const result = await projectCostUsageSummary({
      ...createSource(rows, files),
      files,
      pricingFingerprint,
      startMs: dayStart,
      endMs: dayStart + 3,
      dayBucket: utcDayBucket,
    });

    expect(result.totals).toMatchObject({ totalTokens: 6, totalCost: 1e16, inputCost: 1e16 });
    expect(result.daily).toMatchObject([
      { date: "2026-09-18", totalTokens: 6, totalCost: 1e16, inputCost: 1e16 },
    ]);
    expect(result.cacheStatus).toEqual({
      status: "fresh",
      cachedFiles: 3,
      pendingFiles: 0,
      staleFiles: 0,
      refreshedAt: 900,
    });
  });

  it("keeps fractional boundary costs and zero-filled calendar days without unrelated history", async () => {
    const file = createFile("fractional");
    const startMs = dayStart + 12 * 60 * 60 * 1_000;
    const endMs = Date.UTC(2026, 8, 21, 11, 59, 59, 999);
    const rows = [
      createRow(file, [
        { timestamp: endMs, cost: 0.2 },
        { timestamp: endMs + 1, cost: 1_000 },
        { timestamp: startMs - 1, cost: 100 },
        { timestamp: startMs, cost: 0.1 },
        { cost: 500 },
      ]),
    ];
    const result = await projectCostUsageSummary({
      ...createSource(rows, [file]),
      files: [file],
      pricingFingerprint,
      startMs,
      endMs,
      dayBucket: { mode: "utc-offset", utcOffsetMinutes: 12 * 60 },
    });

    expect(result.days).toBe(3);
    expect(result.totals).toMatchObject({ totalTokens: 2, totalCost: 0.30000000000000004 });
    expect(result.daily).toMatchObject([
      { date: "2026-09-19", totalTokens: 1, totalCost: 0.1 },
      { date: "2026-09-20", totalTokens: 0, totalCost: 0 },
      { date: "2026-09-21", totalTokens: 1, totalCost: 0.2 },
    ]);
  });

  it("keeps committed totals and freshness for duplicate canonical files", async () => {
    const file = createFile("selected");
    const rows = [createRow(file, [{ timestamp: dayStart, cost: 0.5 }, { cost: 0.25 }], 300)];
    const sessions = [
      { sessionId: "first", sessionFile: "first-archive-alias" },
      { sessionId: "stale", sessionFile: "stale-archive-alias" },
      { sessionId: "second", sessionFile: "second-archive-alias" },
      { sessionId: "missing", sessionFile: "missing-transcript" },
      { sessionId: "missing-again", sessionFile: "missing-transcript" },
    ];
    const files = [file, { ...file, size: file.size + 1 }, file, undefined, undefined];
    for (const [range, expectedCost] of [
      [{}, 0.75],
      [{ startMs: dayStart, endMs: dayStart }, 0.5],
      [{ startMs: dayStart + 1, endMs: dayStart + 1 }, 0],
    ] as const) {
      const result = await projectSessionCostSummaries({
        ...createSource(rows, files),
        ...range,
        sessions,
        files,
        pricingFingerprint,
        dayBucket: utcDayBucket,
      });

      expect(result.summaries).toMatchObject([
        { sessionId: "first", sessionFile: "first-archive-alias", totalCost: expectedCost },
        {
          sessionId: "stale",
          totalCost: expectedCost,
          computedAt: 300,
          refreshing: false,
          staleSince: file.mtimeMs,
        },
        { sessionId: "second", sessionFile: "second-archive-alias", totalCost: expectedCost },
        null,
        null,
      ]);
      expect(result.summaries[0]).not.toBe(result.summaries[2]);
      expect(result.summaries[0]?.dailyBreakdown).not.toBe(result.summaries[2]?.dailyBreakdown);
      expect(result.staleSessionFiles).toEqual([file.sourcePath, "missing-transcript"]);
      expect(result.cacheStatus).toEqual({
        status: "partial",
        cachedFiles: 3,
        pendingFiles: 2,
        staleFiles: 2,
        refreshedAt: 300,
      });
    }
    const fresh = await projectSessionCostSummaries({
      ...createSource(rows, [file]),
      sessions: [{ sessionFile: "fresh-archive-alias" }],
      files: [file],
      pricingFingerprint,
      dayBucket: utcDayBucket,
    });
    expect(fresh.cacheStatus.status).toBe("fresh");
  });
});
