import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { loadavg } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { PROTOCOL_VERSION } from "../../packages/gateway-protocol/src/version.ts";
import { stopChild } from "../lib/gateway-bench-child.ts";
import { getFreePort } from "../lib/gateway-bench-probes.ts";
import {
  BASE_GATEWAY_BENCH_CONFIG,
  createGatewayBenchEnv,
  summarizeNumbers,
  waitForInitialProbe,
  writeGatewayBenchConfig,
} from "../lib/gateway-bench-runtime.ts";
import { createGatewayWsClient } from "../lib/gateway-ws-client.ts";

const { values } = parseArgs({
  options: {
    root: { type: "string" },
    entry: { type: "string", default: "src/entry.ts" },
    forks: { type: "string", default: "3" },
    turns: { type: "string", default: "3404" },
    "result-bytes": { type: "string", default: "33000" },
    output: { type: "string" },
    "seed-state": { type: "string" },
  },
});

const parentKey = "agent:main:side-chat-fork-parent";
const parentSessionId = "side-chat-fork-parent";
const markerEventId = "stored-payload-marker";
const words = "alpha beta gamma delta epsilon zeta theta lambda sigma omega".split(" ");

function syntheticText(seed: number, bytes: number): string {
  let state = seed >>> 0 || 1;
  const parts: string[] = [];
  let length = 0;
  while (length < bytes) {
    state = (state * 1_103_515_245 + 12_345) >>> 0;
    const word = `${words[state % words.length]}${state % 997}`;
    parts.push(word);
    length += word.length + 1;
  }
  return parts.join(" ");
}

function* parentEvents(turns: number, resultBytes: number) {
  yield { type: "session", version: 3, id: parentSessionId, cwd: "/synthetic" };
  let parentId: string | null = null;
  const at = (index: number) => new Date(Date.UTC(2026, 0, 1) + index * 1000).toISOString();
  for (let turn = 0; turn < turns; turn++) {
    const ids = ["u", "c", "r", "a"].map((kind) => `${kind}${turn}`);
    const callId = `call-${turn}`;
    const messages = [
      { role: "user", content: `Question ${turn}: ${syntheticText(turn, 180)}`, timestamp: 1 },
      {
        role: "assistant",
        content: [{ type: "toolCall", id: callId, name: "read", arguments: { path: `f${turn}` } }],
        provider: "openai",
        model: "gpt-4.1",
        stopReason: "toolUse",
        usage: { input: 100, output: 20, totalTokens: 120 },
        timestamp: 1,
      },
      {
        role: "toolResult",
        toolCallId: callId,
        toolName: "read",
        content: [{ type: "text", text: syntheticText(turn + 1_000_003, resultBytes) }],
        isError: false,
        timestamp: 1,
      },
      {
        role: "assistant",
        content: [{ type: "text", text: syntheticText(turn + 7, 600) }],
        provider: "openai",
        model: "gpt-4.1",
        stopReason: "stop",
        usage: { input: 100, output: 20, totalTokens: 120 },
        timestamp: 1,
      },
    ];
    for (const [index, message] of messages.entries()) {
      const id = ids[index]!;
      yield { type: "message", id, parentId, timestamp: at(turn * 4 + index), message };
      parentId = id;
    }
  }
}

