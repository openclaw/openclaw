#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  BASE,
  remoteOnly,
  locations,
  readJson,
  writeJson,
  sha,
  makeConfig,
  startGateway,
  enableProxyEnv,
  invoke,
  settled,
} from "./common.mjs";
import { sourceText, buildSeed, makeSuite } from "./suite.mjs";

remoteOnly();
const here = path.dirname(fileURLToPath(import.meta.url));
const loc = locations();
const spec = await readJson(path.join(here, "fixture-spec.json"));
assert.equal(spec.baseCommit, BASE);
const donePath = path.join(loc.control, "seed.json");
try {
  await fs.access(donePath);
  throw new Error("Seed exists; reuse it. Never silently reseed or overwrite receipts.");
} catch (e) {
  if (e.code !== "ENOENT") throw e;
}
await fs.mkdir(loc.control, { recursive: true, mode: 0o700 });
const setup = await makeConfig({ writes: true, runName: "seed" });
const dispatcher = await enableProxyEnv(loc.repo);
const gateway = await startGateway(setup);
const receipts = [];
let sequence = 1;
const uuid = () => "12e7e7a1-0000-4000-8000-" + String(sequence++).padStart(12, "0");
async function publication(tool, args) {
  await writeJson(path.join(loc.control, "pending-" + args.requestId + ".json"), { tool, args });
  let initial;
  try {
    initial = await invoke(setup, tool, args);
  } catch (error) {
    const recovery = await invoke(setup, "knowledge_mutation", {
      requestId: args.requestId,
      includeFiles: false,
    });
    await writeJson(path.join(loc.control, "recovery-" + args.requestId + ".json"), recovery);
    if (!recovery.receipt) throw error;
    initial = recovery;
  }
  const receipt = await settled(setup, args.requestId, initial);
  receipts.push(receipt);
  await writeJson(path.join(loc.control, "seed-receipts.json"), receipts);
  return receipt;
}
try {
  let initialStatus = await invoke(setup, "knowledge_status", {});
  assert.equal(initialStatus.records, 0, "Refuse to seed a nonempty store.");
  assert.equal(initialStatus.writesEnabled, true);
  const ontology = await invoke(setup, "knowledge_ontology", {});
  if (!initialStatus.vault) initialStatus = await invoke(setup, "knowledge_status", {});
  assert(
    initialStatus.vault && ontology.fingerprint,
    "Knowledge store did not provision through its public read boundary.",
  );
  const text = sourceText(spec);
  const digest = sha(text);
  const attachment = await invoke(setup, "knowledge_attach", {
    requestId: uuid(),
    filename: "synthetic-source.txt",
    attribution: "Synthetic evaluation fixture, 2026-12-07",
    data: Buffer.from(text).toString("base64"),
    offset: 0,
    final: true,
    mediaType: "text/plain",
  });
  assert.equal(attachment.state, "complete");
  assert.equal(attachment.evidence?.sha256, digest);
  const evidence = [attachment.evidence];
  const { pages, claims } = buildSeed(spec);
  assert.equal(claims.length, 68);
  const common = {
    expectedVaultId: initialStatus.vault,
    expectedOntologyFingerprint: ontology.fingerprint,
  };
  const pageReceipt = await publication("knowledge_publish_batch", {
    ...common,
    requestId: uuid(),
    items: pages.map((x) => ({ ...x, input: { ...x.input, attachments: evidence } })),
  });
  const pageIds = Object.fromEntries(pageReceipt.items.map((x) => [x.key, x.id]));
  let source, requestId;
  for (let offset = 0; offset < claims.length; offset += 25) {
    source = { provider: "knowledge-eval", key: "new-synthetic-claims-" + offset, sha256: digest };
    requestId = uuid();
    await publication("knowledge_publish_batch", {
      ...common,
      requestId,
      source,
      items: claims.slice(offset, offset + 25).map((claim) => ({
        key: claim.key,
        kind: "claim",
        input: {
          title: claim.text,
          body: claim.text,
          claim_kind: "fact",
          assertion_origin: "source",
          attribution: "Synthetic fixture source, 2026-12-07",
          evidence,
          entities: [pageIds[claim.entityKey]],
          occurred_at: "2026-12-07",
          record_class: "production",
        },
      })),
    });
  }
  const status = await invoke(setup, "knowledge_status", {});
  assert.equal(status.records, pages.length + claims.length, "Seed record count mismatch.");
  const expected = receipts
    .flatMap((r) => r.items || [{ id: r.id, revision: r.revision, hash: r.hash }])
    .filter((x) => x.id)
    .map((x) => ({ id: x.id, expectedRevision: x.revision, expectedHash: x.hash }));
  const verification = await invoke(setup, "knowledge_verify", { records: expected });
  assert.equal(verification.failed, 0, "Seed structural verification failed.");
  assert.equal(verification.checked, expected.length);
  const seed = {
    provenance: spec.provenance,
    source,
    requestId,
    recordCount: status.records,
    vault: status.vault,
    ontologyFingerprint: ontology.fingerprint,
    pageIds,
    expected,
    sourceSha256: digest,
    claims: claims.length,
    pages: pages.length,
  };
  await writeJson(donePath, seed);
  const suite = makeSuite(spec, seed);
  assert.equal(suite.questions.length, 25);
  await writeJson(path.join(loc.control, "questions.json"), suite.questions);
  await writeJson(path.join(loc.control, "oracle.private.json"), suite.oracle);
  await writeJson(path.join(loc.control, "seed-verification.json"), verification);
  console.log(
    JSON.stringify({
      ok: true,
      pages: pages.length,
      claims: claims.length,
      questions: suite.questions.length,
      seedPath: donePath,
    }),
  );
} finally {
  await gateway.stop();
  await dispatcher.close();
  await makeConfig({ writes: false, runName: "post-seed-read-only" });
}
