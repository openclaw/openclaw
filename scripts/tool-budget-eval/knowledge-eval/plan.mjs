#!/usr/bin/env node
import assert from "node:assert/strict";
import path from "node:path";
import { MODELS, ARMS, writeJson } from "./common.mjs";

const repetitions = Number(process.argv[2] || 2);
const output = process.argv[3];
assert(Number.isInteger(repetitions) && repetitions >= 2, "At least two repetitions are required.");
assert(output, "Usage: node plan.mjs REPS OUTPUT_DIRECTORY");
const questions = Array.from({ length: 25 }, (_, i) => "q" + String(i + 1).padStart(2, "0"));
const permutations = [
  [0, 8000, 13000],
  [8000, 13000, 0],
  [13000, 0, 8000],
  [13000, 8000, 0],
  [0, 13000, 8000],
  [8000, 0, 13000],
];
const blocks = [];
for (let rep = 0; rep < repetitions; rep++) {
  for (let modelIndex = 0; modelIndex < MODELS.length; modelIndex++) {
    const model = MODELS[modelIndex];
    const order = permutations[(rep * 2 + modelIndex) % permutations.length];
    const offset = (rep * 7 + modelIndex * 11) % 25;
    let questionOrder = [...questions.slice(offset), ...questions.slice(0, offset)];
    if (rep % 2) questionOrder = questionOrder.toReversed();
    for (const budget of order)
      blocks.push({
        id: model + "-r" + (rep + 1) + "-b" + budget,
        model,
        repetition: rep + 1,
        budget,
        questions: questionOrder,
        runtime: "fresh Gateway per block; first question cold, subsequent questions runtime-warm",
        providerCache: "classify from actual cache-read counters; not inferred from runtime warmth",
      });
  }
}
const plan = {
  schemaVersion: 1,
  models: MODELS,
  arms: ARMS,
  repetitions,
  questionsPerBlock: 25,
  expectedTrials: repetitions * MODELS.length * ARMS.length * questions.length,
  counterbalance:
    "Four distinct budget permutations across the minimum 2x2 model/rep blocks; balanced aggregate position counts differ by at most one. Same question order across arms for each model/rep. Larger reps cycle all six permutations.",
  blocks,
};
await writeJson(path.join(output, "plan.json"), plan);
for (const block of blocks) await writeJson(path.join(output, block.id + ".json"), block);
console.log(
  JSON.stringify({
    plan: path.join(output, "plan.json"),
    expectedTrials: plan.expectedTrials,
    blocks: blocks.length,
  }),
);
