#!/usr/bin/env node
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { assess } from "./assess.mjs";
import {
  BASE,
  ARMS,
  remoteOnly,
  locations,
  readJson,
  writeJson,
  makeConfig,
  startGateway,
  invoke,
  command,
} from "./common.mjs";
import { createCaptureProxy } from "./proxy.mjs";
import { promptFor } from "./suite.mjs";

remoteOnly();
assert.equal(
  process.env.KNOWLEDGE_EVAL_ALLOW_PAID,
  "1",
  "Paid phase is parent-controlled and is not authorized by preparing these files.",
);
const block = await readJson(process.argv[2]);
assert(ARMS.includes(block.budget));
const loc = locations(),
  runDirectory = path.join(loc.control, "runs", block.id);
try {
  await fs.access(runDirectory);
  throw new Error("Block already attempted; preserve it and do not retry to improve results.");
} catch (e) {
  if (e.code !== "ENOENT") throw e;
}
await fs.mkdir(runDirectory, { recursive: true, mode: 0o700 });
await writeJson(path.join(runDirectory, "scheduled.json"), block);
let gateway,
  proxy,
  currentTrial = null,
  sampler,
  setupError = null;
const rss = [];
const receipts = [];
const outcomes = new Map();
function emitRow(row) {
  console.log(
    "TASK_ROW " +
      JSON.stringify({
        id: row.id || row.blockId + "-" + row.questionId,
        model: row.model,
        budget: row.budget,
        repetition: row.repetition,
        questionId: row.questionId,
        status: row.runStatus,
        valid: row.validity.validMeasurement,
        correct: row.correctness.pass,
        firstAttemptedTool: row.first_attempted_tool?.name || null,
        firstTool: row.first_tool?.name || null,
        requests: row.requestCount ?? null,
        input: row.accounting.input ?? null,
        cacheRead: row.accounting.cacheRead ?? null,
        cacheWrite: row.accounting.cacheWrite ?? null,
        cacheWrite12h: row.accounting.cacheWrite12h ?? null,
        billedUsageComplete: row.accounting.billedUsageComplete ?? false,
        output: row.accounting.output ?? null,
        costUsd: row.accounting.costUsd,
        costStatus: row.accounting.costStatus,
        artifact: path.join(
          runDirectory,
          (row.id || row.blockId + "-" + row.questionId) + ".result.json",
        ),
      }),
  );
}
async function sample(pid, phase) {
  const all = [];
  async function visit(p) {
    try {
      const status = await fs.readFile("/proc/" + p + "/status", "utf8");
      const kb = Number(status.match(/^VmRSS:\s+(\d+) kB/m)?.[1] || 0);
      all.push({ pid: p, rssBytes: kb * 1024 });
      const children = await fs.readFile("/proc/" + p + "/task/" + p + "/children", "utf8");
      for (const c of children.trim().split(/\s+/).filter(Boolean)) await visit(Number(c));
    } catch {}
  }
  await visit(pid);
  rss.push({
    atMs: Date.now(),
    phase,
    trialId: currentTrial?.id || null,
    rssBytes: all.reduce((n, x) => n + x.rssBytes, 0),
    controllerRssBytes: process.memoryUsage().rss,
    processes: all,
  });
}
async function inventoryFingerprint() {
  const rows = [];
  for (let offset = 0; ;) {
    const page = await invoke(gatewayContext, "knowledge_records", { limit: 100, offset });
    rows.push(...page.records.map((r) => ({ id: r.id, revision: r.revision, hash: r.hash })));
    if (page.nextOffset == null) break;
    offset = page.nextOffset;
  }
  return JSON.stringify(rows.sort((a, b) => a.id.localeCompare(b.id)));
}
let gatewayContext;
async function completeHistory(sessionKey) {
  const pages = [],
    used = new Set();
  let page = await gateway.client.request("chat.history", {
    sessionKey,
    limit: 200,
    maxBytes: 1000000,
  });
  pages.push(page);
  while (page.olderCursor && pages.length < 12) {
    assert(!used.has(page.olderCursor), "History cursor repeated.");
    used.add(page.olderCursor);
    page = await gateway.client.request("chat.history", {
      sessionKey,
      cursor: page.olderCursor,
      limit: 200,
      maxBytes: 1000000,
    });
    pages.unshift(page);
  }
  return {
    messages: pages.flatMap((p) => p.messages || []),
    pages,
    collectionIncomplete: Boolean(page.olderCursor || (page.hasMore && !page.olderCursor)),
  };
}
try {
  const manifest = await readJson(
    path.join(loc.repo, ".openclaw", "tmp", "knowledge-eval-build.json"),
  );
  assert.equal(manifest.baseCommit, BASE);
  assert.equal(manifest.budget, block.budget);
  const seed = await readJson(path.join(loc.control, "seed.json"));
  const questions = await readJson(path.join(loc.control, "questions.json"));
  const oracles = await readJson(path.join(loc.control, "oracle.private.json"));
  const pricing = process.env.KNOWLEDGE_EVAL_PRICES
    ? await readJson(process.env.KNOWLEDGE_EVAL_PRICES)
    : null;
  const upstream = process.env.KNOWLEDGE_EVAL_UPSTREAM || "https://api.openai.com/v1";
  proxy = await createCaptureProxy({
    repo: loc.repo,
    directory: path.join(runDirectory, "provider"),
    upstream,
    authorizePaid: true,
  });
  gatewayContext = await makeConfig({
    model: block.model,
    writes: false,
    providerUrl: proxy.url,
    runName: block.id,
  });
  const startedAtMs = Date.now();
  let sampling = false,
    runtimeReady = false;
  gateway = await startGateway(gatewayContext, {
    onSpawn: (child) => {
      sampler = setInterval(() => {
        if (!sampling) {
          sampling = true;
          sample(child.pid, !runtimeReady ? "startup" : currentTrial ? "task" : "idle").finally(
            () => {
              sampling = false;
            },
          );
        }
      }, 500);
    },
  });
  runtimeReady = true;
  const startupMs = Date.now() - startedAtMs;
  const before = await invoke(gatewayContext, "knowledge_status", {});
  assert.equal(before.records, seed.recordCount);
  assert.equal(before.writesEnabled, false);
  assert.equal(before.vault, seed.vault);
  const verify = await invoke(gatewayContext, "knowledge_verify", { records: seed.expected });
  assert.equal(verify.failed, 0);
  const initialInventory = await inventoryFingerprint();
  await sample(gateway.child.pid, "settled-idle-after-readiness");
  await writeJson(path.join(runDirectory, "setup.json"), {
    startupMs,
    before,
    verify,
    build: manifest,
    sampleIntervalMs: 500,
    runtime: { id: "openclaw", thinking: "low", fallbacks: [], transport: "sse" },
    pricing: pricing ? { source: pricing.source, checkedAt: pricing.checkedAt } : null,
  });
  for (const [position, qid] of block.questions.entries()) {
    const question = questions.find((x) => x.id === qid),
      oracle = oracles.find((x) => x.id === qid);
    assert(question && oracle);
    const trial = {
      id: block.id + "-" + qid,
      blockId: block.id,
      questionId: qid,
      category: question.category,
      model: block.model,
      budget: block.budget,
      repetition: block.repetition,
      position,
      sessionKey: "agent:main:knowledge-eval:" + randomUUID(),
      runtimeWarmth: position === 0 ? "first-model-task-in-runtime" : "runtime-warm-fresh-session",
    };
    currentTrial = trial;
    await writeJson(path.join(runDirectory, trial.id + ".scheduled.json"), {
      ...trial,
      prompt: promptFor(question),
    });
    const at = Date.now(),
      eventOffset = gateway.events.length;
    let runStatus = "not-started",
      history = { messages: [] },
      terminal,
      runId,
      error;
    try {
      const empty = await gateway.client.request("chat.history", {
        sessionKey: trial.sessionKey,
        limit: 5,
      });
      assert.equal(empty.messages?.length || 0, 0, "Participant session is not fresh.");
      proxy.setTrial({ id: trial.id, model: block.model });
      const started = await gateway.client.request("chat.send", {
        sessionKey: trial.sessionKey,
        message: promptFor(question),
        idempotencyKey: randomUUID(),
        deliver: false,
      });
      runId = started.runId;
      assert.equal(started.status, "started");
      runStatus = "started";
      terminal = await gateway.client.request(
        "agent.wait",
        { runId, timeoutMs: 240000 },
        { timeoutMs: 250000 },
      );
      runStatus = terminal.status;
      if (runStatus !== "ok")
        await gateway.client
          .request("chat.abort", { sessionKey: trial.sessionKey, runId })
          .catch(() => {});
      history = await completeHistory(trial.sessionKey);
    } catch (e) {
      error = { name: e.name, message: e.message };
      runStatus = runStatus === "not-started" ? "setup-error" : "error";
      if (runId)
        await gateway.client
          .request("chat.abort", { sessionKey: trial.sessionKey, runId })
          .catch(() => {});
      history = await completeHistory(trial.sessionKey).catch(() => ({ messages: [] }));
    }
    await proxy.drain();
    const after = await invoke(gatewayContext, "knowledge_status", {});
    const row = assess({
      trial,
      history,
      requests: proxy.recordsFor(trial.id),
      oracle,
      pricing,
      runStatus,
      before,
      after,
    });
    Object.assign(row, {
      startedAt: new Date(at).toISOString(),
      latencyMs: Date.now() - at,
      runId: runId || null,
      terminal: terminal || null,
      harnessError: error || null,
    });
    row.runtime = {
      configured: "openclaw",
      observedHarness: terminal?.result?.meta?.agentMeta?.agentHarnessId || null,
      source:
        "agent.wait result.meta.agentMeta.agentHarnessId when returned; otherwise not observed",
    };
    if (row.runtime.observedHarness && row.runtime.observedHarness !== "openclaw") {
      row.validity.validMeasurement = false;
      row.validity.reasons.push(
        "Observed runtime differs from the pinned embedded OpenClaw runtime.",
      );
    }
    if (initialInventory !== (await inventoryFingerprint())) {
      row.validity.validMeasurement = false;
      row.validity.reasons.push(
        "Knowledge inventory hash/revision changed during read-only trial.",
      );
    }
    const measurements = rss.filter((x) => x.trialId === trial.id);
    row.memory = {
      intervalMs: 500,
      sampleCount: measurements.length,
      peakProcessTreeRssBytes: measurements.length
        ? Math.max(...measurements.map((x) => x.rssBytes))
        : null,
    };
    await writeJson(path.join(runDirectory, trial.id + ".history.json"), history);
    await writeJson(
      path.join(runDirectory, trial.id + ".events.json"),
      gateway.events.slice(eventOffset),
    );
    await writeJson(path.join(runDirectory, trial.id + ".result.json"), row);
    outcomes.set(qid, row);
    emitRow(row);
    receipts.push({
      questionId: qid,
      started: Boolean(runId),
      runStatus,
      valid: row.validity.validMeasurement,
      correct: row.correctness.pass,
    });
    currentTrial = null;
    proxy.setTrial(null);
    if (!row.validity.validMeasurement)
      throw new Error("Qualification failed; do not spend on remaining invalid trials.");
  }
} catch (e) {
  setupError = { name: e.name, message: e.message };
  process.exitCode = 1;
} finally {
  clearInterval(sampler);
  const cleanupErrors = [];
  try {
    await gateway?.stop();
  } catch (e) {
    cleanupErrors.push({ resource: "gateway", message: e.message });
  }
  try {
    await proxy?.close();
  } catch (e) {
    cleanupErrors.push({ resource: "capture-proxy", message: e.message });
  }
  if (cleanupErrors.length) {
    setupError = {
      ...(setupError || {
        name: "CleanupError",
        message:
          "Owned process cleanup failed; parent must stop remaining processes before lease release.",
      }),
      cleanupErrors,
    };
    process.exitCode = 1;
  }
  for (const qid of block.questions)
    if (!outcomes.has(qid)) {
      const skipped = {
        blockId: block.id,
        questionId: qid,
        model: block.model,
        budget: block.budget,
        repetition: block.repetition,
        runStatus: "not-started",
        validity: { validMeasurement: false, reasons: ["Block setup/qualification failure"] },
        correctness: { pass: false },
        accounting: { costUsd: null, costStatus: "unknown", usageComplete: false },
        error: setupError,
      };
      await writeJson(path.join(runDirectory, block.id + "-" + qid + ".result.json"), skipped);
      emitRow(skipped);
    }
  await writeJson(path.join(runDirectory, "rss-samples.json"), rss);
  const summary = {
    block,
    expected: block.questions.length,
    started: receipts.filter((x) => x.started).length,
    completed: receipts.filter((x) => x.runStatus === "ok").length,
    validMeasurements: receipts.filter((x) => x.valid).length,
    taskPass: receipts.filter((x) => x.correct).length,
    setupError,
    receipts,
  };
  await writeJson(path.join(runDirectory, "block-result.json"), summary);
  console.log(
    "END " +
      JSON.stringify({
        phase: "block",
        blockId: block.id,
        ok: !setupError,
        expected: summary.expected,
        started: summary.started,
        valid: summary.validMeasurements,
        taskPass: summary.taskPass,
        artifact: path.join(runDirectory, "block-result.json"),
      }),
  );
}
