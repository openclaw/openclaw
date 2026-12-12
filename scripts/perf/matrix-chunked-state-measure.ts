import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { createCorePluginStateKeyedStore } from "../../src/plugin-state/plugin-state-store.js";
import { closeOpenClawStateDatabaseAsync } from "../../src/state/openclaw-state-db.js";

type ChunkedStateModule = typeof import("../../extensions/matrix/src/matrix/chunked-state.js");

type SnapshotRow =
  | { kind: "snapshot-chunk"; index: number; data: string }
  | { kind: "meta"; chunkKeys: string[] };

function baselineChunkMatrixStateJson(
  value: string,
  maxBytes: number,
  maxChunks: number,
  limitMessage: string,
): string[] {
  const chunks: string[] = [];
  const pushChunk = (chunk: string) => {
    if (chunks.length >= maxChunks) {
      throw new Error(limitMessage);
    }
    chunks.push(chunk);
  };
  let chunkStart = 0;
  let currentBytes = 0;
  for (let index = 0; index < value.length;) {
    const codePoint = value.codePointAt(index)!;
    const charBytes = codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4;
    if (index > chunkStart && currentBytes + charBytes > maxBytes) {
      pushChunk(value.slice(chunkStart, index));
      chunkStart = index;
      currentBytes = 0;
    }
    currentBytes += charBytes;
    index += codePoint > 0xffff ? 2 : 1;
  }
  if (chunkStart < value.length) {
    pushChunk(value.slice(chunkStart));
  }
  return chunks;
}

function summarizeSamples(samples: number[]) {
  const sorted = [...samples].toSorted((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)]!;
  const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]!;
  return {
    medianMs: Number(median.toFixed(3)),
    p95Ms: Number(p95.toFixed(3)),
    minMs: Number(sorted[0]!.toFixed(3)),
    maxMs: Number(sorted[sorted.length - 1]!.toFixed(3)),
  };
}

function makePayload(unit: string, targetBytes: number): string {
  const repeats = Math.ceil(targetBytes / Buffer.byteLength(unit, "utf8"));
  return JSON.stringify(Array.from({ length: repeats }, (_, index) => `${index}:${unit}`));
}

const { values } = parseArgs({
  options: {
    owner: { type: "string" },
    baseline: { type: "string" },
    rounds: { type: "string", default: "15" },
    warmup: { type: "string", default: "3" },
  },
});

const rounds = Number(values.rounds);
const warmup = Number(values.warmup);
assert(Number.isSafeInteger(rounds) && rounds >= 5);
assert(Number.isSafeInteger(warmup) && warmup >= 0);

const ownerUrl = values.owner
  ? pathToFileURL(resolve(values.owner)).href
  : new URL("../../extensions/matrix/src/matrix/chunked-state.ts", import.meta.url).href;
const candidateMod: ChunkedStateModule = await import(ownerUrl);
const chunkJson = candidateMod.chunkMatrixStateJson;
const baselineMod: ChunkedStateModule | undefined = values.baseline
  ? await import(pathToFileURL(resolve(values.baseline)).href)
  : undefined;
const baselineChunkFn = baselineMod?.chunkMatrixStateJson ?? baselineChunkMatrixStateJson;

const MAX_BYTES = 24_000;
const MAX_CHUNKS = 9_999;

const asciiUnit = JSON.stringify({
  room: "!room0000:example.org",
  sender: "@alice:example.org",
  session: "megolm-session-0123456789abcdef",
  payload: "abcdefghijklmnopqrstuvwxyz0123456789".repeat(4),
});
const utf8Unit = JSON.stringify({
  room: "!room-utf8:example.org",
  sender: "@user:example.org",
  body: `Status update: café naïve 日本語 🦞🚀✅ ${"abcdefghij".repeat(12)}`,
});

const workloads = [
  { name: "ascii-1mb", payload: makePayload(asciiUnit, 1_000_000) },
  { name: "ascii-4mb", payload: makePayload(asciiUnit, 4_000_000) },
  { name: "mixed-utf8-1mb", payload: makePayload(utf8Unit, 1_000_000) },
  { name: "mixed-utf8-4mb", payload: makePayload(utf8Unit, 4_000_000) },
];

