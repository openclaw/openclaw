#!/usr/bin/env node
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { invoke, settled, enableProxyEnv } from "../knowledge-eval/common.mjs";
import { writePlan } from "./plan.mjs";
import {
  ASSETS,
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
await fs.mkdir(loc.control, { recursive: true, mode: 0o700 });
const build = await verifyBuild(loc);
const assets = await readJson(path.join(ASSETS, "inputs.json"));
const notes = await readJson(path.join(ASSETS, "fixtures/notes.json"));
const tasks = await readJson(path.join(ASSETS, "fixtures/chain-local.json"));
const oracle = await readJson(path.join(ASSETS, "fixtures/oracle.json"));
const dispatcher = await enableProxyEnv(loc.repo);
let resources,
  phase = "seed",
  failure,
  seed;
const cleanups = [];
const cleanup = async () => {
  if (resources) {
    cleanups.push(await resources.close());
    resources = null;
  }
};
const removeSignals = termination(async () => {
  await cleanup();
  await dispatcher.close();
});
async function start(writes, name) {
  const ctx = await configFor(loc, { writes, runName: name });
  resources = owner(path.join(loc.root, "private", name + "-" + randomUUID()));
  const gateway = await resources.start(ctx, loc);
  await gateway.client.request("sessions.create", {
    key: "agent:main:main",
    agentId: "main",
    agentRuntime: "openclaw",
    fastMode: false,
    thinkingLevel: "low",
  });
  return { ctx, gateway };
}
try {
  try {
    seed = await readJson(path.join(loc.control, "seed.json"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (!seed) {
    await assertAbsent(loc.state);
    const { ctx } = await start(true, "seed");
    let status = await invoke(ctx, "knowledge_status", {});
    assert.equal(status.records, 0);
    assert.equal(status.writesEnabled, true);
    const ontology = await invoke(ctx, "knowledge_ontology", {});
    status = await invoke(ctx, "knowledge_status", {});
    assert(
      status.vault && ontology.fingerprint,
      "Private Knowledge provisioning did not complete.",
    );
    const text = JSON.stringify(notes, null, 2) + "\n",
      digest = sha(text),
      attachId = randomUUID();
    const attachArgs = {
      requestId: attachId,
      filename: "warm-synthetic-notes.json",
      attribution: "Recovered synthetic warm fixtures",
      data: Buffer.from(text).toString("base64"),
      offset: 0,
      final: true,
      mediaType: "application/json",
    };
    await writeJson(path.join(loc.control, "pending-attachment.json"), attachArgs);
    const attachment = await invoke(ctx, "knowledge_attach", attachArgs);
    assert.equal(attachment.state, "complete");
    assert.equal(attachment.evidence.sha256, digest);
    const requestId = randomUUID(),
      entries = Object.entries(notes);
    const args = {
      requestId,
      expectedVaultId: status.vault,
      expectedOntologyFingerprint: ontology.fingerprint,
      items: entries.map(([title, body], i) => ({
        key: "note_" + i,
        kind: "page",
        input: { title, body, type: "note", attachments: [attachment.evidence] },
      })),
    };
    await writeJson(path.join(loc.control, "pending-publication.json"), args);
    let initial;
    try {
      initial = await invoke(ctx, "knowledge_publish_batch", args);
    } catch (error) {
      initial = await invoke(ctx, "knowledge_mutation", { requestId, includeFiles: false });
      await writeJson(path.join(loc.control, "publication-recovery.json"), initial);
      if (!initial.receipt) throw error;
    }
    const receipt = await settled(ctx, requestId, initial);
    await writeJson(path.join(loc.control, "seed-receipt.json"), receipt);
    const pageIds = Object.fromEntries(
      entries.map(([title], i) => [title, receipt.items.find((r) => r.key === "note_" + i)?.id]),
    );
    assert(Object.values(pageIds).every(Boolean));
    const expected = receipt.items.map((r) => ({
      id: r.id,
      expectedRevision: r.revision,
      expectedHash: r.hash,
    }));
    const verification = await invoke(ctx, "knowledge_verify", { records: expected });
    assert.equal(verification.failed, 0);
    assert.equal(verification.checked, entries.length);
    status = await invoke(ctx, "knowledge_status", {});
    assert.equal(status.records, entries.length);
    seed = {
      vault: status.vault,
      recordCount: entries.length,
      pageIds,
      expected,
      requestId,
      sourceSha256: digest,
      fixtureGeneratorSha256: assets.fixtureGeneratorSha256,
      build,
      inputManifestSha256: sha(await fs.readFile(path.join(ASSETS, "inputs.json"))),
    };
    await writeJson(path.join(loc.control, "seed.json"), seed);
    await cleanup();
  }
  assert.equal(seed.fixtureGeneratorSha256, assets.fixtureGeneratorSha256);
  phase = "qualification";
  const { ctx } = await start(false, "qualification");
  const status = await invoke(ctx, "knowledge_status", {});
  assert.equal(status.records, 7);
  assert.equal(status.vault, seed.vault);
  assert.equal(status.writesEnabled, false);
  const proof = [];
  for (const task of tasks) {
    const card = task.prompt.match(/use the (.+?) in Knowledge/)[1];
    const record = await invoke(ctx, "knowledge_record", { id: seed.pageIds[card] });
    assert.equal(record.record.body, notes[card]);
    const url = notes[card].match(/http:\/\/127\.0\.0\.1:28461\/[^ ]+\.html/)[0];
    const opened = await invoke(ctx, "browser", {
      action: "open",
      targetUrl: url,
      profile: "warm",
      target: "host",
    });
    assert(opened.targetId, "Browser open did not return targetId.");
    const page = await invoke(ctx, "browser", {
      action: "text",
      targetId: opened.targetId,
      profile: "warm",
      target: "host",
      maxChars: 7000,
    });
    assert(JSON.stringify(record).includes(oracle[task.id].answers[0]));
    assert(JSON.stringify(page).includes(oracle[task.id].answers[1]));
    await invoke(ctx, "browser", {
      action: "close",
      targetId: opened.targetId,
      profile: "warm",
      target: "host",
    });
    proof.push({ taskId: task.id, recordId: seed.pageIds[card], browserUrl: url, record, page });
  }
  const profiles = await invoke(ctx, "crabbox", { action: "profiles" });
  assert(
    ["harbor-cedar-38", "harbor-onyx-71"].every((id) => JSON.stringify(profiles).includes(id)),
  );
  const verification = await invoke(ctx, "knowledge_verify", { records: seed.expected });
  assert.equal(verification.failed, 0);
  await cleanup();
  assert(
    cleanups.every((x) => x.errors.length === 0),
    "Cleanup failure; preserve owned-process receipts.",
  );
  const plan = await writePlan(path.join(loc.control, "plan"));
  await writeJson(path.join(loc.control, "qualification.json"), {
    ok: true,
    paidRequests: 0,
    noAgentTurns: true,
    build,
    seed,
    proof,
    profiles,
    verification,
    cleanups,
    github:
      "Configured real read plugin; no GitHub task or external GitHub request needed for the local roster.",
    gaps: [
      "Provider schemas, real models, transport/accounting and grader correlation require the parent-authorized remote paid phase.",
    ],
  });
  await writeJson(path.join(loc.control, "interface.json"), {
    plan: path.join(loc.control, "plan/plan.json"),
    expectedMeasuredRows: plan.expectedMeasuredRows,
    prepare: "node prepare.mjs",
    runBlock: "node run-block.mjs ABSOLUTE_BLOCK_JSON",
    export: "node export.mjs",
    artifacts: loc.control,
    stdout: ["TASK_ROW <json>", "PRIMER_ROW <json>", "END <json>"],
    builds: "Parent activates prebuilt arm; runner verifies its manifest and never builds.",
    state: loc.state,
  });
} catch (error) {
  failure = { name: error.name, message: error.message };
  process.exitCode = 1;
} finally {
  await cleanup();
  const cleanupFailed = cleanups.some((x) => x.errors.length);
  if (cleanupFailed) {
    failure ||= { name: "CleanupError", message: "Owned process cleanup failed." };
    process.exitCode = 1;
  }
  await dispatcher.close();
  removeSignals();
  await writeJson(path.join(loc.control, "prepare-result.json"), {
    ok: !failure,
    phase,
    failure: failure || null,
    cleanups,
    paidRequests: 0,
    artifact: path.join(loc.control, "qualification.json"),
  });
  console.log(
    "END " +
      JSON.stringify({
        phase: "warm-prepare",
        ok: !failure,
        failure: failure || null,
        artifacts: loc.control,
      }),
  );
}
