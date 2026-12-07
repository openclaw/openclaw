#!/usr/bin/env node
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { priceRequests } from "../knowledge-eval/assess.mjs";
import { invoke } from "../knowledge-eval/common.mjs";
import { createCaptureProxy } from "../knowledge-eval/proxy.mjs";
import { selectTurn, grade } from "./grade.mjs";
import { makePlan } from "./plan.mjs";
import {
  ASSETS,
  CONTEXTS,
  locations,
  verifyBuild,
  configFor,
  owner,
  termination,
  assertAbsent,
  readJson,
  writeJson,
  sha,
} from "./runtime.mjs";

const loc = locations();
assert.equal(
  process.env.KNOWLEDGE_EVAL_ALLOW_PAID,
  "1",
  "Parent must authorize model spend separately.",
);
assert(
  process.argv[2] && path.isAbsolute(process.argv[2]),
  "Usage: run-block.mjs ABSOLUTE_BLOCK_JSON",
);
const block = await readJson(process.argv[2]);
assert.deepEqual(
  block,
  makePlan().blocks.find((b) => b.id === block.id),
  "Explicit block differs from fixed paired plan.",
);
const runDirectory = path.join(loc.control, "runs", block.id);
await assertAbsent(runDirectory);
await fs.mkdir(runDirectory, { recursive: true, mode: 0o700 });
await writeJson(path.join(runDirectory, "scheduled.json"), block);
const resources = owner(path.join(loc.root, "private", block.id));
const removeSignals = termination(() => resources.close());
const rows = [],
  primerRows = [],
  completed = new Set(),
  allRequests = [];
