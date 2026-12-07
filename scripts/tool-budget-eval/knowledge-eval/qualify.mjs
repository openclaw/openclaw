#!/usr/bin/env node
import assert from "node:assert/strict";
import path from "node:path";
import {
  remoteOnly,
  locations,
  readJson,
  writeJson,
  makeConfig,
  startGateway,
  enableProxyEnv,
  invoke,
} from "./common.mjs";

remoteOnly();
const loc = locations(),
  seed = await readJson(path.join(loc.control, "seed.json"));
const ctx = await makeConfig({ writes: false, runName: "qualification" });
const dispatcher = await enableProxyEnv(loc.repo);
const gateway = await startGateway(ctx),
  proof = [];
async function check(tool, args, verify) {
  const result = await invoke(ctx, tool, args);
  verify(result);
  proof.push({ tool, args, result });
  return result;
}
try {
  await check("knowledge_status", {}, (r) => {
    assert.equal(r.records, 79);
    assert.equal(r.writesEnabled, false);
    assert.equal(r.vault, seed.vault);
  });
  await check("knowledge_grep", { query: "amber heron" }, (r) => {
    assert(r.hits.length > 0);
  });
  const lookup = await check("knowledge_lookup", { query: "Atlas Quay" }, (r) => {
    assert.equal(r.hits.length, 1);
  });
  await check("knowledge_record", { id: lookup.hits[0].id }, (r) => {
    assert((r.record.body || r.record.text).includes("copper-lantern"));
  });
  await check("knowledge_lookup", { query: "Rowan" }, (r) => {
    assert.equal(r.outcome, "ambiguous");
    assert.equal(r.hits.length, 2);
  });
  await check("knowledge_ontology", { view: "definitions", name: "leads" }, (r) => {
    assert.deepEqual(r.definitions[0].fromTypes, ["person"]);
    assert.deepEqual(r.definitions[0].toTypes, ["project"]);
  });
  await check("knowledge_source_check", seed.source, (r) => {
    assert.equal(r.state, "unchanged");
  });
  await check("knowledge_mutation", { requestId: seed.requestId, includeFiles: false }, (r) => {
    assert.equal(r.receipt.state, "published");
  });
  await check("knowledge_record", { id: "absent_record_2027" }, (r) => {
    assert.equal(r.record, null);
  });
  const deniedRequest = "00000000-0000-4000-8000-000000008888";
  let denied;
  try {
    const value = await invoke(ctx, "knowledge_save_page", {
      requestId: deniedRequest,
      title: "Forbidden qualification probe",
      type: "note",
      body: "This must not be published.",
    });
    denied = { returned: value };
    assert.equal(value.state, "rejected", "Write unexpectedly succeeded or became pending.");
  } catch (error) {
    assert(/read.only|writ.*disabl|writesEnabled|not.*writ/i.test(error.message), error.message);
    denied = { error: error.message };
  }
  proof.push({ tool: "knowledge_save_page", expectedDenial: true, ...denied });
  await check("knowledge_mutation", { requestId: deniedRequest, includeFiles: false }, (r) => {
    assert(!r.receipt || r.receipt.state === "rejected");
  });
  const verification = await check("knowledge_verify", { records: seed.expected }, (r) =>
    assert.equal(r.failed, 0),
  );
  await writeJson(path.join(loc.control, "qualification.json"), {
    ok: true,
    realGateway: true,
    paidRequests: 0,
    proof,
    verification,
  });
  console.log(
    JSON.stringify({
      ok: true,
      realGateway: true,
      paidRequests: 0,
      artifact: path.join(loc.control, "qualification.json"),
    }),
  );
} finally {
  await gateway.stop();
  await dispatcher.close();
}
