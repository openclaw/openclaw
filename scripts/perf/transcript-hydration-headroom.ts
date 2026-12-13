// Uses the same long-history fixture as transcript-broadcast-measure.ts.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { loadavg } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { createGatewayBenchEnv } from "../lib/gateway-bench-runtime.ts";
import { registerPerfOwnerReplacement } from "../lib/perf-owner-replacement.ts";
import { parseStrictIntegerOption } from "../lib/strict-integer-option.ts";

const { values } = parseArgs({
  options: {
    "state-dir": { type: "string" },
    output: { type: "string" },
    revision: { type: "string" },
    rounds: { type: "string", default: "4" },
    "max-mib": { type: "string", default: "64" },
    compaction: { type: "boolean", default: false },
    "count-freezes": { type: "boolean", default: false },
    "hydration-owners-dir": { type: "string" },
    "start-at": { type: "string" },
    "baseline-owners": { type: "boolean", default: false },
  },
});
assert(
  values["state-dir"] && values.output && values.revision,
  "--state-dir, --output and --revision are required",
);
const integer = (raw: string, label: string) =>
  parseStrictIntegerOption({ raw, label, min: 1, fallback: 1 });
const root = path.resolve(values["state-dir"]);
const output = path.resolve(values.output);
mkdirSync(output, { recursive: true });
const seed: {
  sessionCount: number;
  historyTurns: number;
  historyLastTurns?: number;
  historyPayloadBytes?: number;
} = JSON.parse(readFileSync(path.join(root, "reopen-history.json"), "utf8"));
const env = {
  ...createGatewayBenchEnv(path.join(root, "home"), path.join(root, "openclaw.json"), {
    startupTrace: false,
  }),
  OPENCLAW_STATE_DIR: root,
  TMPDIR: path.join(root, "tmp"),
  OPENCLAW_BENCH_WORKER_MEMORY_DIR: output,
  ...(values["baseline-owners"] ? { OPENCLAW_BENCH_TRANSCRIPT_BASELINE_OWNERS: "1" } : {}),
};
process.env = { ...env };
await import("./transcript-worker-memory-preload.ts");
const replaced = values["hydration-owners-dir"]
  ? ["session-transcript-hydration.ts", "transcript-snapshot.ts"].map((name) =>
      registerPerfOwnerReplacement(
        new URL(`../../src/config/sessions/${name}`, import.meta.url).href,
        path.join(values["hydration-owners-dir"]!, name),
      ),
    )
  : [];
const [
  { prepareSessionTranscriptHydration },
  { resolveOpenClawAgentSqlitePath },
  agentDb,
  stateDb,
  lifecycle,
] = await Promise.all([
  import("../../src/config/sessions/session-transcript-hydration.js"),
  import("../../src/state/openclaw-agent-db.paths.js"),
  import("../../src/state/openclaw-agent-db.js"),
  import("../../src/state/openclaw-state-db.js"),
  import("../../src/shared/global-singleton.js"),
]);
assert(
  replaced.every((loaded) => loaded()),
  "Baseline hydration owners were not loaded",
);
const storePath = resolveOpenClawAgentSqlitePath({ agentId: "main", env });
const limits = values.compaction
  ? { compaction: true as const }
  : { maxBytes: integer(values["max-mib"], "--max-mib") * 1024 ** 2, maxEvents: 10_000 };
const rounds = integer(values.rounds, "--rounds");
if (values["start-at"]) {
  const deadline = integer(values["start-at"], "--start-at");
  assert(deadline > Date.now(), "Missed synchronized start");
  await delay(deadline - Date.now());
}
const samples: Array<{
  round: number;
  session: number;
  elapsedMs: number;
  mainCpuMs: number;
  totalCpuMs: number;
  digest: string;
  snapshotDigest: string;
  events: number;
  freezeVisits?: number;
  serializedBytes: number;
}> = [];
const hostLoad = loadavg();
const freeze = Object.freeze;
let freezeVisits = 0;
if (values["count-freezes"]) {
  Object.freeze = new Proxy(freeze, {
    apply(target, receiver, args) {
      freezeVisits++;
      return Reflect.apply(target, receiver, args);
    },
  });
}
try {
  for (let round = 0; round < rounds; round++) {
    for (let index = 0; index < seed.sessionCount; index++) {
      const freezesBefore = freezeVisits;
      const mainBefore = process.threadCpuUsage();
      const totalBefore = process.cpuUsage();
      const started = performance.now();
      const result = await prepareSessionTranscriptHydration(
        {
          agentId: "main",
          sessionId: `reopen-history-${index}`,
          sessionKey: `agent:main:transcript-broadcast-measure-child-${index}`,
          storePath,
          env,
        },
        limits,
      ).read();
      const elapsedMs = performance.now() - started;
      const main = process.threadCpuUsage(mainBefore);
      const total = process.cpuUsage(totalBefore);
      const freezes = freezeVisits - freezesBefore;
      assert.equal(result.kind, "bounded");
      const encode = (_key: string, value: unknown) => (value instanceof Map ? [...value] : value);
      const serialized = JSON.stringify(result, encode);
      const sample = {
        round,
        session: index,
        elapsedMs,
        mainCpuMs: (main.user + main.system) / 1000,
        totalCpuMs: (total.user + total.system) / 1000,
        digest: createHash("sha256").update(serialized).digest("hex"),
        snapshotDigest: createHash("sha256")
          .update(JSON.stringify(result.snapshot, encode))
          .digest("hex"),
        events: result.snapshot.events.length,
        ...(values["count-freezes"] ? { freezeVisits: freezes } : {}),
        serializedBytes: Buffer.byteLength(serialized),
      };
      const previous = samples.find((entry) => entry.session === index);
      if (previous) {
        assert.equal(sample.digest, previous.digest, "Repeated hydration changed its result");
      }
      samples.push(sample);
      console.log(JSON.stringify(sample));
    }
  }
  // Observe natural/idle collection separately; no forced collection contaminates the tasks.
  await delay(3000);
  writeFileSync(
    path.join(output, "result.json"),
    JSON.stringify(
      { revision: values.revision, node: process.version, hostLoad, seed, limits, samples },
      null,
      2,
    ),
  );
} finally {
  Object.freeze = freeze;
  await agentDb.closeOpenClawAgentDatabasesAsync();
  await stateDb.closeOpenClawStateDatabaseAsync();
  await lifecycle.drainGlobalSingletonLifecycleState();
}
