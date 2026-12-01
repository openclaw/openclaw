// Isolated archive owner replay with real row records and deterministic pin overlap.
// node --expose-gc --import ./scripts/tsx.mjs scripts/perf/session-row-archive-trim-measure.ts \
//   --base <parent-sha> [--plain] [--readers 1,20,50,110] [--turnover]
// Use --turnover --plain to measure sequential cold exact reads without held pages.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { loadavg } from "node:os";
import { setImmediate as yieldTurn, setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { getHeapStatistics } from "node:v8";
import { transformSync } from "esbuild";
import { buildSubagentSessionListReadIndex } from "../../src/agents/subagents/registry/subagent-registry-read.js";
import type { createSessionRowProjectionArchive } from "../../src/gateway/session-row-projection-archive.js";
import { create, identity, type Row } from "../../src/gateway/session-row-projection-record.js";
import { buildSessionListRowMetadataContext } from "../../src/gateway/session-utils-projection.js";
import {
  materializeSessionRow,
  readSessionRowInputs,
} from "../../src/gateway/session-utils-row.js";

const { values } = parseArgs({
  options: {
    base: { type: "string" },
    plain: { type: "boolean" },
    readers: { type: "string", default: "1,20,50,110" },
    turnover: { type: "boolean" },
  },
});
assert(values.base && global.gc, "Use --base <parent-sha> and --expose-gc");
const readers = values.turnover ? [1] : values.readers.split(",").map(Number);
assert(readers.every((count) => Number.isSafeInteger(count) && count >= 1 && count <= 110));
const modulePath = "src/gateway/session-row-projection-archive.ts";
const owner = new URL(`../../${modulePath}`, import.meta.url);
const sources = {
  base: execFileSync("git", ["show", `${values.base}:${modulePath}`], { encoding: "utf8" }),
  candidate: readFileSync(owner, "utf8"),
};
const cpu = () => {
  const { user, system } = process.threadCpuUsage();
  return user + system;
};
let trimTimes: number[] | undefined;
Object.assign(globalThis, {
  measureArchiveTrim(run: () => void) {
    if (!trimTimes) {
      return run();
    }
    const start = cpu();
    try {
      run();
    } finally {
      trimTimes.push(cpu() - start);
    }
  },
});
const compiled = new Map(
  Object.entries(sources).map(([arm, original]) => {
    const marker = "function trim() {";
    assert(original.includes(marker));
    const source = values.plain
      ? original
      : original.replace(
          marker,
          "function trim() { return globalThis.measureArchiveTrim(trimRows); }\n  function trimRows() {",
        );
    const url = new URL(owner);
    url.searchParams.set("arm", arm);
    return [
      url.href,
      transformSync(source, { loader: "ts", format: "esm", target: "esnext" }).code,
    ];
  }),
);
const hook = registerHooks({
  load(url, context, next) {
    const source = compiled.get(url);
    return source === undefined
      ? next(url, context)
      : { format: "module", source, shortCircuit: true };
  },
});
const factories: Array<typeof createSessionRowProjectionArchive> = [];
try {
  for (const url of compiled.keys()) {
    const module: { createSessionRowProjectionArchive: typeof createSessionRowProjectionArchive } =
      await import(url);
    factories.push(module.createSessionRowProjectionArchive);
  }
} finally {
  hook.deregister();
}

const cfg = { agents: { entries: { main: {}, reviewer: {}, researcher: {}, planner: {} } } };
const agentIds = Object.keys(cfg.agents.entries);
const rowContext = buildSessionListRowMetadataContext({
  now: 1,
  subagentRuns: buildSubagentSessionListReadIndex(1, [], new Map()),
});
const inventory = new Map<string, Row>();
const archived: Array<{ id: string; row: Row }> = [];
for (let i = 0; i < 10_800; i++) {
  const agentId = agentIds[i % agentIds.length]!;
  const key = `agent:${agentId}:synthetic-${i}`;
  const storePath = `/synthetic/${agentId}/sessions.sqlite`;
  const entry = {
    sessionId: `synthetic-${i}`,
    updatedAt: i + 1,
    archivedAt: i < 4_400 ? 1 : undefined,
  };
  const row = create({ key, agentId, storeTarget: { agentId, storePath } }, entry);
  row.entry = entry;
  const id = identity(row);
  inventory.set(id, row);
  if (entry.archivedAt !== undefined) {
    const { inputs } = readSessionRowInputs({
      cfg,
      key,
      agentId,
      storePath,
      entry,
      rowContext,
      now: 1,
      store: {},
      activeModel: null,
      skipTranscriptUsageFallback: true,
      lightweightListRow: true,
    });
    archived.push({ id, row: { ...row, materialized: materializeSessionRow(inputs) } });
  }
}

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const noop = () => {};
const pageSize = 100;
const touches = 1_024;
async function measure(factory: typeof createSessionRowProjectionArchive, count: number) {
  const rows = new Map(inventory);
  const evictions = createHash("sha256");
  const archive = factory({
    rows,
    indexes: { byKey: new Map(), byParent: new Map() },
    dirty: new Set(),
    publishFacts: noop,
    invalidateTranscript: noop,
    put: (row) => rows.set(identity(row), row),
    release: (id) => evictions.update(id),
    invalidateFacts: noop,
    config: () => cfg,
    context: () => rowContext,
    referenced: () => undefined,
  });
  const held = Array.from({ length: values.turnover ? 0 : count }, (_, i) => {
    const page = archive.retainRows();
    const first = (i * pageSize) % archived.length;
    page.update(archived.slice(first, first + pageSize).map(({ id }) => id));
    return page;
  });
  const resident = archived.slice(0, count * pageSize);
  for (const { id, row } of resident) {
    rows.set(id, row);
    archive.describe(row);
  }
  const focus = values.turnover ? archived.slice(pageSize) : resident.slice(-touches);
  function poll(index: number) {
    const { id, row } = focus[index % focus.length]!;
    const read = archive.retainRows();
    read.update([id]);
    if (values.turnover) {
      rows.set(id, row);
    }
    archive.describe(row);
    read.release();
  }
  for (let i = 0; i < 20; i++) {
    poll(i);
  }
  global.gc!();
  const stalls: number[] = [];
  const cycles: Array<{ pollUs: number; burstUs: number; pollTrimUs: number[] }> = [];
  const samples: number[] = [];
  const before = getHeapStatistics().total_allocated_bytes;
  const cpuStart = cpu();
  const load = loadavg();
  for (let i = 0; i < 3; i++) {
    await yieldTurn();
    const at = performance.now();
    const timer = delay(1).then(() => stalls.push(performance.now() - at - 1));
    trimTimes = samples;
    const first = samples.length;
    const pollStart = cpu();
    poll(i);
    const pollUs = cpu() - pollStart;
    const pollTrimUs = samples.slice(first);
    const burstStart = cpu();
    for (let j = 0; j < touches; j++) {
      if (values.turnover) {
        poll(i * touches + j);
      } else {
        archive.describe(focus[j % focus.length]!.row);
      }
    }
    cycles.push({ pollUs, burstUs: cpu() - burstStart, pollTrimUs });
    trimTimes = undefined;
    await timer;
  }
  const cpuMs = (cpu() - cpuStart) / 1_000;
  const allocatedBytes = getHeapStatistics().total_allocated_bytes - before;
  for (const page of held) {
    page.release();
  }
  const retained = [...rows.values()].filter((row) => row.materialized).map(identity);
  assert.equal(retained.length, pageSize);
  samples.sort((a, b) => a - b);
  const percentile = (p: number) => samples[Math.ceil(samples.length * p) - 1];
  return {
    count,
    resident: resident.length,
    touches,
    cpuMs,
    allocatedBytes,
    cycles,
    load,
    trimCalls: samples.length,
    trimMedianUs: percentile(0.5),
    trimP95Us: percentile(0.95),
    trimMaxUs: samples.at(-1),
    delaysMs: stalls,
    stallTotalMs: stalls.filter((ms) => ms > 100).reduce((sum, ms) => sum + ms, 0),
    receipt: evictions.update(JSON.stringify(retained)).digest("hex"),
  };
}

for (const count of readers) {
  let receipt: string | undefined;
  for (let pair = -1; pair <= 5; pair++) {
    const arms = pair <= 0 ? [0] : pair % 2 ? [0, 1] : [1, 0];
    for (const arm of arms) {
      const measurement = await measure(factories[arm]!, count);
      receipt ??= measurement.receipt;
      assert.equal(
        measurement.receipt,
        receipt,
        "Evictions and retained rows must match the baseline",
      );
      const source = arm === 0 ? sources.base : sources.candidate;
      console.log(
        JSON.stringify({
          arm,
          pair,
          plain: Boolean(values.plain),
          hash: sha256(source),
          ...measurement,
        }),
      );
    }
  }
}