const stateDir = mkdtempSync(join(os.tmpdir(), "openclaw-matrix-chunked-state-perf-"));

try {
  const store = createCorePluginStateKeyedStore<SnapshotRow>({
    ownerId: "core:matrix-chunked-state-perf",
    namespace: "snapshots",
    maxEntries: 2048,
    env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
  });

  const results = [];

  for (const workload of workloads) {
    const expectedSha256 = createHash("sha256").update(workload.payload).digest("hex");
    for (let index = 0; index < warmup; index += 1) {
      baselineChunkFn(workload.payload, MAX_BYTES, MAX_CHUNKS, "limit");
      chunkJson(workload.payload, MAX_BYTES, MAX_CHUNKS, "limit");
    }

    const baselineSamples: number[] = [];
    const candidateSamples: number[] = [];

    for (let round = 0; round < rounds; round += 1) {
      const runBaseline = () => {
        const start = performance.now();
        const chunks = baselineChunkFn(workload.payload, MAX_BYTES, MAX_CHUNKS, "limit");
        baselineSamples.push(performance.now() - start);
        return chunks;
      };
      const runCandidate = () => {
        const start = performance.now();
        const chunks = chunkJson(workload.payload, MAX_BYTES, MAX_CHUNKS, "limit");
        candidateSamples.push(performance.now() - start);
        return chunks;
      };
      let baseChunks: string[];
      let candChunks: string[];
      if (round % 2 === 0) {
        baseChunks = runBaseline();
        candChunks = runCandidate();
      } else {
        candChunks = runCandidate();
        baseChunks = runBaseline();
      }
      if (round === 0) {
        assert.deepEqual(candChunks, baseChunks);
      }
    }

    const chunks = chunkJson(workload.payload, MAX_BYTES, MAX_CHUNKS, "limit");
    const chunkRows = chunks.map((data, index) => ({
      key: `chunk:${workload.name}:${index}`,
      value: { kind: "snapshot-chunk" as const, index, data },
    }));
    await candidateMod.writeMatrixStateChunks(
      store,
      {
        chunks: chunkRows,
        meta: {
          key: `meta:${workload.name}`,
          value: { kind: "meta" as const, chunkKeys: chunkRows.map((row) => row.key) },
        },
      },
      `chunk:${workload.name}:`,
    );
    const restored = await candidateMod.readMatrixStateChunks(
      store,
      chunkRows.map((row) => row.key),
      "snapshot-chunk",
    );
    assert(restored !== null);
    const restoredSha256 = createHash("sha256").update(restored.join("")).digest("hex");
    assert.equal(restoredSha256, expectedSha256);

    const baselineStats = summarizeSamples(baselineSamples);
    const candidateStats = summarizeSamples(candidateSamples);
    const speedup = baselineStats.medianMs / Math.max(candidateStats.medianMs, 0.001);
    results.push({
      name: workload.name,
      bytes: Buffer.byteLength(workload.payload, "utf8"),
      chunks: chunks.length,
      baseline: baselineStats,
      candidate: candidateStats,
      medianSpeedup: Number(speedup.toFixed(2)),
      sqliteRestoredSha256Match: restoredSha256 === expectedSha256,
    });
  }

  console.log(
    JSON.stringify({
      env: {
        node: process.version,
        platform: `${os.platform()}/${os.arch()}`,
        cpu: os.cpus()[0]?.model ?? "unknown",
        cores: os.cpus().length,
        loadavg: os.loadavg().map((value) => Number(value.toFixed(2))),
      },
      protocol: { rounds, warmup, maxBytes: MAX_BYTES, maxChunks: MAX_CHUNKS },
      workloads: results,
    }),
  );
} finally {
  await closeOpenClawStateDatabaseAsync();
  rmSync(stateDir, { recursive: true, force: true });
}
