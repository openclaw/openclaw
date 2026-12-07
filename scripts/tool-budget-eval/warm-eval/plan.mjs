#!/usr/bin/env node
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { BASE, MODELS, ARMS, writeJson } from "../knowledge-eval/common.mjs";
export function makePlan() {
  const taskIds = [
    "chain-local-1-merlin-review",
    "chain-local-2-petrel-review",
    "chain-local-3-kestrel-review",
  ];
  const blocks = [];
  for (let repetition = 1; repetition <= 2; repetition++)
    for (const [mi, model] of MODELS.entries())
      for (const [ci, context] of ["warm59", "warm146"].entries()) {
        const offset = (repetition - 1 + mi + ci) % ARMS.length;
        for (let j = 0; j < ARMS.length; j++) {
          const budget = ARMS[(offset + j) % ARMS.length];
          blocks.push({
            id: model + "-" + context + "-r" + repetition + "-b" + budget,
            baseCommit: BASE,
            model,
            context,
            repetition,
            budget,
            taskIds,
            primerTurns: context === "warm59" ? 3 : 7,
            runtime: "openclaw",
            thinking: "low",
            codeMode: false,
            toolSearch: "tools",
            oneSessionForWholeBlock: true,
          });
        }
      }
  return {
    baseCommit: BASE,
    models: MODELS,
    arms: ARMS,
    contexts: ["warm59", "warm146"],
    repetitions: 2,
    measuredTasksPerBlock: 3,
    expectedBlocks: 24,
    expectedMeasuredRows: 72,
    expectedPrimerTurns: 120,
    order: "deterministic rotated budget order; task order fixed within each session",
    blocks,
  };
}
export async function writePlan(directory) {
  assert(path.isAbsolute(directory), "Provide an absolute plan directory.");
  const plan = makePlan();
  for (const block of plan.blocks) await writeJson(path.join(directory, block.id + ".json"), block);
  await writeJson(path.join(directory, "plan.json"), plan);
  return plan;
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const directory =
    process.argv[2] ||
    (process.env.WARM_EVAL_ROOT && path.join(process.env.WARM_EVAL_ROOT, "controller/plan"));
  assert(directory, "Usage: plan.mjs ABSOLUTE_PLAN_DIRECTORY, or set WARM_EVAL_ROOT.");
  const plan = await writePlan(path.resolve(directory));
  console.log(
    "END " +
      JSON.stringify({
        phase: "plan",
        ok: true,
        blocks: plan.expectedBlocks,
        measuredRows: plan.expectedMeasuredRows,
        primerTurns: plan.expectedPrimerTurns,
        plan: path.join(directory, "plan.json"),
      }),
  );
}
