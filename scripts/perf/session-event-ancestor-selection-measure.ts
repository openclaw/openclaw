import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { loadavg } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { transformSync } from "esbuild";

const { values } = parseArgs({
  options: {
    baseline: { type: "string" },
    events: { type: "string", default: "350" },
    pace: { type: "string", default: "350" },
    counts: { type: "boolean" },
  },
});
const events = Number(values.events);
const pace = Number(values.pace);
assert(Number.isSafeInteger(events) && events > 0 && pace > 0 && Number.isFinite(pace));

type Phase = "session-rows:select" | "session-rows:consume";
type Sample = {
  phase: Phase;
  ms: number;
  parentReferences: number;
  keyParses: number;
  lineageReads: number;
  referenceReads: number;
};
const samples: Sample[] = [];
let current: Sample | undefined;
Object.assign(globalThis, {
  measureAncestorSelection<T>(phase: Phase, run: () => T): T {
    const sample = {
      phase,
      ms: 0,
      parentReferences: 0,
      keyParses: 0,
      lineageReads: 0,
      referenceReads: 0,
    };
    const previous = current;
    current = sample;
    const start = performance.now();
    try {
      return run();
    } finally {
      sample.ms = performance.now() - start;
      current = previous;
      samples.push(sample);
    }
  },
  countAncestorSelection(field: keyof Omit<Sample, "phase" | "ms">) {
    if (current) {
      current[field]++;
    }
  },
});
const gateway = "src/gateway/";
const ancestors = gateway + "session-row-projection-ancestors.ts";
const records = gateway + "session-row-projection-record.ts";
const placement = gateway + "session-row-placement-projection.ts";
const counters = new Map([
  [
    records,
    [
      "  return selectSessionRowParent(cfg, key, fallbackAgentId, sourcePath, referenced).reference;",
      "parentReferences",
    ],
  ],
  [
    gateway + "session-store-key.ts",
    [
      "  const agentId = normalizeAgentId(\n    parseAgentSessionKey(params.sessionKey)",
      "lineageReads",
    ],
  ],
  [
    gateway + "session-row-projection-identities.ts",
    ["  const ids = byKey.get(ref);", "referenceReads"],
  ],
  [
    "packages/session-url-contract/src/session-key.ts",
    ['  if (!sessionKey.startsWith("agent:")', "keyParses"],
  ],
]);
const sources = new Map(
  [...new Set([ancestors, records, placement, ...counters.keys()])].map((file) => {
    const url = new URL("../../" + file, import.meta.url);
    let source =
      values.baseline && (file === ancestors || file === records)
        ? execFileSync("git", ["show", `${values.baseline}:${file}`], { encoding: "utf8" })
        : readFileSync(url, "utf8");
    const counter = counters.get(file);
    if (counter && values.counts) {
      const [needle, field] = counter;
      assert(needle && field && source.includes(needle));
      source = source.replace(
        needle,
        `  globalThis.countAncestorSelection("${field}");\n${needle}`,
      );
    }
    if (file === placement) {
      const original = 'runWithMainThreadTask(task, selectRows, "session-rows:select")';
      assert(source.includes(original));
      source = source.replaceAll(
        original,
        'runWithMainThreadTask(task, () => globalThis.measureAncestorSelection("session-rows:select", selectRows), "session-rows:select")',
      );
      const consume =
        "            () => {\n              assertActive();\n              const privateIds";
      assert(source.includes(consume));
      source = source.replace(
        consume,
        consume.replace(
          "() => {",
          '() => globalThis.measureAncestorSelection("session-rows:consume", () => {',
        ),
      );
      source = source.replace(
        '            },\n            "session-rows:consume"',
        '            }),\n            "session-rows:consume"',
      );
    }
    return [
      url.href,
      transformSync(source, { loader: "ts", format: "esm", target: "esnext" }).code,
    ];
  }),
);
registerHooks({
  load(url, context, next) {
    const source = sources.get(url);
    return source === undefined
      ? next(url, context)
      : { format: "module", source, shortCircuit: true };
  },
});

const { withOpenClawTestState } = await import("../../src/test-utils/openclaw-test-state.js");
const { createSubagentStoreRunFixture, persistRegistryFixture } =
  await import("../../src/agents/subagents/registry/subagent-registry-state.fixture.test-support.js");
