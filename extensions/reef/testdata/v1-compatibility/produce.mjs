import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Test-only command. The independently admitted input hash is mandatory. Nothing
// imported from either product is evaluated until the complete input is checked.
const LEGACY_COMMIT = "54d98a47251d3216443f9446830dec1a0aaddc43";
const LEGACY_TREE = "dfe6dae1303df6f389a54ed58821902a6bbdf1bc";
const STANDALONE_COMMIT = "0e251dc90498ac7a8a5a56a988ef1d7aa35d937e";
const LEGACY_FILES = ["audit.jsonl", "delivered.json", "identity.json", "keys.json", "replay.jsonl", "reviews.json", "setup-session.json"];
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const jsonBytes = (value) => Buffer.from(JSON.stringify(value, null, 2) + "\n");
const ownRoot = fileURLToPath(new URL("../../../../", import.meta.url));
function relative(value) {
  assert.equal(typeof value, "string");
  assert.ok(value.length && !path.isAbsolute(value) && !value.includes("\\") && !value.includes("\0"));
  assert.ok(value.split("/").every((part) => part && part !== "." && part !== ".."));
  return value;
}
async function inside(root, name) {
  const resolved = await realpath(path.join(root, relative(name)));
  assert.ok(resolved.startsWith(root + path.sep), "Custody escape: " + name);
  return resolved;
}
async function identity(root, name) {
  const file = await inside(root, name);
  assert.ok((await stat(file)).isFile(), "Not a regular file: " + name);
  const bytes = await readFile(file);
  return { path: name, sha256: digest(bytes), bytes: bytes.length };
}
async function pinnedJson(file, expected) {
  assert.match(expected ?? "", /^[0-9a-f]{64}$/);
  const bytes = await readFile(file);
  assert.equal(digest(bytes), expected, "Input SHA256 mismatch");
  return JSON.parse(bytes.toString("utf8"));
}
async function checkFiles(root, files) {
  const seen = new Set();
  for (const file of files) {
    assert.ok(!seen.has(file.path), "Duplicate input path");
    seen.add(file.path);
    assert.deepEqual(await identity(root, file.path), file);
  }
  return new Map(files.map((file) => [file.path, file]));
}
function requireFile(files, file) {
  assert.deepEqual(files.get(file.path), file, "Unadmitted file: " + file.path);
  return file;
}
async function writeNew(root, name, value) {
  relative(name);
  const parent = path.dirname(path.join(root, name));
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const resolvedParent = await realpath(parent);
  assert.ok(resolvedParent === root || resolvedParent.startsWith(root + path.sep));
  await writeFile(path.join(root, name), jsonBytes(value), { flag: "wx", mode: 0o600 });
  return identity(root, name);
}
async function absent(root, names) {
  for (const name of names) {
    await assert.rejects(stat(path.join(root, relative(name))), { code: "ENOENT" });
  }
}
async function readAdmitted(root, files, file) {
  requireFile(files, file);
  return JSON.parse(await readFile(await inside(root, file.path), "utf8"));
}
async function sourceTree(root, files, source, expectedRoot) {
  for (const key of ["sourceManifest", "compilerReceipt", "buildReceipt", "installedManifest"]) {
    requireFile(files, source[key]);
  }
  const manifest = await readAdmitted(root, files, source.sourceManifest);
  assert.equal(manifest.commit, source.commit);
  assert.equal(manifest.tree, source.tree);
  assert.equal(await realpath(manifest.root), await realpath(expectedRoot));
  await checkFiles(await realpath(expectedRoot), manifest.files);
}
async function context(inputPath, inputHash) {
  const input = await pinnedJson(inputPath, inputHash);
  assert.equal(input.format, "reef-v1-producer-admission-1");
  const root = await realpath(path.dirname(inputPath));
  const files = await checkFiles(root, input.files);
  assert.equal(input.standalone.repository, "openclaw/reef");
  assert.equal(input.standalone.commit, STANDALONE_COMMIT);
  assert.equal(input.bundled.repository, "openclaw/openclaw");
  assert.equal(input.legacy.repository, "openclaw/openclaw");
  assert.equal(input.legacy.commit, LEGACY_COMMIT);
  assert.equal(input.legacy.tree, LEGACY_TREE);
  const legacyRoot = await inside(root, input.legacy.root);
  await sourceTree(root, files, input.legacy, legacyRoot);
  await sourceTree(root, files, input.bundled, ownRoot);
  for (const key of ["sourceManifest", "compilerReceipt", "buildReceipt", "installedManifest"]) {
    requireFile(files, input.standalone[key]);
  }
  assert.ok(input.entrypoints.protocol.endsWith("/packages/protocol/dist/index.js"));
  assert.ok(input.entrypoints.node.endsWith("/packages/protocol/dist/node.js"));
  for (const entry of Object.values(input.entrypoints)) assert.ok(files.has(entry));
  const standaloneRoot = path.resolve(path.dirname(await inside(root, input.entrypoints.protocol)), "../../..");
  await sourceTree(root, files, input.standalone, standaloneRoot);
  assert.deepEqual(input.baselines.map((item) => item.case).toSorted(), ["B01", "B02", "B03", "B04"]);
  for (const baseline of input.baselines) {
    assert.equal(baseline.sourceCommit, baseline.case === "B04" ? input.bundled.baselineCommit : input.standalone.baselineCommit);
    for (const key of ["commandReceipt", "stdout", "stderr", "independentAcceptance"]) requireFile(files, baseline[key]);
  }
  for (const file of Object.values(input.packages)) requireFile(files, file);
  const legacy = await import(pathToFileURL(path.join(legacyRoot, "extensions/reef/src/state.ts")).href);
  return { input, root, files, legacyRoot, legacy };
}
async function keys(inputPath, inputHash) {
  const { input, root, legacy } = await context(inputPath, inputHash);
  assert.equal(input.phase, "keys");
  await absent(root, ["generated/legacy"]);
  await mkdir(path.join(root, "generated"), { recursive: true, mode: 0o700 });
  assert.equal(await realpath(path.join(root, "generated")), path.join(root, "generated"));
  await mkdir(path.join(root, "generated/legacy"), { mode: 0o700 });
  await legacy.generateAndStoreKeys(path.join(root, "generated/legacy"));
  return writeNew(root, "generated/keys-receipt.json", {
    phase: "keys", admissionSha256: inputHash, sourceCommit: LEGACY_COMMIT,
    writer: "extensions/reef/src/state.ts#generateAndStoreKeys",
    file: await identity(root, "generated/legacy/keys.json"),
  });
}
async function prepare(inputPath, inputHash) {
  const { input, root, files, legacyRoot, legacy } = await context(inputPath, inputHash);
  assert.equal(input.phase, "prepare");
  // The normal installed baseline registration owns these three input files.
  for (const name of ["keys.json", "identity.json", "setup-session.json"]) {
    assert.ok(files.has("generated/legacy/" + name), "Missing genuine registration output");
  }
  const registration = await readAdmitted(root, files, input.registrationReceipt);
  assert.equal(registration.sourceCommit, LEGACY_COMMIT);
  assert.equal(registration.status, "passed");
  const pending = await readAdmitted(root, files, input.pendingReview);
  const pendingReceipt = await readAdmitted(root, files, input.pendingReviewReceipt);
  assert.equal(pendingReceipt.sourceCommit, LEGACY_COMMIT);
  assert.equal(pendingReceipt.status, "passed");
  assert.equal(pendingReceipt.reviewSha256, input.pendingReview.sha256);
  const config = await readAdmitted(root, files, input.config);
  const stateDir = path.join(root, "generated/legacy");
  const keys = await legacy.loadKeys(stateDir);
  const binding = JSON.parse(await readFile(path.join(stateDir, "identity.json"), "utf8"));
  const session = JSON.parse(await readFile(path.join(stateDir, "setup-session.json"), "utf8"));
  assert.deepEqual(registration.keys, files.get("generated/legacy/keys.json"));
  assert.deepEqual(registration.identity, files.get("generated/legacy/identity.json"));
  assert.deepEqual(registration.setupSession, files.get("generated/legacy/setup-session.json"));
  assert.equal(config.channels.reef.handle, binding.handle);
  assert.equal(config.channels.reef.relayUrl, binding.relayUrl);
  assert.equal(session.relayUrl, binding.relayUrl);
  await absent(root, ["audit.jsonl", "replay.jsonl", "reviews.json", "delivered.json"].map((name) => "generated/legacy/" + name));
  const standalone = await import(pathToFileURL(await inside(root, input.entrypoints.protocol)).href);
  const bundled = await import(new URL("../../protocol/index.ts", import.meta.url).href);
  const legacyProtocol = await import(pathToFileURL(path.join(legacyRoot, "extensions/reef/protocol/index.ts")).href);
  const stores = legacy.openStores(stateDir, keys);
  const vectors = [];
  for (const [producer, protocol] of [["standalone", standalone], ["bundled", bundled]]) {
    const sender = protocol.generateIdentity();
    const recipient = producer === "standalone" ? { signing: keys.signing, encryption: keys.encryption } : protocol.generateIdentity();
    const wrongRecipient = protocol.generateIdentity();
    const id = protocol.createMonotonicUlidFactory()();
    const ts = Math.floor(Date.now() / 1000);
    const body = { text: "Reef v1 " + producer + " compatibility " + id };
    const envelope = protocol.seal({ id, from: protocol.formatHandleEpoch(input.senderHandle, 1),
      to: protocol.formatHandleEpoch(binding.handle, 1), ts, body,
      senderSigningSecretKey: sender.signing.secretKey,
      recipientEncryptionPublicKey: recipient.encryption.publicKey });
    const auditEntry = await stores.audit.appendEvent("inbox", { id, bodyHash: protocol.bodyHash(body) }, ts);
    const receipt = protocol.signReceipt({ id, bodyHash: protocol.bodyHash(body), auditHead: auditEntry.entryHash, status: "accepted" }, recipient.signing.secretKey);
    assert.equal(protocol.verifyReceipt(receipt, recipient.signing.publicKey), true);
    const producerReceipt = await writeNew(root, "generated/producer-" + producer + ".json", {
      producer, admissionSha256: inputHash, source: input[producer],
      entrypoint: producer === "standalone" ? input.entrypoints.protocol : "extensions/reef/protocol/index.ts",
      envelopeSha256: digest(protocol.canonicalBytes(envelope)), receiptSha256: digest(protocol.canonicalBytes(receipt)),
      randomness: "maintained generateIdentity/seal/createMonotonicUlidFactory defaults",
    });
    vectors.push({ producer, sender, recipient, wrongRecipient, body, envelope,
      canonicalEnvelopeBase64: Buffer.from(protocol.canonicalBytes(envelope)).toString("base64"),
      bodyHash: protocol.bodyHash(body), receipt,
      canonicalReceiptBase64: Buffer.from(protocol.canonicalBytes(receipt)).toString("base64"), producerReceipt });
  }
  const vector = vectors[0];
  const peer = vector.envelope.from.split("#")[0];
  const completedReplay = { peer, id: vector.envelope.id,
    envelopeHash: legacyProtocol.sha256Hex(legacyProtocol.canonicalBytes(vector.envelope)),
    receipt: vector.receipt, body: vector.body };
  assert.equal(await stores.replay.claim(peer, completedReplay.id, completedReplay.envelopeHash), "new");
  await stores.replay.complete(peer, completedReplay.id, completedReplay.receipt, completedReplay.body);
  const interruptedReplay = { peer, id: vectors[1].envelope.id,
    envelopeHash: legacyProtocol.sha256Hex(legacyProtocol.canonicalBytes(vectors[1].envelope)) };
  assert.equal(await stores.replay.claim(peer, interruptedReplay.id, interruptedReplay.envelopeHash), "new");
  const reviews = new legacy.ReviewApprovalStore(stateDir);
  assert.equal(await reviews.request(pending), undefined);
  const delivered = [completedReplay.id];
  // This is the exact durable writer used by the released ReefMessageFlow.
  await legacy.writePrivateJson(path.join(stateDir, "delivered.json"), delivered);
  const trust = Object.fromEntries(Object.entries(config.channels.reef.friends).map(([peer, value]) => [peer, { ...value, approvedAt: 0 }]));
  assert.ok(Object.keys(trust).length > 0);
  const expected = { keys, binding, audit: await stores.audit.entries(), completedReplay, interruptedReplay,
    reviews: [pending], delivered, trust };
  assert.deepEqual(await legacy.loadKeys(stateDir), keys);
  assert.deepEqual(await legacy.openStores(stateDir, keys).replay.completed(peer, completedReplay.id), { receipt: completedReplay.receipt, body: completedReplay.body });
  assert.deepEqual(await new legacy.ReviewApprovalStore(stateDir).list(), expected.reviews);
  const expectedFile = await writeNew(root, "generated/recovery-expected.json", expected);
  const producerReceipt = await writeNew(root, "generated/recovery-producer.json", {
    admissionSha256: inputHash, sourceCommit: LEGACY_COMMIT, sourceTree: LEGACY_TREE,
    registration: input.registrationReceipt, pendingReview: input.pendingReviewReceipt,
    writers: ["loadKeys", "openStores/JsonlAuditStore.appendEvent", "openStores/FileReplayStore.claim/complete", "ReviewApprovalStore.request", "writePrivateJson"],
    expected: expectedFile, installedLifecycleClaimed: false,
  });
  const generated = [...vectors.map((item) => item.producerReceipt), expectedFile, producerReceipt];
  for (const name of LEGACY_FILES) {
    const file = await identity(root, "generated/legacy/" + name);
    if (files.has(file.path)) assert.deepEqual(files.get(file.path), file);
    else generated.push(file);
  }
  const prepared = { format: "reef-v1-prepared-1", admissionSha256: inputHash,
    standalone: input.standalone, bundled: input.bundled, entrypoints: input.entrypoints,
    baselines: input.baselines, vectors, files: [...input.files, ...generated],
    recovery: { producerReceipt, config: input.config, expected: expectedFile,
      legacyFiles: LEGACY_FILES.map((name) => ({ source: "generated/legacy/" + name, destination: name })),
      baselinePackage: input.packages.baseline, candidatePackage: input.packages.candidate, rollbackPackage: input.packages.rollback } };
  return writeNew(root, "generated/prepared.json", prepared);
}
async function seal(preparedPath, preparedHash, acceptancePath, acceptanceHash) {
  const prepared = await pinnedJson(preparedPath, preparedHash);
  assert.equal(prepared.format, "reef-v1-prepared-1");
  const root = await realpath(path.resolve(path.dirname(preparedPath), ".."));
  await checkFiles(root, prepared.files);
  const acceptance = await pinnedJson(acceptancePath, acceptanceHash);
  assert.equal(acceptance.format, "reef-v1-installed-acceptance-1");
  assert.equal(acceptance.preparedSha256, preparedHash);
  assert.equal(acceptance.status, "passed");
  assert.deepEqual(acceptance.packages, { baseline: prepared.recovery.baselinePackage, candidate: prepared.recovery.candidatePackage, rollback: prepared.recovery.rollbackPackage });
  const acceptedFiles = await checkFiles(root, acceptance.files);
  requireFile(acceptedFiles, acceptance.installedSetupReceipt);
  const all = new Map(prepared.files.map((file) => [file.path, file]));
  for (const file of acceptance.files) {
    if (all.has(file.path)) assert.deepEqual(all.get(file.path), file);
    all.set(file.path, file);
  }
  const { admissionSha256: _admission, ...fixture } = prepared;
  fixture.format = "reef-v1-compatibility-1";
  fixture.files = [...all.values()];
  fixture.recovery.installedSetupReceipt = acceptance.installedSetupReceipt;
  return writeNew(root, "fixture.json", fixture);
}
const [command, ...args] = process.argv.slice(2);
assert.ok((command === "keys" || command === "prepare") ? args.length === 2 : command === "seal" && args.length === 4,
  "Usage: node --import ./scripts/tsx.mjs extensions/reef/testdata/v1-compatibility/produce.mjs keys|prepare ADMISSION.json SHA256; or seal PREPARED.json SHA256 ACCEPTANCE.json SHA256");
const result = command === "keys" ? await keys(...args) : command === "prepare" ? await prepare(...args) : await seal(...args);
console.log(JSON.stringify(result));
