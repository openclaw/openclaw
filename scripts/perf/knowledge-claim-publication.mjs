// Run from the checkout being measured with Node --import tsx. The script can
// live outside that checkout so the same workload runs on pre-change revisions.
// node --import tsx scripts/perf/knowledge-claim-publication.mjs 2048 single
// node --import tsx scripts/perf/knowledge-claim-publication.mjs 2048 group
// node --import tsx scripts/perf/knowledge-claim-publication.mjs 4 originals 10
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { loadavg, tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { Worker, isMainThread, workerData } from "node:worker_threads";

if (isMainThread) {
  const count = Number(process.argv[2] ?? 2048);
  const mode = process.argv[3] ?? "single";
  assert(
    Number.isSafeInteger(count) && count > 0 && ["single", "group", "originals"].includes(mode),
  );
  const worker = new Worker(new URL(import.meta.url), {
    workerData: { count, mode, originalMiB: Number(process.argv[4]) },
  });
  worker.on("error", (error) => {
    console.error(error);
    process.exitCode = 1;
  });
} else {
  await measure();
}

async function measure() {
  const load = (name) =>
    import(pathToFileURL(path.resolve("extensions/knowledge/src", name + ".ts")).href);
  const { StoreRegistry } = await load("store-registry");
  const { KnowledgeStorage } = await load("storage");
  const { VaultScanner } = await load("vault-scan");
  const { PublicationFiles } = await load("publication-files");
  const { GitHistory } = await load("git-history");
  const { count, mode, originalMiB } = workerData;
  const work = {
    catalogs: 0,
    catalogRecords: 0,
    overlays: 0,
    overlayRecords: 0,
    snapshots: 0,
    snapshotEntries: 0,
  };
  let observing = false;
  let checkpointOriginals = 0;
  const phases = () => ({
    scanMs: 0,
    checkpointMs: 0,
    originalFiles: 0,
    hashMs: 0,
    hashCommands: 0,
  });
  const publication = phases(),
    firstRead = phases();
  const checkpoint = GitHistory.prototype.checkpoint;
  GitHistory.prototype.checkpoint = function (batch, ...args) {
    const phase = observing ? firstRead : publication;
    checkpointOriginals = batch.changes.filter((change) => change.fileHash).length;
    phase.originalFiles += checkpointOriginals;
    const start = performance.now();
    try {
      return checkpoint.call(this, batch, ...args);
    } finally {
      phase.checkpointMs += performance.now() - start;
      checkpointOriginals = 0;
    }
  };
  const command = GitHistory.prototype.git;
  GitHistory.prototype.git = function (args, ...rest) {
    if (!checkpointOriginals || args[0] !== "hash-object") {
      return command.call(this, args, ...rest);
    }
    const phase = observing ? firstRead : publication;
    const start = performance.now();
    try {
      return command.call(this, args, ...rest);
    } finally {
      phase.hashMs += performance.now() - start;
      phase.hashCommands++;
    }
  };
  const scan = VaultScanner.prototype.scan;
  VaultScanner.prototype.scan = async function (overlay) {
    const start = performance.now();
    const data = await scan.call(this, overlay);
    (observing ? firstRead : publication).scanMs += performance.now() - start;
    if (overlay) {
      work.overlays++;
      work.overlayRecords += data.records.length;
    } else {
      work.catalogs++;
      work.catalogRecords += data.records.length;
    }
    return data;
  };
  const snapshot = PublicationFiles.prototype.snapshot;
  PublicationFiles.prototype.snapshot = function (...args) {
    const result = snapshot.apply(this, args);
    work.snapshots++;
    work.snapshotEntries += JSON.parse(result).length;
    return result;
  };
  const dir = await mkdtemp(path.join(tmpdir(), "knowledge-claim-publication-"));
  try {
    const registry = new StoreRegistry(dir);
    let config;
    try {
      const inventory = registry.provision("agent:main");
      config = inventory.stores[inventory.bindings["agent:main"]];
    } finally {
      registry.close();
    }
    config = { ...config, writesEnabled: true };
    const access = { agentId: "main", scope: { visibility: "private" }, assertCurrent() {} };
    const acceptLockMs = [];
    let storage;
    if (mode === "originals") {
      const { SqliteIdentityStore } = await load("identity-store");
      const state = new SqliteIdentityStore(config.statePath);
      storage = new KnowledgeStorage(
        config,
        state,
        timeAcceptance(state, acceptLockMs),
        new GitHistory(config.root, path.join(dir, "missing-git")),
      );
    } else {
      storage = new KnowledgeStorage(config);
    }
    const inputs = [];
    const loadBefore = loadavg();
    const cpu = process.cpuUsage();
    const start = performance.now();
    const report = (rows) =>
      console.log(
        JSON.stringify({
          mode,
          rows,
          ...work,
          ms: Math.round(performance.now() - start),
          cpu: process.cpuUsage(cpu),
          maxRSSKiB: process.resourceUsage().maxRSS,
          loadBefore,
        }),
      );
    let fingerprint;
    for (let i = 1; i <= count; i++) {
      const requestId = "bbe60000-0000-4000-8000-" + String(i).padStart(12, "0");
      const body =
        i % 11 === 0
          ? "Two archives keep the same literal [[@second]] and {{review}}."
          : "Field register " +
            i +
            " – 霧 / café.\n" +
            "Reading B: preserve \t whitespace, [[@second|β]], [archived], and {{name}}.\r\n".repeat(
              i % 79 === 0 ? 100 : 1 + (i % 6),
            );
      const attribution = "lancedb:" + requestId + " (fact, saved 2026-12-05T00:00:00.000Z)";
      let evidence;
      if (mode === "originals") {
        assert(Number.isSafeInteger(originalMiB) && originalMiB > 0 && originalMiB < 100);
        const bytes = Buffer.alloc(originalMiB * 1024 * 1024);
        bytes.writeUInt32LE(i);
        const relative = "artifacts/original-" + i + ".bin";
        const file = path.join(config.root, "private", relative);
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, bytes);
        evidence = {
          path: relative,
          sha256: createHash("sha256").update(bytes).digest("hex"),
          size: bytes.length,
        };
      } else {
        const original = await storage.attach(
          {
            requestId,
            expectedVaultId: config.vaultId,
            filename: "memory.txt",
            mediaType: "text/plain",
            attribution,
            offset: 0,
            data: Buffer.from(body).toString("base64"),
            final: true,
          },
          access,
        );
        assert.equal(original.state, "complete");
        evidence = original.evidence;
      }
      fingerprint ??= await storage.run(
        access,
        async (vault) => (await vault.scan()).ontology.fingerprint,
      );
      const input = {
        requestId,
        expectedVaultId: config.vaultId,
        expectedOntologyFingerprint: fingerprint,
        title: "Field register " + i,
        body,
        assertion_origin: "source",
        claim_kind: "fact",
        attribution,
        evidence: [evidence],
      };
      inputs.push(input);
      if (mode === "single") {
        assert.equal((await storage.createClaim(input, access, "agent")).state, "published");
        if ((i & (i - 1)) === 0 || i === count) {
          report(i);
        }
      }
    }
    if (mode === "originals") {
      let rejected = false;
      try {
        await storage.createClaims(inputs, access, "agent");
      } catch (error) {
        if (!(error instanceof Error) || !/split the group/i.test(error.message)) {
          throw error;
        }
        rejected = true;
      }
      const db = new DatabaseSync(config.statePath, { readOnly: true });
      try {
        const accepted = db.prepare("SELECT count(*) AS n FROM mutations").get().n;
        const retained = db
          .prepare("SELECT coalesce(sum(length(data)),0) AS n FROM claim_git_originals_v1")
          .get().n;
        assert.equal(accepted, rejected ? 0 : count);
        assert.equal(retained, rejected ? 0 : count * originalMiB * 1024 * 1024);
        assert.equal(acceptLockMs.length, rejected ? 0 : 1);
        console.log(JSON.stringify({ mode, count, originalMiB, accepted, retained, acceptLockMs }));
      } finally {
        db.close();
      }
      return;
    }
    if (mode === "group") {
      const receipts = await storage.createClaims(inputs, access, "agent");
      assert.equal(receipts.length, count);
      assert(
        receipts.every((r, i) => r.requestId === inputs[i].requestId && r.state === "published"),
      );
      report(count);
    }
    // Exclude independent receipt and byte verification from the publication time.
    observing = true;
    const observed = await storage.run(access, (vault) => vault.scan());
    observing = false;
    console.log(
      JSON.stringify({
        scanExcludingGitMs: Math.round(firstRead.scanMs - firstRead.checkpointMs),
        publicationPhases: publication,
        firstReadPhases: firstRead,
        withFinalObservationMs: Math.round(performance.now() - start),
        ...work,
        count,
        mode,
      }),
    );
    const records = new Map(observed.records.map((r) => [r.id, r]));
    assert.equal(records.size, count);
    const reader = new DatabaseSync(config.statePath, { readOnly: true });
    try {
      const published = reader.prepare(
        mode === "group"
          ? `SELECT m.receipt, owner.receipt AS checkpoint FROM mutations m
           JOIN claim_publications_v1 c ON c.scope=m.scope AND c.request=m.request
           JOIN mutations owner ON owner.scope=c.scope AND owner.request=c.publication
           WHERE m.scope='private' AND m.request=?`
          : "SELECT receipt,receipt AS checkpoint FROM mutations WHERE scope='private' AND request=?",
      );
      for (const input of inputs) {
        const row = published.get(input.requestId);
        const receipt = JSON.parse(row.receipt);
        assert.equal(receipt.state, "published");
        assert.equal(JSON.parse(row.checkpoint).git.state, "committed");
        assert.equal(records.get(receipt.id).body, input.body);
        const bytes = await readFile(path.join(config.root, "private", input.evidence[0].path));
        assert.deepEqual(bytes, Buffer.from(input.body));
      }
    } finally {
      reader.close();
    }
    console.log(JSON.stringify({ verified: count, mode, git: true }));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function timeAcceptance(state, holds) {
  const open = state.withDatabase.bind(state);
  let next = false;
  state.withDatabase = (operation) =>
    open((db) => {
      const exec = db.exec.bind(db);
      let start;
      db.exec = (sql) => {
        const result = exec(sql);
        if (next && /^BEGIN\b/i.test(sql)) {
          start = performance.now();
          next = false;
        } else if (start !== undefined && /^(COMMIT|ROLLBACK)\b/i.test(sql)) {
          holds.push(performance.now() - start);
          start = undefined;
        }
        return result;
      };
      return operation(db);
    });
  return (stage) => {
    if (stage === "before-accept-commit") {
      next = true;
    }
  };
}
