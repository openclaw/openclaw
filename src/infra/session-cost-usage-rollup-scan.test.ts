import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { scanMemoryUsageCostRollup } from "./session-cost-usage-rollup-scan.js";

const message = (input: number, fields: Record<string, unknown>) => ({
  type: "message",
  timestamp: "2026-10-18T12:00:00.000Z",
  ...fields,
  message: {
    role: "assistant",
    content: [{ type: "toolCall", id: "tool-1", name: "read", arguments: {} }],
    usage: { input, output: 2, totalTokens: input + 2, cost: { total: 1 } },
  },
});

const scan = (json: string[]) =>
  scanMemoryUsageCostRollup({
    file: {
      kind: "sqlite",
      filePath: "synthetic-memory-transcript",
      sourcePath: "synthetic-memory-transcript",
      sessionId: "memory-scan",
      size: json.reduce((bytes, row) => bytes + Buffer.byteLength(row), 0),
      mtimeMs: 1,
      maxSeq: json.length,
      eventCount: json.length,
    },
    events: json.map((eventJson, index) => ({ seq: index + 1, eventJson })),
    pricingFingerprint: "fixture",
    resolveCosts: async (pairs) => pairs.map(() => undefined),
  });

it("accounts for every linked turn while refreshing memory usage", async () => {
  const count = 8;
  const result = await scan(
    Array.from({ length: count }, (_row, index) =>
      JSON.stringify(
        message(7, { id: `a${index}`, parentId: index === 0 ? null : `a${index - 1}` }),
      ),
    ),
  );
  const bucket = Object.values(result.rollup.buckets)[0]!;
  expect(result.parsedRecords).toBe(count);
  expect(result.countedRecords).toBe(count);
  expect(bucket.totals).toMatchObject({
    input: 7 * count,
    output: 2 * count,
    totalTokens: 9 * count,
    totalCost: count,
  });
  expect(bucket.tools).toEqual([{ name: "read", count }]);
});

it("preserves rewind, side append and parentless navigation with canonical byte anchors", async () => {
  const events = [
    message(3, { id: "a", parentId: null }),
    message(5, { id: "b", parentId: "a" }),
    {
      type: "custom",
      id: "side",
      customType: "audit",
      appendMode: "side",
      timestamp: "2026-10-18T12:00:00.000Z",
    },
    { type: "leaf", id: "rewind", parentId: "side", targetId: "a", billsDisplaced: true },
    message(7, { id: "c" }),
  ];
  const tail = message(200, { id: "hidden", parentId: "c", appendMode: "side" });
  const json = [...events, tail].map((event) => JSON.stringify(event, null, 2));
  const result = await scan(json);
  expect(result.parsedRecords).toBe(3);
  expect(Object.values(result.rollup.buckets)[0]!.totals).toMatchObject({
    input: 15,
    output: 6,
    totalCost: 3,
  });
  expect(result.checkpoint).toMatchObject({
    kind: "sqlite",
    maxSeq: 6,
    eventCount: 6,
    visibleLeafId: "c",
    anchorHash: createHash("sha256").update(JSON.stringify(tail)).digest("base64url"),
  });
  const empty = await scan([]);
  expect(empty.parsedRecords).toBe(0);
  expect(empty.checkpoint).toMatchObject({
    maxSeq: 0,
    anchorHash: createHash("sha256").update("").digest("base64url"),
  });
});

it.each([false, true])(
  "counts cost-only replies without inventing token-rate samples (measured zero=%s)",
  async (measuredZero) => {
    const events = [
      { tokens: 1000, cost: 0.2, available: true },
      { tokens: 0, cost: 0.4, available: measuredZero },
    ].map(({ tokens, cost, available }, index) => ({
      type: "message",
      id: `a${index}`,
      parentId: index ? "a0" : null,
      timestamp: "2026-10-18T12:00:00.000Z",
      message: {
        role: "assistant",
        provider: "fixture-provider",
        model: "fixture-model",
        durationMs: 1000,
        content: [{ type: "text", text: "Finished" }],
        usage: {
          input: tokens,
          output: 0,
          totalTokens: tokens,
          usageReport: { state: available ? "available" : "unavailable" },
          cost: { total: cost, status: "complete" },
        },
      },
    }));
    const result = await scan(events.map((entry) => JSON.stringify(entry)));
    const bucket = Object.values(result.rollup.buckets)[0]!;
    expect(bucket.totals.totalCost).toBeCloseTo(0.6);
    expect(bucket.totals.totalTokens).toBe(1000);
    expect(bucket.latency.count).toBe(2);
    expect(bucket.latency.sum).toBe(2000);
    expect(bucket.latency.timedTokens).toBe(1000);
    expect(bucket.latency.timedMs).toBe(measuredZero ? 2000 : 1000);
  },
);