const { writeSessionEntry } =
  await import("../../src/config/sessions/session-accessor.sqlite-entry-store.js");
const { runOpenClawAgentWriteTransaction } = await import("../../src/state/openclaw-agent-db.js");
const { setRuntimeConfigSnapshot } = await import("../../src/config/runtime-snapshot.js");
const { createSessionRowProjection } = await import("../../src/gateway/session-row-projection.js");
const { retainSessionListForegroundWork } =
  await import("../../src/gateway/session-projection-work.js");
const { withPreparedSessionEventRow, drainSessionEventPublications } =
  await import("../../src/gateway/session-event-prepared-row.js");

const shapes = [1, 16, 64].flatMap((depth) =>
  [100, 1000, 10000].flatMap((runs) =>
    [false, true].map((many) => ({
      depth,
      runs,
      many,
      child: `agent:main:subagent:shape-${depth}-${runs}-${many}`,
    })),
  ),
);
const key = (index: number) => `agent:main:ancestor-${index}`;
console.log(
  JSON.stringify({
    baseline: values.baseline,
    counts: values.counts,
    events,
    pace,
    load: loadavg(),
    node: process.version,
  }),
);
await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
  const cfg = { agents: { entries: { main: {} } }, plugins: { enabled: false } };
  setRuntimeConfigSnapshot(cfg);
  const rows = 45000;
  runOpenClawAgentWriteTransaction(
    (database) => {
      const write = (sessionKey: string, archived: boolean, parentSessionKey?: string) =>
        writeSessionEntry(database, sessionKey, {
          sessionId: sessionKey,
          updatedAt: 1,
          label: sessionKey,
          archivedAt: archived ? 1 : undefined,
          parentSessionKey,
        });
      for (let index = 0; index < rows - shapes.length; index++) {
        write(key(index), index >= 64, index > 0 && index < 64 ? key(index - 1) : undefined);
      }
      for (const shape of shapes) {
        write(shape.child, false);
      }
    },
    { agentId: "main" },
  );
  const runs = new Map<string, ReturnType<typeof createSubagentStoreRunFixture>>();
  for (const shape of shapes) {
    for (let index = 0; index < shape.runs; index++) {
      const runId = `${shape.child}-${index}`;
      const requesterSessionKey = key(
        shape.many ? (shape.depth - 1 + index) % 10000 : shape.depth - 1,
      );
      runs.set(
        runId,
        createSubagentStoreRunFixture({
          runId,
          childSessionKey: shape.child,
          requesterSessionKey,
          collect: true,
          swarmRequesterSessionKey: requesterSessionKey,
          expectsCompletionMessage: false,
          completion: { required: false },
          delivery: { status: "not_required" },
        }),
      );
    }
  }
  persistRegistryFixture(runs, [...runs.keys()]);
  const release = retainSessionListForegroundWork();
  const projection = await createSessionRowProjection({ cfg, modelCatalog: [] });
  try {
    await projection.ensureMaterialized();
    const publish = async (shape: (typeof shapes)[number], warm: boolean) => {
      samples.length = 0;
      let ids: string[] | undefined;
      await withPreparedSessionEventRow(projection, shape.child, "main", (_read, ancestry, row) => {
        assert.equal(row?.key, shape.child);
        ids = ancestry?.map((ancestor) => ancestor.key);
      });
      assert.deepEqual(
        ids,
        shape.many
          ? undefined
          : Array.from({ length: shape.depth }, (_, i) => key(shape.depth - i - 1)),
      );
      assert(samples.some((sample) => sample.phase === "session-rows:select"));
      console.log(JSON.stringify({ ...shape, warm, samples }));
    };
    for (const shape of shapes) {
      await publish(shape, false);
    }
    const start = performance.now();
    for (let index = 0; index < events; index++) {
      const wait = start + (index * 60000) / pace - performance.now();
      if (wait > 0) {
        await delay(wait);
      }
      await publish(shapes[index % shapes.length]!, true);
    }
    console.log(
      JSON.stringify({
        elapsedMs: performance.now() - start,
        load: loadavg(),
        memory: process.memoryUsage(),
      }),
    );
  } finally {
    await drainSessionEventPublications(projection);
    projection.dispose();
    release();
  }
});
