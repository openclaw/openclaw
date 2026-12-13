// Isolated Gateway and real sockets. Interleave fresh baseline/candidate processes.
// node --expose-gc --import ./scripts/tsx.mjs scripts/perf/session-row-churn-measure.ts \
//   --state-dir <new-directory> [--owner-ref <parent-sha>] [--mode recall|live|disjoint]
// Recall interleaves one warm archive page and disjoint transcript matches. The
// live control uses only live pages; disjoint alternates two requested archive pages.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { loadavg } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { getHeapStatistics } from "node:v8";
import { transformSync } from "esbuild";
import type { SessionsSearchResult } from "../../packages/gateway-protocol/src/index.ts";
import { expandSessionRowFacts } from "../../packages/gateway-protocol/src/session-row-fields.js";
import { PROTOCOL_VERSION } from "../../packages/gateway-protocol/src/version.ts";
import type { SessionsListResult } from "../../src/gateway/session-utils.types.ts";
import { createGatewayWsClient } from "../lib/gateway-ws-client.ts";
import { generateTeamShapeFixture, parseTeamShapeOptions } from "./team-shape-fixture.ts";

const { values } = parseArgs({
  options: {
    "state-dir": { type: "string" },
    mode: { type: "string", default: "recall" },
    transitions: { type: "string", default: "100" },
    port: { type: "string", default: "42696" },
    "owner-ref": { type: "string" },
  },
});
const { mode, port } = values;
const root = values["state-dir"];
const operations = Number(values.transitions);
assert(root && global.gc && ["live", "disjoint", "recall"].includes(mode));
assert(Number.isSafeInteger(operations) && operations > 0 && operations % 2 === 0);

const focus = { refreshCalls: 0, refreshCpu: 0, createdArchive: 0, createdLive: 0, demoted: 0 };
Object.assign(globalThis, {
  sessionRowChurnRefresh<T>(fn: () => T): T {
    const started = process.threadCpuUsage();
    try {
      return fn();
    } finally {
      const cpu = process.threadCpuUsage(started);
      focus.refreshCpu += cpu.user + cpu.system;
      focus.refreshCalls++;
    }
  },
  sessionRowChurnBuild(archived: boolean) {
    focus[archived ? "createdArchive" : "createdLive"]++;
  },
  sessionRowChurnDemote() {
    focus.demoted++;
  },
});
const injections = new Map<string, readonly (readonly [string, string])[]>([
  [
    "session-row-projection-materialize.ts",
    [
      [
        "function refresh(ids: readonly string[], accepted = false) {",
        "function refresh(ids: readonly string[], accepted = false) { return globalThis.sessionRowChurnRefresh(() => {",
      ],
      ["    });\n  }\n  return {\n    refresh,", "    });\n  }); }\n  return {\n    refresh,"],
    ],
  ],
  [
    "session-row-materialization.ts",
    [
      [
        "  const previous = record.materialized;",
        "  const previous = record.materialized; if (!previous) globalThis.sessionRowChurnBuild(input.entry?.archivedAt !== undefined);",
      ],
    ],
  ],
  [
    "session-row-projection-archive.ts",
    [
      [
        "const cold = records.dematerialize(row);",
        "globalThis.sessionRowChurnDemote(); const cold = records.dematerialize(row);",
      ],
    ],
  ],
]);
// Compile both arms through the same loader. The four changed owners are the only overlay.
const modules = [
  "server-methods/sessions-search-recall.ts",
  "session-row-placement-projection.ts",
  "session-row-prepared-read.ts",
  "session-row-projection-ancestors.ts",
  ...injections.keys(),
];
const sources = new Map(
  modules.map((module) => {
    const filename = `src/gateway/${module}`;
    const url = new URL(`../../${filename}`, import.meta.url);
    let source = values["owner-ref"]
      ? execFileSync("git", ["show", `${values["owner-ref"]}:${filename}`], { encoding: "utf8" })
      : readFileSync(url, "utf8");
    for (const [before, after] of injections.get(module) ?? []) {
      assert(source.includes(before), before);
      source = source.replace(before, after);
    }
    return [url.href, source];
  }),
);
const compiled = new Map(
  [...sources].map(([url, source]) => [
    url,
    transformSync(source, { loader: "ts", format: "esm", target: "esnext" }).code,
  ]),
);
registerHooks({
  load(url, context, next) {
    const source = compiled.get(url);
    return source === undefined
      ? next(url, context)
      : { format: "module", source, shortCircuit: true };
  },
});

