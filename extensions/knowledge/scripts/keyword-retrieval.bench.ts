// Run at the repo root: node --import ./scripts/tsx.mjs extensions/knowledge/scripts/keyword-retrieval.bench.ts
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { loadavg, tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SqliteIdentityStore } from "../src/identity-store.js";
import { KeywordProjection, keywordSearch } from "../src/retrieval.js";
import { SampleVault } from "../src/vault.js";

const root = mkdtempSync(path.join(tmpdir(), "knowledge-keyword-bench-"));
const mixed = "We revisited São Paulo and Kyoto. 昨日京都に行きました。 พรุ่งนี้เจอกันที่ตลาด。 ".repeat(
  12,
);
const cache = new KeywordProjection();
const originalExec = DatabaseSync.prototype.exec;
let builds = 0;
let projectedBytes: (() => number) | undefined;
// Count actual temporary FTS creations in both paths, not just calls into the cache.
DatabaseSync.prototype.exec = function (sql) {
  const result = originalExec.call(this, sql);
  if (sql.startsWith("CREATE VIRTUAL TABLE temp.keyword_query")) {
    builds++;
    projectedBytes = () =>
      Number(this.prepare("PRAGMA temp.page_count").get()?.page_count) *
      Number(this.prepare("PRAGMA temp.page_size").get()?.page_size);
  }
  return result;
};
try {
  console.log({
    node: process.version,
    icu: process.versions.icu,
    sqlite: process.versions.sqlite,
    loadavg: loadavg(),
  });
  for (const size of [128, 512]) {
    const notes = path.join(root, String(size));
    mkdirSync(path.join(notes, "notes"), { recursive: true });
    function put(i: number, revision = 1) {
      const id = "record_" + i,
        title = "Catalog " + i;
      const envelope = {
        format: "knowledge-record-v1",
        id,
        revision,
        kind: "page",
        title,
        scope: { visibility: "private" },
        type: "note",
        fields: {},
        recorded_at: "2026-09-23T00:00:00Z",
        updated_at: "2026-09-23T00:00:00Z",
        lifecycle: "active",
      };
      writeFileSync(
        path.join(notes, "notes", id + ".md"),
        "---\n" +
          JSON.stringify(envelope) +
          "\n---\n" +
          mixed +
          (i === 0 ? " uniqueharbor" : "") +
          (i % 8 === 0 ? " lighthouse" : " cabana") +
          (revision > 1 ? " changednote" : ""),
      );
    }
    for (let i = 0; i < size; i++) {
      put(i);
    }
    const vault = new SampleVault(notes, { visibility: "private" });
    const before = await vault.scan();
    put(0, 2);
    const after = await vault.scan();
    assert.equal(before.records.length, size);
    assert.equal(before.issues.length, 0);
    assert.equal(after.issues.length, 0);
    const store = new SqliteIdentityStore(path.join(root, "state-" + size + ".sqlite"));
    const samples = new Map<string, { ms: number; builds: number }[]>();
    let retainedBytes = 0;
    for (let trial = 0; trial < 8; trial++) {
      cache.clear();
      const oracle = new Map<string, string>();
      for (const variant of trial % 2 ? ["retained", "per-query"] : ["per-query", "retained"]) {
        const binding = variant + trial;
        for (const [phase, query, expected] of [
          ["cold", "lighthouse", size / 8],
          ["common", "京都", size],
          ["rare", "uniqueharbor", 1],
          ["miss", "galaxynotfound", 0],
          ["update", "changednote", 1],
        ] as const) {
          const data = phase === "update" ? after : before;
          builds = 0;

          const started = performance.now();
          const result = store.withDatabase((db) =>
            keywordSearch(
              db,
              data,
              { query, limit: 5 },
              binding,
              "1",
              undefined,
              variant === "retained" ? cache : undefined,
            ),
          );
          const ms = performance.now() - started;
          assert.equal(result.index.state, "ready");
          assert.equal(result.total, expected);
          const key = variant + ":" + phase;
          if (!samples.has(key)) {
            samples.set(key, []);
          }
          samples.get(key)!.push({ ms, builds });
          const hits = JSON.stringify(result.hits);
          if (oracle.has(phase)) {
            assert.equal(hits, oracle.get(phase));
          } else {
            oracle.set(phase, hits);
          }
          // Read outside the timed search. Its private DB survives the vault connection only on reuse.
          if (variant === "retained" && phase === "cold") {
            assert(projectedBytes);
            retainedBytes = projectedBytes();
          }
          assert.equal(
            builds,
            variant === "per-query" || phase === "cold" || phase === "update" ? 1 : 0,
          );
        }
      }
    }
    for (const [key, rows] of samples) {
      const times = rows.map((r) => r.ms).toSorted((a, b) => a - b);
      console.log(
        JSON.stringify({
          size,
          key,
          n: times.length,
          minimum: times[0],
          median: (times[3]! + times[4]!) / 2,
          p95: times.at(-1),
          builds: rows.reduce((n, r) => n + r.builds, 0),
          retainedBytes,
        }),
      );
    }
  }
} finally {
  cache.clear();
  DatabaseSync.prototype.exec = originalExec;
  rmSync(root, { recursive: true, force: true });
}
