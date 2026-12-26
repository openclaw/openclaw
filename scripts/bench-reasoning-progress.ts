// Run with pnpm exec tsx scripts/bench-reasoning-progress.ts on each revision.
import { performance } from "node:perf_hooks";
import {
  createReasoningProgressAccumulator,
  formatReasoningProgressDisplayLine,
} from "../src/channels/progress-draft-status-text.js";

const chunks = [
  "Looking",
  " for",
  " the",
  " next",
  " useful",
  " result",
  " and",
  " checking",
  " again.",
  "\nNow",
];

function run(count: number, snapshot: boolean) {
  const progress = createReasoningProgressAccumulator();
  const format = progress.format ?? formatReasoningProgressDisplayLine;
  let raw = "";
  let preview = "";
  const start = performance.now();
  for (let i = 0; i < count; i++) {
    const chunk = chunks[i % chunks.length]!;
    raw += chunk;
    preview = format(progress.merge(snapshot ? raw : chunk, { snapshot }), 100);
  }
  return { ms: performance.now() - start, preview };
}

for (const snapshot of [false, true]) {
  run(300, snapshot);
  for (const count of [1000, 2000, 4000]) {
    const { ms, preview } = run(count, snapshot);
    console.log(JSON.stringify({ snapshot, count, ms, preview }));
  }
}
