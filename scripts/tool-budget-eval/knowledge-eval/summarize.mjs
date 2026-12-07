#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { readJson, writeJson } from "./common.mjs";

const [planPath, control, output] = process.argv.slice(2);
assert(planPath && control && output, "Usage: summarize.mjs PLAN_JSON CONTROLLER_DIR OUTPUT_JSON");
const plan = await readJson(planPath),
  rows = [],
  missing = [],
  duplicates = [];
for (const block of plan.blocks)
  for (const questionId of block.questions) {
    const id = block.id + "-" + questionId;
    try {
      const row = await readJson(path.join(control, "runs", block.id, id + ".result.json"));
      if (rows.some((x) => x.id === id)) duplicates.push(id);
      rows.push({ ...row, id });
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
      missing.push(id);
      rows.push({
        id,
        blockId: block.id,
        questionId,
        model: block.model,
        budget: block.budget,
        repetition: block.repetition,
        runStatus: "not-recorded",
        validity: { validMeasurement: false, reasons: ["Scheduled trial has no result"] },
        correctness: { pass: false },
        accounting: { costUsd: null, costStatus: "unknown", usageComplete: false },
      });
    }
  }
const median = (values) => {
  const nums = values.filter(Number.isFinite).sort((a, b) => a - b),
    n = nums.length;
  return n ? (n % 2 ? nums[(n - 1) / 2] : (nums[n / 2 - 1] + nums[n / 2]) / 2) : null;
};
const groups = [];
for (const model of plan.models)
  for (const budget of plan.arms) {
    const all = rows.filter((r) => r.model === model && r.budget === budget);
    const valid = all.filter((r) => r.validity.validMeasurement);
    const priced = all.filter((r) => Number.isFinite(r.accounting.costUsd));
    const partlyPriced = all
      .map((r) => r.accounting.knownCostUsd ?? r.accounting.costUsd)
      .filter(Number.isFinite);
    groups.push({
      model,
      budget,
      expected: all.length,
      started: all.filter((r) => r.runId).length,
      completed: all.filter((r) => r.runStatus === "ok").length,
      validMeasurements: valid.length,
      taskPass: all.filter((r) => r.correctness.pass).length,
      validTaskPass: valid.filter((r) => r.correctness.pass).length,
      rightToolFirst: valid.filter((r) => r.right_tool_first?.pass).length,
      invalid: all
        .filter((r) => !r.validity.validMeasurement)
        .map((r) => ({ id: r.id, reasons: r.validity.reasons })),
      mediansOverValidIncludingWrongAnswers: {
        requests: median(valid.map((r) => r.requestCount)),
        inputTokens: median(valid.map((r) => r.accounting.input)),
        cacheReadTokens: median(valid.map((r) => r.accounting.cacheRead)),
        cacheWriteTokens: valid.every((r) => Number.isFinite(r.accounting.cacheWrite))
          ? median(valid.map((r) => r.accounting.cacheWrite))
          : null,
        cacheWrite12hTokens: valid.every((r) => Number.isFinite(r.accounting.cacheWrite12h))
          ? median(valid.map((r) => r.accounting.cacheWrite12h))
          : null,
        outputTokens: median(valid.map((r) => r.accounting.output)),
        latencyMs: median(valid.map((r) => r.latencyMs)),
        costUsd: valid.every((r) => Number.isFinite(r.accounting.costUsd))
          ? median(valid.map((r) => r.accounting.costUsd))
          : null,
      },
      measuredCostLowerBoundUsd: partlyPriced.length
        ? partlyPriced.reduce((sum, value) => sum + value, 0)
        : null,
      totalCostUsd:
        priced.length === all.length
          ? priced.reduce((sum, r) => sum + r.accounting.costUsd, 0)
          : null,
      unknownCostTrials: all.length - priced.length,
      incompleteBillingUsageTrials: all.filter((r) => r.accounting.billedUsageComplete !== true)
        .length,
    });
  }
await writeJson(output, {
  schemaVersion: 1,
  expectedTrials: plan.expectedTrials,
  collected: rows.length - missing.length,
  missing,
  duplicates,
  groups,
  validity: duplicates.length || missing.length ? "incomplete" : "collected",
  interpretation:
    "Exploratory sample. Do not infer adoption/cheapest arm until qualification, accounting, paired correctness and honest-unknown cases are reviewed. Missing price is unknown, not zero. API list pricing is an estimate, not invoice spend.",
  trials: rows,
});
console.log(
  JSON.stringify({
    output,
    expectedTrials: plan.expectedTrials,
    missing: missing.length,
    duplicates: duplicates.length,
  }),
);
