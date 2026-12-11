// node --import tsx scripts/e2e/knowledge-claim-downgrade.mjs /path/to/installed/openclaw
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";

if (isMainThread) {
  assert(process.argv[2], "Pass a released OpenClaw installation directory");
  const worker = new Worker(new URL(import.meta.url), {
    workerData: path.resolve(process.argv[2]),
  });
  worker.on("error", (error) => {
    console.error(error);
    process.exitCode = 1;
  });
} else if (workerData.entry) {
  const [init] = await once(parentPort, "message");
  Object.assign(workerData, init);
  await import(workerData.entry);
} else {
  const { KnowledgeStorage } = await import("../../extensions/knowledge/src/storage.ts");
  const { StoreRegistry } = await import("../../extensions/knowledge/src/store-registry.ts");
  const { StorageClient } = await import("../../extensions/knowledge/src/storage-client.ts");
  const release = JSON.parse(readFileSync(path.join(workerData, "package.json"), "utf8"));
  const sdk = Object.fromEntries(
    Object.entries(release.exports)
      .filter(
        ([key, entry]) => key.startsWith("./plugin-sdk/") && typeof entry?.default === "string",
      )
      .map(([key, entry]) => [
        "openclaw" + key.slice(1),
        pathToFileURL(path.join(workerData, entry.default)).href,
      ]),
  );
  const plugin = path.join(workerData, "dist/extensions/knowledge");
  for (const stage of ["after-install:private/claims/second.md", "after-settlement"]) {
    const root = mkdtempSync(path.join(tmpdir(), "knowledge-downgrade-"));
    try {
      const registry = new StoreRegistry(root);
      const inventory = registry.provision("agent:main");
      const config = { ...inventory.stores[inventory.bindings["agent:main"]], writesEnabled: true };
      registry.close();
      const storage = new KnowledgeStorage(config, undefined, (step) => {
        if (step === stage) {
          throw new Error("interrupted");
        }
      });
      const access = { agentId: "main", scope: { visibility: "private" }, assertCurrent() {} };
      const body = "The register closes at noon.";
      const original = await storage.attach(
        {
          requestId: randomUUID(),
          filename: "register.txt",
          attribution: "Register",
          offset: 0,
          data: Buffer.from(body).toString("base64"),
          final: true,
        },
        access,
      );
      const fingerprint = await storage.run(
        access,
        async (vault) => (await vault.scan()).ontology.fingerprint,
      );
      const claims = ["First", "Second"].map((title) => ({
        requestId: randomUUID(),
        title,
        body,
        expectedOntologyFingerprint: fingerprint,
        claim_kind: "fact",
        assertion_origin: "source",
        attribution: title,
        evidence: [original.evidence],
      }));
      await assert.rejects(storage.createClaims(claims, access, "agent"), /interrupted/);
      const deleted = path.join(config.root, "private/claims/second.md");
      unlinkSync(deleted);
      const released = new StorageClient(
        config,
        undefined,
        () =>
          new Worker(new URL(import.meta.url), {
            workerData: {
              sdk,
              files: { root: plugin, extension: ".js" },
              entry: pathToFileURL(path.join(plugin, "src/storage-worker.js")).href,
            },
          }),
      );
      try {
        for (const claim of claims) {
          const receipt = await released.call("resume", access, { requestId: claim.requestId });
          if (stage === "after-settlement") {
            assert.equal(receipt.state, "published");
          }
          if (receipt.state === "published") {
            await released.call("catalog", access);
          }
          assert.equal(
            existsSync(deleted),
            false,
            `${release.version} recreated a deleted claim at ${stage}`,
          );
        }
      } finally {
        await released.close();
      }
      const returned = new KnowledgeStorage(config).resume(access, claims[1].requestId);
      assert.equal(returned.state, stage === "after-settlement" ? "published" : "conflict");
      assert.equal(existsSync(deleted), false);
      console.log(`${release.version} preserved the deletion at ${stage}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
}