async function seedParent(stateDir: string) {
  const { resolveOpenClawAgentSqlitePath, runOpenClawAgentWriteTransaction } =
    await import("../../src/state/openclaw-agent-db.ts");
  const { replaceSessionEntry } =
    await import("../../src/config/sessions/session-accessor.sqlite-entry.ts");
  const { appendTranscriptEventsInTransaction } =
    await import("../../src/config/sessions/session-accessor.sqlite-transcript-store.ts");
  const { createTranscriptEventInserter } =
    await import("../../src/config/sessions/transcript-payload.ts");
  const storePath = resolveOpenClawAgentSqlitePath({
    agentId: "main",
    env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
  });
  await replaceSessionEntry(
    { agentId: "main", sessionKey: parentKey, storePath },
    { sessionId: parentSessionId, updatedAt: Date.now() },
  );
  runOpenClawAgentWriteTransaction(
    (database) => {
      appendTranscriptEventsInTransaction(
        database,
        { agentId: "main", path: storePath, sessionKey: parentKey, sessionId: parentSessionId },
        parentEvents(Number(values.turns), Number(values["result-bytes"])),
      );
      const turns = Number(values.turns);
      createTranscriptEventInserter(
        database.db,
        parentSessionId,
      )({
        seq: turns * 4 + 1,
        eventJson: JSON.stringify(
          {
            type: "message",
            id: markerEventId,
            parentId: `a${turns - 1}`,
            timestamp: new Date(Date.UTC(2026, 1, 1)).toISOString(),
            message: { role: "user", content: "stored payload marker", timestamp: 1 },
          },
          null,
          2,
        ),
        createdAt: Date.UTC(2026, 1, 1),
      });
    },
    { agentId: "main", path: storePath },
  );
  process.stdout.write(`${JSON.stringify({ storePath })}\n`);
}

if (values["seed-state"]) {
  await seedParent(path.resolve(values["seed-state"]));
  process.exit(0);
}

assert(values.root, "--root must name a new synthetic directory");
const root = path.resolve(values.root);
mkdirSync(root);
const workspace = path.join(root, "workspace");
mkdirSync(workspace);
const forks = Number(values.forks);
assert(Number.isSafeInteger(forks) && forks > 0 && forks <= 20);
const entryArgs = values.entry!.endsWith(".ts")
  ? ["--import", "./scripts/tsx.mjs", values.entry!]
  : [values.entry!];
const configPath = writeGatewayBenchConfig(
  root,
  {
    ...structuredClone(BASE_GATEWAY_BENCH_CONFIG),
    agents: { defaults: { skipBootstrap: true } },
    cron: { enabled: false },
    session: { maintenance: { mode: "warn", maxDiskBytes: false } },
  },
  { agentList: [{ id: "main", workspace }] },
);
const env = createGatewayBenchEnv(root, configPath, { startupTrace: false });
const stateDir = env.OPENCLAW_STATE_DIR!;

const seeding = spawnSync(
  process.execPath,
  [
    "--import",
    "./scripts/tsx.mjs",
    "scripts/perf/side-chat-fork-gateway.mts",
    "--seed-state",
    stateDir,
    "--turns",
    values.turns!,
    "--result-bytes",
    values["result-bytes"]!,
  ],
  { env, encoding: "utf8", timeout: 600_000, maxBuffer: 64 * 1024 * 1024 },
);
writeFileSync(path.join(root, "seed.log"), seeding.stdout + seeding.stderr);
assert.equal(seeding.status, 0, "Seeding failed; inspect seed.log");
const seeded = seeding.stdout.split("\n").find((line) => line.startsWith('{"storePath"'));
assert(seeded, "Seeding did not report its database; inspect seed.log");
const { storePath } = JSON.parse(seeded) as { storePath: string };

const port = await getFreePort();
const logPath = path.join(root, "gateway.log");
const log = openSync(logPath, "w");
let gateway: ChildProcess | undefined;
try {
  gateway = spawn(
    process.execPath,
    [
      ...entryArgs,
      "gateway",
      "run",
      "--port",
      String(port),
      "--bind",
      "loopback",
      "--auth",
      "none",
      "--tailscale",
      "off",
    ],
    { env, detached: process.platform !== "win32", stdio: ["ignore", log, log] },
  );
} finally {
  closeSync(log);
}

