import { createHash } from "node:crypto";
import { calculateUsageCost } from "@openclaw/llm-core";
import { expect, it } from "vitest";
import { mergeModelCost } from "../config/model-cost.js";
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

const scan = (
  json: string[],
  resolveCosts: Parameters<typeof scanMemoryUsageCostRollup>[0]["resolveCosts"] = async (pairs) =>
    pairs.map(() => undefined),
) =>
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
    resolveCosts,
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

it("keeps tokens for missing cache-write rates, explicit zeros and mixed pricing coverage", async () => {
  const usd = {
    input: 0.8,
    output: 3.1,
    cacheRead: 0.05,
    cacheWrite: 0,
    unpriced: ["cacheWrite" as const],
  };
  const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const knownZero = mergeModelCost(usd, zero)!;
  expect(knownZero).toEqual(zero);
  const tokens = { input: 1_000_000, output: 100_000, cacheRead: 100_000, cacheWrite: 0 };
  const writes = { ...tokens, cacheWrite: 500 };
  const charged = calculateUsageCost(tokens, usd);
  expect(charged.total).toBeCloseTo(1.115);
  expect(calculateUsageCost({ input: 1_000_000 }, usd)).toEqual({
    input: 0.8,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total: 0.8,
  });
  // A request below the first tier still uses that tier's rates, never the base rates.
  const tier = { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, range: [2_000_000] as [number] };
  // SAFETY: config accepts tiers without base rates; the cost type requires both.
  const tierOnly = { tieredPricing: [tier] } as Parameters<typeof mergeModelCost>[1];
  const tiered = calculateUsageCost(writes, mergeModelCost(usd, tierOnly)!);
  expect(tiered.total).toBeCloseTo(1.502, 6);
  expect(tiered.status).toBeUndefined();
  const missing = calculateUsageCost(writes, usd);
  expect(missing.status).toBe("partial");
  expect(missing.total).toBeCloseTo(charged.total);
  const writeOnly = { input: 0, output: 0, cacheRead: 0, cacheWrite: 500 };
  const writeOnlyCost = calculateUsageCost(writeOnly, usd);
  expect(writeOnlyCost).toMatchObject({ total: 0, status: "unavailable" });
  const publishedZeroWrite = { ...usd, unpriced: undefined };
  expect(calculateUsageCost(writes, publishedZeroWrite).total).toBeCloseTo(charged.total);
  const explicit = calculateUsageCost(writes, knownZero);
  expect(explicit.total).toBe(0);
  expect(explicit.status).toBeUndefined();
  const outside = calculateUsageCost(tokens, {
    ...zero,
    unpriced: ["input", "output", "cacheRead", "cacheWrite"],
  });
  const rows = [
    { usage: tokens, cost: charged },
    { usage: writes, cost: missing },
    { usage: writeOnly, cost: writeOnlyCost },
    { usage: tokens, cost: outside },
    { usage: writes, cost: { ...explicit, totalOrigin: "provider-billed" } },
  ];
  const result = await scan(
    rows.map(({ usage, cost }) =>
      JSON.stringify({
        type: "message",
        timestamp: "2026-10-18T12:00:00.000Z",
        message: {
          role: "assistant",
          provider: "minimax",
          model: "MiniMax-M4",
          usage: { ...usage, cost },
        },
      }),
    ),
    // An ID-only global price must not retroactively price an unknown write or foreign route.
    async (pairs) => pairs.map(() => ({ ...zero, input: 99 })),
  );
  const totals = Object.values(result.rollup.buckets)[0]!.totals;
  expect(totals).toMatchObject({
    totalTokens: 4_801_500,
    cacheWrite: 1_500,
    missingCostEntries: 3,
    missingCostByModel: { "minimax/MiniMax-M4": 2, "minimax/unknown": 1 },
  });
  // The mixed call contributes both its known subtotal and a missing-price entry.
  expect(totals.totalCost).toBeCloseTo(2 * charged.total);
  expect(totals.inputCost).toBeCloseTo(2 * charged.input);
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