let gateway, ctx, proxy, failure, current, pricing;
const sessionKey = "agent:main:warm-eval:" + randomUUID();
async function historyFor(prompt, runId) {
  const pages = [],
    cursors = new Set();
  let page = await gateway.client.request("chat.history", {
    sessionKey,
    limit: 200,
    maxBytes: 2000000,
    maxChars: 500000,
    toolResultMaxChars: 500000,
    inputRunIds: [runId],
  });
  for (;;) {
    pages.unshift(page);
    if (!page.olderCursor || pages.length >= 12) break;
    assert(!cursors.has(page.olderCursor));
    cursors.add(page.olderCursor);
    page = await gateway.client.request("chat.history", {
      sessionKey,
      cursor: page.olderCursor,
      limit: 200,
      maxBytes: 2000000,
      maxChars: 500000,
      toolResultMaxChars: 500000,
      inputRunIds: [runId],
    });
  }
  const messages = [],
    ids = new Set();
  for (const m of pages.flatMap((p) => p.messages || [])) {
    const id = m.__openclaw?.id;
    if (id && ids.has(id)) continue;
    if (id) ids.add(id);
    messages.push(m);
  }
  const full = {
    messages,
    pages,
    collectionIncomplete: Boolean(page.olderCursor || (page.hasMore && !page.olderCursor)),
  };
  const turn = selectTurn(full, prompt, runId);
  return { full, turn };
}
function emit(row) {
  console.log(
    (row.phase === "primer" ? "PRIMER_ROW " : "TASK_ROW ") +
      JSON.stringify({
        id: row.id,
        blockId: block.id,
        model: block.model,
        budget: block.budget,
        context: block.context,
        repetition: block.repetition,
        taskId: row.taskId,
        phase: row.phase,
        valid: row.validity.validMeasurement,
        correct: row.correctness.pass,
        firstAttemptedTool: row.first_attempted_tool?.name || null,
        firstSuccessfulDomainTool: row.first_successful_domain_tool?.target || null,
        requests: row.requestCount ?? null,
        input: row.accounting.input ?? null,
        cacheRead: row.accounting.cacheRead ?? null,
        output: row.accounting.output ?? null,
        costUsd: row.accounting.costUsd,
        artifact: path.join(runDirectory, row.id + ".result.json"),
      }),
  );
}
async function turn(taskId, prompt, phase, oracle, position) {
  const id = block.id + "-" + taskId,
    trial = { ...block, id, blockId: block.id, taskId, phase, position, sessionKey };
  current = trial;
  await writeJson(path.join(runDirectory, id + ".scheduled.json"), {
    ...trial,
    prompt,
    promptSha256: sha(prompt),
  });
  proxy.setTrial({ id, model: block.model });
  const at = Date.now(),
    eventOffset = gateway.events.length;
  let runId,
    status = "not-started",
    terminal,
    error,
    history = { messages: [], collectionIncomplete: true };
  try {
    const started = await gateway.client.request("chat.send", {
      sessionKey,
      message: prompt,
      idempotencyKey: randomUUID(),
      deliver: false,
    });
    runId = started.runId;
    assert(runId && started.status === "started", "Gateway did not start the exact turn.");
    status = "started";
    terminal = await gateway.client.request(
      "agent.wait",
      { runId, timeoutMs: 240000 },
      { timeoutMs: 250000 },
    );
    status = terminal.status;
    if (status !== "ok")
      await gateway.client.request("chat.abort", { sessionKey, runId }).catch(() => {});
    history = (await historyFor(prompt, runId)).turn;
  } catch (e) {
    error = { name: e.name, message: e.message };
    status = "error";
    if (runId) {
      await gateway.client.request("chat.abort", { sessionKey, runId }).catch(() => {});
      history = await historyFor(prompt, runId)
        .then((x) => x.turn)
        .catch(() => history);
    }
  }
  await proxy.drain();
  const requests = proxy.recordsFor(id);
  allRequests.push(...requests);
  const row = await grade({ trial, history, requests, oracle, pricing, runStatus: status });
  Object.assign(row, {
    runId: runId || null,
    terminal: terminal || null,
    harnessError: error || null,
    latencyMs: Date.now() - at,
    startedAt: new Date(at).toISOString(),
  });
  const observedHarness = terminal?.result?.meta?.agentMeta?.agentHarnessId || null;
  row.runtime = { configured: "openclaw", observedHarness, transport: "sse", codeMode: false };
  if (observedHarness && observedHarness !== "openclaw") {
    row.validity.reasons.push("Observed wrong runtime.");
    row.validity.validMeasurement = false;
  }
  const checked = await invoke(ctx, "knowledge_verify", {
    records: (await readJson(path.join(loc.control, "seed.json"))).expected,
  });
  const state = await invoke(ctx, "knowledge_status", {});
  if (checked.failed || state.records !== 7 || state.writesEnabled !== false) {
    row.validity.reasons.push("Read-only fixture integrity changed.");
    row.validity.validMeasurement = false;
  }
  row.fixtureCheck = { verification: checked, state };
  await writeJson(path.join(runDirectory, id + ".history.json"), history);
  await writeJson(path.join(runDirectory, id + ".events.json"), gateway.events.slice(eventOffset));
  await writeJson(path.join(runDirectory, id + ".result.json"), row);
  (phase === "primer" ? primerRows : rows).push(row);
  if (phase === "task") completed.add(taskId);
  emit(row);
  current = null;
  proxy.setTrial(null);
  assert(
    row.validity.validMeasurement,
    "Qualification failure in " + taskId + "; stop spending rather than forcing the arm.",
  );
}
try {
  const build = await verifyBuild(loc, block.budget);
  const qualification = await readJson(path.join(loc.control, "qualification.json"));
  assert.equal(qualification.ok, true);
  const seed = await readJson(path.join(loc.control, "seed.json"));
  const inputs = await readJson(path.join(ASSETS, "inputs.json"));
  assert.equal(
    seed.inputManifestSha256,
    sha(await fs.readFile(path.join(ASSETS, "inputs.json"))),
    "Seed/assets binding changed.",
  );
  const tasks = await readJson(path.join(ASSETS, "fixtures/chain-local.json")),
    oracle = await readJson(path.join(ASSETS, "fixtures/oracle.json"));
  const chunks = await readJson(path.join(ASSETS, "primers/" + block.context + ".chunks.json"));
  assert.equal(chunks.length, CONTEXTS[block.context].turns);
  assert.equal(sha(chunks.join("")), inputs.primers[block.context].sha256);
  assert.deepEqual(
    tasks.map((t) => t.id),
    block.taskIds,
  );
  assert(
    process.env.KNOWLEDGE_EVAL_PRICES,
    "Parent must supply verified pricing before model spend.",
  );
  pricing = await readJson(process.env.KNOWLEDGE_EVAL_PRICES);
  assert(pricing.source && pricing.checkedAt, "Pricing provenance missing.");
  proxy = await createCaptureProxy({
    repo: loc.repo,
    directory: path.join(runDirectory, "provider"),
    upstream: process.env.KNOWLEDGE_EVAL_UPSTREAM || "https://api.openai.com/v1",
    authorizePaid: true,
    maxRequests: 20,
  });
  resources.setProxy(proxy);
  ctx = await configFor(loc, {
    model: block.model,
    writes: false,
    providerUrl: proxy.url,
    runName: block.id,
  });
  const start = Date.now();
  gateway = await resources.start(ctx, loc);
  await gateway.client.request("sessions.create", {
    key: sessionKey,
    agentId: "main",
    model: "openai/" + block.model,
    agentRuntime: "openclaw",
    fastMode: false,
    thinkingLevel: "low",
    displayName: "Synthetic warm benchmark",
  });
  const empty = await gateway.client.request("chat.history", { sessionKey, limit: 5 });
  assert.equal(empty.messages?.length || 0, 0);
  const before = await invoke(ctx, "knowledge_status", {});
  assert.equal(before.vault, seed.vault);
  assert.equal(before.records, 7);
  assert.equal(before.writesEnabled, false);
  const verified = await invoke(ctx, "knowledge_verify", { records: seed.expected });
  assert.equal(verified.failed, 0);
  await writeJson(path.join(runDirectory, "setup.json"), {
    block,
    sessionKey,
    build,
    before,
    verified,
    startupMs: Date.now() - start,
    fixtureGeneratorSha256: inputs.fixtureGeneratorSha256,
    primer: inputs.primers[block.context],
    reconstruction: inputs.splitProvenance,
  });
  for (const [i, chunk] of chunks.entries())
    await turn("primer-" + (i + 1), chunk, "primer", null, i);
  for (const [i, task] of tasks.entries())
    await turn(task.id, task.prompt, "task", oracle[task.id], i);
} catch (error) {
  failure = { name: error.name, message: error.message, currentTurn: current?.id || null };
  process.exitCode = 1;
} finally {
  if (proxy && current) {
    await proxy.drain().catch(() => {});
    const captured = proxy.recordsFor(current.id);
    for (const request of captured)
      if (!allRequests.some((r) => r.id === request.id)) allRequests.push(request);
  }
  const cleanup = await resources.close();
  removeSignals();
  if (cleanup.errors.length) {
    failure ||= {
      name: "CleanupError",
      message: "Parent must inspect owned groups before lease release.",
    };
    process.exitCode = 1;
  }
  for (const taskId of block.taskIds)
    if (!completed.has(taskId)) {
      const skipped = {
        ...block,
        blockId: block.id,
        id: block.id + "-" + taskId,
        taskId,
        phase: "task",
        runStatus: current?.taskId === taskId ? "unsettled" : "not-started",
        validity: { validMeasurement: false, reasons: [failure?.message || "Missing result"] },
        correctness: { pass: false },
        accounting: { costUsd: null, usageComplete: false },
        error: failure,
      };
      await writeJson(path.join(runDirectory, skipped.id + ".result.json"), skipped);
      emit(skipped);
    }
  const primerIds = new Set(primerRows.map((r) => r.id));
  const taskIds = new Set(rows.map((r) => r.id));
  const accounting = {
    all: priceRequests(allRequests, pricing, block.model),
    primers: priceRequests(
      allRequests.filter((r) => primerIds.has(r.trialId) || r.trialId?.includes("-primer-")),
      pricing,
      block.model,
    ),
    measuredTasks: priceRequests(
      allRequests.filter((r) => taskIds.has(r.trialId) || r.trialId?.includes("-chain-local-")),
      pricing,
      block.model,
    ),
  };
  const summary = {
    block,
    sessionKey,
    ok: !failure,
    failure: failure || null,
    completedPrimers: primerRows.length,
    completedTasks: rows.length,
    correct: rows.filter((r) => r.correctness.pass).length,
    valid: rows.filter((r) => r.validity.validMeasurement).length,
    expectedMeasuredRows: 3,
    accounting,
    cleanup,
    artifacts: runDirectory,
    qualifier:
      "Reconstructed current-main runner; exact recovered fixtures/primer/split, structured mode instead of historical Code Mode.",
  };
  await writeJson(path.join(runDirectory, "block-result.json"), summary);
  console.log(
    "END " +
      JSON.stringify({
        phase: "warm-block",
        blockId: block.id,
        ok: !failure,
        correct: summary.correct,
        valid: summary.valid,
        artifact: path.join(runDirectory, "block-result.json"),
      }),
  );
}
