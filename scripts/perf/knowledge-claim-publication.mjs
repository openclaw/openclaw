import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto, { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { loadavg, tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { getCallSites } from "node:util";
import { Worker, isMainThread, workerData } from "node:worker_threads";

if (isMainThread) {
  const count = Number(process.argv[2] ?? 2048);
  const mode = process.argv[3] ?? "single";
  assert(
    Number.isSafeInteger(count) &&
      count > 0 &&
      [
        "single",
        "group",
        "grouped-uploads",
        "originals",
        "memory",
        "batch",
        "conversation",
      ].includes(mode),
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
  if (process.env.KNOWLEDGE_FIXED_INPUTS === "1") {
    const sequences = new Map();
    const randomUUID = crypto.randomUUID;
    const plugin = pathToFileURL(path.resolve("extensions/knowledge")).href + "/";
    crypto.randomUUID = () => {
      const callers = getCallSites(6).slice(1);
      if (!callers[0]?.scriptName.startsWith(plugin)) {
        return randomUUID();
      }
      const key = callers.find(
        (site) => site.functionName && site.scriptName.startsWith(plugin),
      )?.functionName;
      const sequence = (sequences.get(key) ?? 0) + 1;
      sequences.set(key, sequence);
      const suffix = createHash("sha256")
        .update(JSON.stringify([key, sequence]))
        .digest("hex")
        .slice(0, 12);
      return "cbeb0000-0000-4000-8000-" + suffix;
    };
    syncBuiltinESMExports();
    globalThis.Date = class extends Date {
      constructor(...args) {
        super(...(args.length ? args : ["2026-12-05T00:00:00.000Z"]));
      }
    };
  }
  const build = process.env.KNOWLEDGE_BUILD;
  const load = (name) =>
    import(
      pathToFileURL(
        path.resolve("extensions/knowledge", build ?? "src", name + (build ? ".js" : ".ts")),
      ).href
    );
  const { StoreRegistry } = await load("store-registry");
  const { KnowledgeStorage } = await load("storage");
  const { VaultScanner } = await load("vault-scan");
  const { PublicationFiles } = await load("publication-files");
  const { GitHistory } = await load("git-history");
  const { count, mode, originalMiB } = workerData;
  const work = {
    attachments: 0,
    attachmentMs: 0,
    gitCommands: 0,
    databaseOpens: 0,
    installs: 0,
    installMs: 0,
    catalogs: 0,
    catalogRecords: 0,
    overlays: 0,
    overlayRecords: 0,
    snapshots: 0,
    snapshotEntries: 0,
  };
  const { SqliteIdentityStore } = await load("identity-store");
  const withDatabase = SqliteIdentityStore.prototype.withDatabase;
  SqliteIdentityStore.prototype.withDatabase = function (...args) {
    work.databaseOpens++;
    return withDatabase.apply(this, args);
  };
  const method = KnowledgeStorage.prototype.attachMany ? "attachMany" : "attach";
  const attach = KnowledgeStorage.prototype[method];
  KnowledgeStorage.prototype[method] = async function (...args) {
    const start = performance.now();
    const result = await attach.apply(this, args);
    work.attachments += Array.isArray(result) ? result.length : 1;
    work.attachmentMs += performance.now() - start;
    return result;
  };
  const publicationMethod = PublicationFiles.prototype.publishGroup ? "publishGroup" : "publish";
  const publish = PublicationFiles.prototype[publicationMethod];
  PublicationFiles.prototype[publicationMethod] = function (...args) {
    const start = performance.now();
    const result = publish.apply(this, args);
    work.installs += Array.isArray(args[0]) ? args[0].length : 1;
    work.installMs += performance.now() - start;
    return result;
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
    work.gitCommands++;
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
    const { operations } = await load("storage-host");
    const { verifyMemoryImportSource } = await load("memory-import-sources");
    const workspaceDir = path.join(dir, "workspace");
    await mkdir(path.join(workspaceDir, "memory"), { recursive: true });
    const expected = new Set();
    const width = mode === "memory" ? 4 : 8;
    const grouped = mode === "group" || mode === "grouped-uploads";
    const groupSize = mode === "batch" ? 16 : grouped ? count : 1;
    const loadBefore = loadavg();
    const cpu = process.cpuUsage();
    const start = performance.now();
    const report = (rows) =>
      console.log(
        JSON.stringify({
          mode,
          rows,
          build,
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
      if (mode === "memory" || mode === "conversation") {
        const date = new Date(Date.UTC(2024, 0, i)).toISOString().slice(0, 10);
        const file = "memory/" + date + ".md";
        const items = Array.from({ length: width }, (_, j) => ({
          kind: "fact",
          text: "On " + date + ", the café recorded " + (i + j) + " orders for blend " + j + ".",
        }));
        const excerpt = items.map((x) => x.text).join("\n");
        if (mode === "memory") {
          await writeFile(path.join(workspaceDir, file), excerpt);
          await verifyMemoryImportSource(
            { workspaceDir },
            { path: file, sha256: createHash("sha256").update(excerpt).digest("hex") },
            excerpt,
          );
          const saved = await operations.remember(storage, access, {
            value: { requestId, attribution: file, excerpt, items },
          });
          assert(saved.items.every((item) => item.status === "inserted"));
          assert.equal(saved.receipt.git.state, "committed");
        } else {
          const saved = await operations.finishConversation(storage, access, {
            input: {
              sessionKey: "agent:main:chat-" + i,
              through: Date.parse(date),
              lessons: items.map((item) => ({ ...item, excerpt: item.text })),
            },
            recoverOnly: false,
          });
          assert.equal(saved.git.state, "committed");
        }
        for (const item of items) {
          expected.add(item.text);
        }
        if ((i & (i - 1)) === 0 || i === count) {
          report(i);
        }
        continue;
      }
      const originalBody =
        i % 11 === 0
          ? "Two archives keep the same literal [[@second]] and {{review}}."
          : "Field register " +
            i +
            " – 霧 / café.\n" +
            "Reading B: preserve \t whitespace, [[@second|β]], [archived], and {{name}}.\r\n".repeat(
              i % 79 === 0 ? 100 : 1 + (i % 6),
            );
      const body =
        mode === "batch" ? originalBody.replaceAll("[[@second", "[[second") : originalBody;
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
      if (mode === "originals" || (i % groupSize !== 0 && i !== count)) {
        continue;
      }
      const group = inputs.slice(i - (((i - 1) % groupSize) + 1));
      const chunks = group.map((claim) => ({
        requestId: claim.requestId,
        expectedVaultId: config.vaultId,
        filename: "memory.txt",
        mediaType: "text/plain",
        attribution: claim.attribution,
        offset: 0,
        data: Buffer.from(claim.body).toString("base64"),
        final: true,
      }));
      const originals = [];
      if (mode === "grouped-uploads") {
        originals.push(...(await storage.attachMany(chunks, access)));
      } else {
        for (const chunk of chunks) {
          originals.push(await operations.attach(storage, access, chunk));
        }
      }
      for (const [index, claim] of group.entries()) {
        const original = originals[index];
        assert.equal(original.state, "complete");
        assert.equal(original.requestId, claim.requestId);
        claim.evidence = [original.evidence];
      }
      if (mode === "batch") {
        const saved = await operations.batch(storage, access, {
          requestId,
          expectedVaultId: config.vaultId,
          expectedOntologyFingerprint: fingerprint,
          items: group.map((claim, n) => ({
            key: "i" + n,
            kind: "claim",
            input: {
              title: claim.title,
              body: claim.body,
              assertion_origin: claim.assertion_origin,
              claim_kind: claim.claim_kind,
              attribution: claim.attribution,
              evidence: claim.evidence,
            },
          })),
        });
        assert.equal(saved.git.state, "committed");
        assert.equal(saved.items.length, group.length);
        if (i === count) {
          report(i);
        }
      }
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
    if (grouped) {
      const receipts = await storage.createClaims(inputs, access, "agent");
      assert.equal(receipts.length, count);
      assert(
        receipts.every((r, i) => r.requestId === inputs[i].requestId && r.state === "published"),
      );
      report(count);
    }
    observing = true;
    const observed = await storage.run(access, (vault) => vault.scan());
    observing = false;
    console.log(
      JSON.stringify({
        scanExcludingGitMs: Math.round(firstRead.scanMs - firstRead.checkpointMs),
        publicationPhases: publication,
        firstReadPhases: firstRead,
        withFinalObservationMs: Math.round(performance.now() - start),
        build,
        ...work,
        count,
        mode,
      }),
    );
    const records = new Map(observed.records.map((r) => [r.id, r]));
    const claims = observed.records.filter((r) => r.kind === "claim");
    assert.equal(claims.length, expected.size || count);
    if (process.env.KNOWLEDGE_FIXED_INPUTS === "1") {
      assert(claims.every((r) => r.id.startsWith("cbeb0000-")));
    }
    assert(claims.every((r) => r.valid && r.metadata.evidence?.length));
    const git = (...args) =>
      execFileSync("git", args, {
        cwd: config.root,
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
      }).trim();
    const tree = git("rev-parse", "HEAD^{tree}");
    assert.equal(git("diff", "--name-only", "HEAD", "--", "private"), "");
    const committed = new Set(
      git("ls-tree", "-rz", "--name-only", "HEAD", "--", "private").split("\0"),
    );
    const hash = createHash("sha256");
    for (const record of claims.toSorted((a, b) => a.path.localeCompare(b.path))) {
      assert(committed.has(`private/${record.path}`), `Missing claim in HEAD: ${record.path}`);
      const raw = await readFile(path.join(config.root, "private", record.path), "utf8");
      assert.equal(raw, record.raw);
      for (const evidence of record.metadata.evidence) {
        assert(
          committed.has(`private/${evidence.path}`),
          `Missing original in HEAD: ${evidence.path}`,
        );
        const bytes = await readFile(path.join(config.root, "private", evidence.path));
        assert.equal(createHash("sha256").update(bytes).digest("hex"), evidence.sha256);
      }
      hash.update(JSON.stringify([record.path, raw]));
    }
    console.log(
      JSON.stringify({ mode, claims: claims.length, claimsSha256: hash.digest("hex"), tree }),
    );
    if (expected.size || mode === "batch") {
      assert.equal(records.size, (expected.size || count) + Number(mode === "conversation"));
      if (mode === "batch") {
        const bodies = (items) =>
          items.map((item) => item.body).toSorted((a, b) => a.localeCompare(b));
        assert.deepEqual(bodies(claims), bodies(inputs));
      }
      for (const r of claims) {
        expected.delete(r.body);
      }
      assert.equal(expected.size, 0);
      console.log(JSON.stringify({ verified: records.size, mode }));
      return;
    }
    assert.equal(records.size, count);
    const reader = new DatabaseSync(config.statePath, { readOnly: true });
    try {
      const published = reader.prepare(
        grouped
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
