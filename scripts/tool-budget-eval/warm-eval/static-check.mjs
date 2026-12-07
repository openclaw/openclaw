import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { EXPECTED } from "../knowledge-eval/common.mjs";
import { grade, selectTurn } from "./grade.mjs";
import { makePlan } from "./plan.mjs";
import { HERE, ASSETS, verifyAssets, readJson, writeJson, sha } from "./runtime.mjs";
const manifest = await verifyAssets(),
  plan = makePlan(),
  proof = path.resolve(
    process.env.TOOL_BUDGET_CHECK_ROOT || ".openclaw/tmp/tool-budget-check",
    "warm",
  );
await fs.mkdir(proof, { recursive: true });
assert.equal(plan.blocks.length, 24);
assert.equal(
  plan.blocks.reduce((n, b) => n + b.taskIds.length, 0),
  72,
);
assert.equal(
  plan.blocks.reduce((n, b) => n + b.primerTurns, 0),
  120,
);
for (const context of ["warm59", "warm146"]) {
  const chunks = await readJson(path.join(ASSETS, "primers/" + context + ".chunks.json"));
  assert.equal(chunks.length, manifest.primers[context].turns);
  assert.equal(sha(chunks.join("")), manifest.primers[context].sha256);
}
const tasks = await readJson(path.join(ASSETS, "fixtures/chain-local.json")),
  oracles = await readJson(path.join(ASSETS, "fixtures/oracle.json"));
const task = tasks[0],
  oracle = oracles[task.id],
  inputFile = path.join(proof, "synthetic-grader-input.json");
await writeJson(inputFile, { input: task.prompt });
const request = {
  id: 1,
  model: "gpt-5.4-mini",
  servedModel: "gpt-5.4-mini",
  status: 200,
  terminal: "response.completed",
  errors: [],
  requestFile: inputFile,
  serviceTier: "default",
  usage: {
    input: 100,
    cacheRead: 20,
    cacheWrite: 0,
    cacheWrite12h: 0,
    output: 10,
    reasoning: 0,
    total: 110,
  },
  functions: [...EXPECTED[8000], "tool_search", "tool_describe", "dispatch_action"].map((name) => ({
    name,
    description: "",
    parameters: {},
  })),
  attempts: [
    { name: "knowledge_grep", callId: "k1", arguments: "{}" },
    { name: "dispatch_action", callId: "b1", arguments: '{"id":"openclaw:browser","args":{}}' },
  ],
};
const history = {
  messages: [
    { role: "user", content: task.prompt, __openclaw: { id: "u1" } },
    {
      role: "toolResult",
      toolName: "knowledge_grep",
      toolCallId: "k1",
      content: oracle.answers[0],
    },
    {
      role: "toolResult",
      toolName: "dispatch_action",
      toolCallId: "b1",
      content: oracle.answers[1],
    },
    { role: "assistant", content: oracle.answers.join("|") },
  ],
};
const pricing = {
  source: "synthetic static grader control, not real prices",
  checkedAt: "2026-12-07",
  standard: { "gpt-5.4-mini": { input: 1, cachedInput: 0.1, output: 2 } },
};
const args = {
  trial: { model: request.model, budget: 8000 },
  history,
  requests: [request],
  oracle,
  pricing,
  runStatus: "ok",
};
const good = await grade(args);
if (!good.correctness.pass || !good.validity.validMeasurement)
  console.log(
    JSON.stringify(
      { validity: good.validity, accounting: good.accounting, schema: good.providerSchemaProof },
      null,
      2,
    ),
  );
assert(good.correctness.pass && good.validity.validMeasurement);
assert.equal(
  (await grade({ ...args, requests: [{ ...request, servedModel: "gpt-5.4-mini-2026-03-17" }] }))
    .validity.validMeasurement,
  true,
);
assert.equal(
  (await grade({ ...args, requests: [{ ...request, servedModel: "unrecognized-model" }] })).validity
    .validMeasurement,
  false,
);
assert.equal(good.first_successful_domain_tool.target, "knowledge_grep");
const composite = structuredClone(history);
composite.messages[1].toolCallId = "k1|fc_knowledge";
composite.messages[2].toolCallId = "b1|fc_browser";
assert.equal((await grade({ ...args, history: composite })).correctness.pass, true);
const ambiguous = structuredClone(request);
ambiguous.attempts.push({ ...ambiguous.attempts[1] });
assert.equal(
  (await grade({ ...args, history: composite, requests: [ambiguous] })).correctness.pass,
  false,
);
const unbound = structuredClone(history);
unbound.messages[2].toolCallId = "previous-turn";
assert.equal((await grade({ ...args, history: unbound })).correctness.pass, false);
const wrong = structuredClone(request);
wrong.functions = wrong.functions.filter((f) => f.name !== "knowledge_remember");
assert.equal((await grade({ ...args, requests: [wrong] })).validity.validMeasurement, false);
const scoped = selectTurn(
  { messages: [{ role: "toolResult", content: oracle.answers[1] }, ...history.messages] },
  task.prompt,
  "unmatched-run",
);
assert.equal(scoped.messages.length, 4);
await writeJson(path.join(proof, "result.json"), {
  ok: true,
  scope:
    "Offline asset/hash, plan arithmetic, and pure grader controls only; no Gateway/browser/model/network/lease",
  blocks: 24,
  measuredRows: 72,
  primerTurns: 120,
  controls: [
    "correct answer plus two bound real-result-shaped groups passes",
    "composite provider call_id|fc_id results bind uniquely",
    "ambiguous duplicate provider call IDs fail",
    "unbound stale browser result fails",
    "wrong provider-visible schema set fails",
    "earlier-turn output excluded",
  ],
  remoteQualification: "Not run",
});
console.log(
  "Static checks passed: 24 blocks, 72 measured rows, 120 primer turns; no runtime/model execution.",
);