const samples: Array<{ fork: number; latencyMs: number; sessionId: string; key: string }> = [];
try {
  const ready = await waitForInitialProbe({
    port,
    path: "/readyz",
    startAt: performance.now(),
    deadlineAt: performance.now() + 180_000,
  });
  assert.equal(ready.status, 200, "Gateway did not become ready; inspect gateway.log");
  const client = createGatewayWsClient({ url: `ws://127.0.0.1:${port}` });
  await client.waitOpen();
  const rpc = async <T,>(method: string, params: unknown) => {
    const response = await client.request(method, params, 600_000);
    assert(response.ok, `${method} failed: ${JSON.stringify(response.error)}`);
    return response.payload as T;
  };
  await rpc("connect", {
    minProtocol: PROTOCOL_VERSION,
    maxProtocol: PROTOCOL_VERSION,
    client: { id: "gateway-client", version: "1.0.0", platform: process.platform, mode: "backend" },
    role: "operator",
    scopes: ["operator.read", "operator.write", "operator.admin"],
    caps: [],
  });
  for (let fork = 0; fork <= forks; fork++) {
    const start = performance.now();
    const created = await rpc<{ key: string; sessionId: string }>("sessions.create", {
      agentId: "main",
      parentSessionKey: parentKey,
      fork: true,
      surface: "side-chat",
    });
    samples.push({
      fork,
      latencyMs: Math.round(performance.now() - start),
      sessionId: created.sessionId,
      key: created.key,
    });
  }
  client.close();
} finally {
  if (gateway) {
    const stopped = await stopChild(gateway, { teardownGraceMs: 60_000 });
    assert.equal(stopped.exitCode, 0, "Gateway did not shut down cleanly");
  }
}

const database = new DatabaseSync(storePath, { readOnly: true });
const inheritedBytes = database
  .prepare(
    "select count(*) as count, sum(event_utf8_bytes) as bytes from transcript_events where session_id = ? and seq > 0",
  )
  .get(parentSessionId) as { count: number; bytes: number };
for (const sample of samples) {
  const child = database
    .prepare(
      "select count(*) as count, sum(event_utf8_bytes) as bytes from transcript_events where session_id = ? and seq > 0",
    )
    .get(sample.sessionId) as { count: number; bytes: number };
  assert.equal(child.count, inheritedBytes.count, `Fork ${sample.fork} lost inherited rows`);
}
const markerText = (sessionId: string) =>
  (
    database
      .prepare(
        "select e.event_json as text from transcript_events e join transcript_event_identities i on i.session_id = e.session_id and i.seq = e.seq where e.session_id = ? and i.event_id = ?",
      )
      .get(sessionId, markerEventId) as { text: string | null } | undefined
  )?.text;
const parentMarker = (
  database
    .prepare("select event_json as text from transcript_events where session_id = ? and seq = ?")
    .get(parentSessionId, Number(values.turns) * 4 + 1) as { text: string | null } | undefined
)?.text;
assert(parentMarker?.includes("\n"), "The parent marker must keep its stored formatting");
const storedPayloadReused = samples.map((sample) => markerText(sample.sessionId) === parentMarker);
database.close();

const gatewayLog = readFileSync(logPath, "utf8").split("\n");
const holds = gatewayLog
  .filter((line) => line.includes("slow SQLite transaction hold"))
  .flatMap((line) => {
    const elapsed = /\belapsedMs=(\d+)/.exec(line)?.[1];
    const operation = /\boperation=(\S+)/.exec(line)?.[1];
    return elapsed ? [{ operation: operation ?? "unknown", elapsedMs: Number(elapsed) }] : [];
  });
const createPhases = gatewayLog
  .filter((line) => line.includes("slow session create"))
  .flatMap((line) => {
    const phases = /\bphaseDurationsMs=(\{[^}]*\})/.exec(line)?.[1];
    if (!phases) {
      return [];
    }
    const parsed = JSON.parse(phases) as Record<string, number>;
    return [Object.fromEntries(Object.entries(parsed).filter(([, ms]) => ms >= 100))];
  });
const measured = samples.slice(1);
const result = {
  entry: values.entry,
  loadavg: loadavg(),
  parent: inheritedBytes,
  latencyMs: measured.map((sample) => sample.latencyMs),
  latency: summarizeNumbers(measured.map((sample) => sample.latencyMs)),
  warmupLatencyMs: samples[0]?.latencyMs,
  storedPayloadReused,
  slowHolds: holds,
  createPhases,
};
const text = `${JSON.stringify(result, null, 2)}\n`;
if (values.output) {
  writeFileSync(values.output, text);
  writeFileSync(`${values.output}.gateway.log`, readFileSync(logPath));
}
process.stdout.write(text);