const { env, summary } = await generateTeamShapeFixture(
  parseTeamShapeOptions([
    "--state-dir",
    root,
    "--port",
    port,
    "--now",
    "1795880000000",
    "--sessions",
    "2500",
    "--runs",
    "995",
    "--settled-runs",
    "--team-stress",
    "--approvals",
    "0",
    "--cron",
    "0",
    "--projects",
    "0",
    "--transcript-mib",
    "8",
  ]),
);
process.env = env;
if (mode === "recall") {
  const configPath = path.join(root, "openclaw.json");
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  config.tools = { sessions: { visibility: "all" } };
  writeFileSync(configPath, JSON.stringify(config));
}
const { getSessionRowSelectionMetrics } = await import("../../src/infra/gateway-work-metrics.ts");
const { startGatewayServer } = await import("../../src/gateway/server.ts");
const { registerAgentRunContext, clearAgentRunContext } =
  await import("../../src/infra/agent-run-registry.ts");
const { parseAgentSessionKey } = await import("../../src/routing/session-key.ts");
const server = await startGatewayServer(Number(port), {
  bind: "loopback",
  controlUiEnabled: false,
});
const peers: ReturnType<typeof createGatewayWsClient>[] = [];
try {
  for (let i = 0; i < 50; i++) {
    const peer = createGatewayWsClient({ url: `ws://127.0.0.1:${port}` });
    peers.push(peer);
    await peer.waitOpen();
    const connected = await peer.request("connect", {
      minProtocol: PROTOCOL_VERSION,
      maxProtocol: PROTOCOL_VERSION,
      client: { id: "gateway-client", version: "dev", platform: process.platform, mode: "backend" },
      role: "operator",
      scopes: ["operator.admin", "operator.read", "operator.write"],
    });
    assert(connected.ok, JSON.stringify(connected.error));
  }
  async function rpc<T>(index: number, method: string, params: unknown) {
    const result = await peers[index % 50]!.request(method, params, 35_000, { retryStartup: true });
    assert(result.ok, `${method}: ${JSON.stringify(result.error)}`);
    return result.payload as T;
  }
  const live = await rpc<SessionsListResult>(0, "sessions.list", {
    limit: 150,
    archived: false,
    rowMode: "sidebar",
  });
  const active = expandSessionRowFacts(live.sessions, live.sharedFacts).filter(
    (row) => parseAgentSessionKey(row.key) && row.sessionId,
  );
  assert(active.length >= 50, active.length.toString());
  const archive = await rpc<SessionsListResult>(0, "sessions.list", { limit: 100, archived: true });
  assert(archive.sessions.length === 100, JSON.stringify([archive.count, archive.totalCount]));
  async function recall(index: number) {
    const result = await rpc<SessionsSearchResult>(index, "sessions.search", {
      query: "archivechurntoken",
      recall: { requesterAgentId: "main", requesterSessionKey: "agent:main:main" },
      limit: 25,
    });
    return result;
  }
  if (mode === "recall") {
    const seedRows = await rpc<SessionsListResult>(0, "sessions.list", {
      limit: 40,
      offset: 100,
      archived: true,
      agentId: "main",
    });
    assert.equal(seedRows.sessions.length, 40);
    const { persistSessionTranscriptTurn } =
      await import("../../src/config/sessions/session-accessor.transcript-turn.ts");
    for (const [index, row] of seedRows.sessions.entries()) {
      const result = await persistSessionTranscriptTurn(
        { agentId: "main", sessionId: row.sessionId!, sessionKey: row.key },
        {
          updateMode: "none",
          messages: [
            {
              eventId: `archive-churn-${index}`,
              now: 1795880000000 + index,
              message: {
                role: "user",
                content: "archivechurntoken with synthetic test words",
              },
            },
          ],
        },
      );
      assert(result.messages[0]?.appended);
    }
    for (let i = 0; i < 20; i++) {
      const result = await recall(0);
      if (!result.indexing && result.results.length > 0) {
        break;
      }
      await delay(500);
    }
    assert.equal((await recall(0)).results.length, 25);
  }
  const reads: number[] = [];
  const recallReads: number[] = [];
  const digest = createHash("sha256");
  const output: string[] = [];
  const record = (value: unknown) => {
    // snapshotAt comes from the presentation clock and may be packed as a shared fact.
    const json = JSON.stringify(value, (key, field) => {
      if (key === "snapshotAt") {
        return undefined;
      }
      return mode === "live" && key === "updatedAt" ? 0 : field;
    });
    digest.update(json);
    output.push(json);
  };
  const baseArgs = {
    limit: 100,
    archived: mode !== "live",
    rowMode: "sidebar",
    source: "sidebar",
    ...(mode === "recall" ? { agentId: "main" } : {}),
  };
  for (let i = 0; i < 6; i++) {
    await rpc<SessionsListResult>(i, "sessions.list", {
      ...baseArgs,
      offset: mode === "disjoint" ? 100 * (i % 2) : undefined,
    });
  }
  global.gc();
  const load = loadavg();
  const before = getSessionRowSelectionMetrics();
  const counted = { ...focus };
  const phases = {
    run: { created: 0, cpu: 0 },
    list: { created: 0, cpu: 0 },
    recall: { created: 0, cpu: 0 },
  };
  let phaseStart = { ...focus };
  function phase(name: keyof typeof phases) {
    phases[name].created +=
      focus.createdArchive + focus.createdLive - phaseStart.createdArchive - phaseStart.createdLive;
    phases[name].cpu += focus.refreshCpu - phaseStart.refreshCpu;
    phaseStart = { ...focus };
  }
  const start = performance.now();
  const cpu = process.threadCpuUsage();
  const allocated = getHeapStatistics().total_allocated_bytes;
  for (let i = 0; i < operations; i++) {
    const slot = Math.floor(i / 2) % active.length;
    const row = active[slot]!;
    const run = `sessionRowChurn-${slot}`;
    if (i % 2 === 0) {
      registerAgentRunContext(run, {
        sessionKey: row.key,
        sessionId: row.sessionId,
        agentId: parseAgentSessionKey(row.key)!.agentId,
        projectSessionActive: true,
        registeredAt: 1795880000000 + i,
      });
    } else {
      clearAgentRunContext(run);
    }
    await rpc(i, "sessions.patch", { key: row.key, label: `Synthetic run transition ${i}` });
    phase("run");
    if (i % 2 === 1) {
      const at = performance.now();
      const result = await rpc<SessionsListResult>(Math.floor(i / 2), "sessions.list", {
        ...baseArgs,
        offset: mode === "disjoint" ? 100 * (Math.floor(i / 2) % 2) : undefined,
      });
      reads.push(performance.now() - at);
      phase("list");
      const rows = expandSessionRowFacts(result.sessions, result.sharedFacts);
      assert.equal(rows.length, 100);
      record(rows);
      if (mode === "recall") {
        const recallStarted = performance.now();
        const hits = await recall(i);
        recallReads.push(performance.now() - recallStarted);
        phase("recall");
        assert.equal(hits.results.length, 25);
        record(hits);
      }
    }
  }
  const bytes = getHeapStatistics().total_allocated_bytes - allocated;
  const used = process.threadCpuUsage(cpu);
  const elapsedMs = performance.now() - start;
  const after = getSessionRowSelectionMetrics();
  const numeric = ["created", "rebuilt", "skipped", "reused", "deepComparisons"] as const;
  const outcome = Object.fromEntries(
    numeric.map((k) => [k, after.materialization[k] - before.materialization[k]]),
  );
  const counts = Object.fromEntries(
    Object.entries(focus).map(([k, v]) => [k, v - counted[k as keyof typeof focus]]),
  );
  const result = {
    ownerRef: values["owner-ref"] ?? "working tree",
    sourceHash: createHash("sha256")
      .update(JSON.stringify([...sources.values()]))
      .digest("hex"),
    mode,
    operations,
    load,
    elapsedMs,
    cpuMs: (used.user + used.system) / 1000,
    bytes,
    reads: reads.length,
    p95: reads.toSorted((a, b) => a - b)[Math.ceil(reads.length * 0.95) - 1],
    recallP95: recallReads.toSorted((a, b) => a - b)[Math.ceil(recallReads.length * 0.95) - 1],
    digest: digest.digest("hex"),
    outcome,
    counts,
    phases,
    resets: after.resets - before.resets,
    partitions: after.partitionRevisions.map(({ reason, changes }) => [
      reason,
      changes - (before.partitionRevisions.find((p) => p.reason === reason)?.changes ?? 0),
    ]),
    inventory: {
      sessions: summary.sessionCount,
      agents: summary.agentCount,
      archived: archive.totalCount,
    },
  };
  writeFileSync(path.join(root, "result.json"), JSON.stringify(result, null, 2));
  writeFileSync(path.join(root, "output.jsonl"), output.join("\n") + "\n");
  console.log(JSON.stringify(result));
} finally {
  for (const peer of peers) {
    peer.close();
  }
  await server.close();
}
