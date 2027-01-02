import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { loadavg, tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { PROTOCOL_VERSION } from "../../packages/gateway-protocol/src/version.ts";
import { isRecord } from "../../packages/normalization-core/src/record-coerce.ts";
import type { OpenClawConfig } from "../../src/config/types.openclaw.js";
import { applyMockOpenAiModelConfig } from "../e2e/lib/fixtures/mock-openai-config.mjs";
import { stopChild } from "../lib/gateway-bench-child.ts";
import { getFreePort } from "../lib/gateway-bench-probes.ts";
import {
  BASE_GATEWAY_BENCH_CONFIG,
  createGatewayBenchEnv,
  waitForInitialProbe,
  writeGatewayBenchConfig,
} from "../lib/gateway-bench-runtime.ts";
import { createGatewayWsClient } from "../lib/gateway-ws-client.ts";
import { waitForTranscriptTurn } from "./transcript-turn-wait.ts";

const { values } = parseArgs({
  options: {
    root: { type: "string" },
    engine: { type: "string", default: "sqlite" },
    connection: { type: "string" },
    prefix: { type: "string", default: "turn_gateway" },
    "sync-fs": { type: "boolean", default: false },
    "directory-census": { type: "boolean", default: false },
    "require-no-sync-directories": { type: "boolean", default: false },
    "global-session": { type: "boolean", default: false },
    exec: { type: "boolean", default: false },
    "store-replay": { type: "string" },
    "expect-replay-body-statements": { type: "string" },
    "warm-followup": { type: "boolean", default: false },
    "workspace-write": { type: "boolean", default: false },
    "state-fixture": { type: "string" },
    turns: { type: "string", default: "3" },
    live: { type: "boolean", default: false },
    sandbox: { type: "boolean", default: false },
    "delay-ms": { type: "string", default: "0" },
    "delay-match": { type: "string", default: "readTtsPrefs" },
    timings: { type: "boolean", default: false },
    allocations: { type: "boolean", default: false },
    profile: { type: "boolean", default: false },
    entry: { type: "string", default: "openclaw.mjs" },
    "steady-ms": { type: "string", default: "0" },
    "settle-ms": { type: "string", default: "0" },
    windows: { type: "string", default: "1" },
  },
});
assert(values.root, "--root must name a new synthetic directory");
assert(values.engine === "sqlite" || values.engine === "postgres");
assert(values.engine !== "postgres" || values.connection, "PostgreSQL needs --connection");
const warmFollowup = values["warm-followup"];
if (warmFollowup) {
  assert(
    !values.live &&
      !values["state-fixture"] &&
      values.engine === "sqlite" &&
      !values.exec &&
      !values["workspace-write"] &&
      !values["sync-fs"],
    "Warm follow-up requires a fresh isolated loopback fixture",
  );
}
const workspaceWrite = values["workspace-write"];
const replayEntries = Number(values["store-replay"] ?? 0);
const expectedIndexedBodyStatements = Number(values["expect-replay-body-statements"] ?? 1);
assert(values["expect-replay-body-statements"] === undefined || replayEntries > 0);
if (values["store-replay"] !== undefined) {
  assert(expectedIndexedBodyStatements === 1 || expectedIndexedBodyStatements === 2);
  assert(Number.isSafeInteger(replayEntries) && replayEntries >= 8 && replayEntries <= 100_000);
  assert(
    values.engine === "sqlite" &&
      !values.connection &&
      !values.live &&
      !values.sandbox &&
      !values["state-fixture"] &&
      !values.exec &&
      !workspaceWrite &&
      !warmFollowup &&
      !values["sync-fs"] &&
      !values["global-session"],
    "Store replay requires a fresh isolated SQLite fixture and a loopback model",
  );
}
assert(!values.exec || !workspaceWrite, "Select one synthetic tool");
assert(
  !(values.exec || workspaceWrite) || !values.live,
  "Synthetic tools require a loopback model",
);
assert(!values["directory-census"] || values["sync-fs"]);
assert(
  !values["require-no-sync-directories"] ||
    (values["directory-census"] &&
      !values.timings &&
      !Number(values["steady-ms"]) &&
      Number(values.turns) > 1),
);
const root = path.resolve(values.root);
mkdirSync(root);
const storedValue = "SYNTHETIC_SAVED_VALUE";
const fixture = values["state-fixture"] && path.resolve(values["state-fixture"]);
const workspace = path.join(fixture || root, "workspace");
if (!fixture) {
  mkdirSync(workspace);
}
const turnCount = Number(values.turns);
assert(Number.isSafeInteger(turnCount) && turnCount > 0 && turnCount <= 30);
const steadyMs = Number(values["steady-ms"]);
assert(Number.isSafeInteger(steadyMs) && steadyMs >= 0);
assert(!steadyMs || (values["sync-fs"] && turnCount > 1));
const windows = Number(values.windows);
assert(Number.isSafeInteger(windows) && windows >= 1 && windows <= 10);
assert(windows === 1 || steadyMs > 0);
const steadyTurns = turnCount - 1;
const totalTurns = turnCount * windows;
const settleMs = Number(values["settle-ms"]);
assert(Number.isSafeInteger(settleMs) && settleMs >= 0);
const probeFetch = (url: string | URL) => fetch(url, { headers: { connection: "close" } });
const sourceEntry = values.entry!.endsWith(".ts");
const entryArgs = sourceEntry ? ["--import", "./scripts/tsx.mjs", values.entry!] : [values.entry!];
const delayMs = Number(values["delay-ms"]);
assert(Number.isSafeInteger(delayMs) && delayMs >= 0 && delayMs <= 1000);
const port = await getFreePort();
const mockPort = await getFreePort();
const probePort = values["sync-fs"] ? await getFreePort() : undefined;
const tracePreload = new URL(
  probePort ? "./sync-fs-turn-preload.mjs" : "../bench-transcript-turn-preload.mjs",
  import.meta.url,
).href;
const config: OpenClawConfig = {
  ...structuredClone(BASE_GATEWAY_BENCH_CONFIG),
  tools: {
    codeMode: replayEntries ? { enabled: true, executor: "node" } : false,
    ...(workspaceWrite || warmFollowup ? { fs: { workspaceOnly: true } } : {}),
  },
  agents: {
    defaults: {
      skipBootstrap: true,
      ...(warmFollowup ? { userTimezone: "America/Los_Angeles" } : {}),
    },
  },
  cron: { enabled: false },
  session: {
    ...(values["global-session"] ? { scope: "global" } : {}),
    maintenance: { mode: "warn", maxDiskBytes: false },
  },
};
applyMockOpenAiModelConfig(config, {
  mockPort,
  modelRef: warmFollowup ? "fixture/gpt-4.1" : "openai/gpt-4.1",
});
if (values.exec || workspaceWrite || warmFollowup || replayEntries) {
  const provider = config.models!.providers!.openai!;
  provider.api = "openai-completions";
  for (const model of provider.models) {
    model.api = "openai-completions";
  }
  if (warmFollowup) {
    config.models = { mode: "replace", providers: { fixture: provider } };
  }
}
if (values.exec) {
  config.tools!.exec = {
    host: values.sandbox ? "sandbox" : "gateway",
    security: "full",
    ask: "off",
  };
}
if (values.live) {
  assert(process.env.OPENAI_API_KEY, "Live proof requires a task-scoped OpenAI key");
  config.models!.providers!.openai!.baseUrl = "https://api.openai.com/v1";
  config.models!.providers!.openai!.request = undefined;
}
if (values.sandbox) {
  config.agents!.defaults!.sandbox = {
    mode: "all",
    scope: "session",
    workspaceAccess: "rw",
    docker: { image: "node:26.15.1-bookworm-slim", network: "none" },
  };
}
config.plugins = warmFollowup
  ? { enabled: false }
  : {
      ...config.plugins,
      entries: {
        ...config.plugins?.entries,
      },
    };
if (values.engine === "postgres") {
  config.database = {
    engine: "postgres",
    postgres: {
      connection: { source: "env", provider: "default", id: "OPENCLAW_BENCH_POSTGRES_CONNECTION" },
      schemaPrefix: values.prefix,
    },
  };
}
const configPath = writeGatewayBenchConfig(root, config, {
  agentList: [{ id: "main", workspace }],
});
const trace = path.join(root, "statements.jsonl");
writeFileSync(trace, "");
const cacheRoot = mkdtempSync(path.join(tmpdir(), "openclaw-turn-gateway-cache-"));
const env = createGatewayBenchEnv(root, configPath, {
  startupTrace: !warmFollowup,
  caseEnv: {
    ...(warmFollowup
      ? { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1", OPENCLAW_SKIP_PROVIDERS: "1" }
      : {}),
    XDG_CACHE_HOME: cacheRoot,
    OPENAI_API_KEY: values.live ? process.env.OPENAI_API_KEY! : "synthetic-localhost-fixture",
    ...(fixture ? { OPENCLAW_STATE_DIR: fixture } : {}),
    ...(values.sandbox && process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}),
    ...(values.sandbox && process.env.DOCKER_CONFIG
      ? { DOCKER_CONFIG: process.env.DOCKER_CONFIG }
      : {}),
    ...(process.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH
      ? { BUN_RUNTIME_TRANSPILER_CACHE_PATH: process.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH }
      : {}),
    ...(values.connection ? { OPENCLAW_BENCH_POSTGRES_CONNECTION: values.connection } : {}),
  },
});
const control = path.join(root, "responses.json");
const children: ChildProcess[] = [];
let gateway: ChildProcess | undefined;
let client: ReturnType<typeof createGatewayWsClient> | undefined;
let cleanupPromise: Promise<unknown> | undefined;
let failure: unknown;
const shutdown: unknown[] = [];
function launch(args: string[], childEnv: NodeJS.ProcessEnv, label: string) {
  const log = openSync(path.join(root, `${label}.log`), "w");
  try {
    const child = spawn(process.execPath, args, {
      env: childEnv,
      detached: process.platform !== "win32",
      stdio: ["ignore", log, log],
    });
    children.push(child);
    return child;
  } finally {
    closeSync(log);
  }
}
function cleanup() {
  return (cleanupPromise ??= (async () => {
    client?.close();
    if (gateway && gateway.exitCode === null) {
      try {
        const result = await stopChild(gateway, { teardownGraceMs: 30_000 });
        shutdown.push(result);
        assert.equal(result.exitCode, 0, "Gateway did not shut down cleanly");
        assert.equal(result.signal, null, "Gateway needed a forced shutdown");
      } catch (error) {
        shutdown.push({ error: String(error) });
        failure ??= error;
      }
    }
    const results = await Promise.allSettled(children.map((child) => stopChild(child)));
    shutdown.push(...results);
    for (const result of results) {
      if (result.status === "rejected") {
        failure ??= result.reason;
      }
    }
    if (results.every((result) => result.status === "fulfilled")) {
      rmSync(cacheRoot, { recursive: true, force: true });
    }
  })());
}
for (const [signal, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
] as const) {
  process.once(signal, () => void cleanup().finally(() => process.exit(code)));
}
const turns: Array<{
  turn: number;
  start: number;
  end: number;
  elapsedMs: number;
  pendingWaits: number;
}> = [];
const filesystem: unknown[] = [];
let history: Array<{ role: string; text: string }> = [];
let receipt:
  | { sessionKey: string; runId: string; start: number; firstAssistantDeltaMs?: number }
  | undefined;
let warmWire: Awaited<ReturnType<typeof measureWarmFollowups>> | undefined;
async function run() {
  const sessionKey = values["global-session"]
    ? "global"
    : replayEntries
      ? "agent:main:transcript-turn-proof"
      : `agent:main:transcript-turn-proof-${path.basename(root)}`;
  const validation = spawnSync(process.execPath, [...entryArgs, "config", "validate", "--json"], {
    env,
    encoding: "utf8",
    timeout: 120_000,
  });
  writeFileSync(path.join(root, "config-validation.log"), validation.stdout + validation.stderr);
  assert.equal(validation.status, 0, "Config validation failed; inspect config-validation.log");
  if (replayEntries) {
    await import("../tsx.mjs");
    const { seedTurnStoreReplay } = await import("./transcript-turn-store-fixture.ts");
    await seedTurnStoreReplay(env, sessionKey, replayEntries, storedValue);
  }
  writeFileSync(control, JSON.stringify({ text: "Synthetic answer 1." }));
  if (!values.live) {
    launch(
      ["scripts/e2e/mock-openai-server.mjs"],
      {
        ...env,
        MOCK_PORT: String(mockPort),
        MOCK_RESPONSE_CONTROL: control,
        MOCK_REQUEST_LOG: path.join(root, "provider-requests.jsonl"),
      },
      "mock",
    );
  }
  const ready = async (targetPort: number, pathname: string) => {
    const result = await waitForInitialProbe({
      port: targetPort,
      path: pathname,
      startAt: performance.now(),
      deadlineAt: performance.now() + 120_000,
    });
    assert.equal(result.status, 200, `Readiness failed for ${pathname}; inspect child logs`);
  };
  if (!values.live) {
    await ready(mockPort, "/health");
  }
  gateway = launch(
    [
      ...(values.profile ? ["--cpu-prof", `--cpu-prof-dir=${root}`] : []),
      ...entryArgs.slice(0, -1),
      ...(sourceEntry && !warmFollowup ? ["--import", tracePreload] : []),
      entryArgs.at(-1)!,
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
    {
      ...env,
      ...(probePort
        ? {
            OPENCLAW_SYNC_FS_PROBE_PORT: String(probePort),
            OPENCLAW_SYNC_FS_PROBE_MODE: values.timings ? "timing" : "trace",
            ...(values["directory-census"] ? { OPENCLAW_SYNC_FS_DIRECTORY_CENSUS: "1" } : {}),
          }
        : warmFollowup
          ? {}
          : { OPENCLAW_TURN_TRACE: trace }),
      NODE_OPTIONS: `--enable-source-maps${sourceEntry || warmFollowup ? "" : ` --import=${tracePreload}`}`,
    },
    "gateway",
  );
  await ready(port, "/readyz");
  const connected = createGatewayWsClient({
    url: `ws://127.0.0.1:${port}`,
    onEvent(event) {
      const p = event.payload;
      if (
        receipt &&
        event.event === "chat" &&
        isRecord(p) &&
        p.state === "delta" &&
        p.sessionKey === receipt.sessionKey &&
        p.runId === receipt.runId &&
        isRecord(p.message) &&
        p.message.role === "assistant" &&
        typeof p.deltaText === "string" &&
        p.deltaText.trim()
      ) {
        receipt.firstAssistantDeltaMs ??= performance.now() - receipt.start;
      }
    },
  });
  client = connected;
  await connected.waitOpen();
  const rpc = async (method: string, params: unknown, timeoutMs = 120_000) => {
    const response = await connected.request(method, params, timeoutMs);
    assert(response.ok, `${method} failed: ${JSON.stringify(response.error)}`);
    return response.payload;
  };
  await rpc("connect", {
    minProtocol: PROTOCOL_VERSION,
    maxProtocol: PROTOCOL_VERSION,
    client: { id: "gateway-client", version: "1.0.0", platform: process.platform, mode: "backend" },
    role: "operator",
    scopes: ["operator.read", "operator.write", "operator.admin"],
    caps: [],
  });
  if (warmFollowup) {
    warmWire = await measureWarmFollowups("agent:main:warm-followup-proof", rpc);
    return;
  }
  if (steadyMs) {
    await rpc("sessions.create", { key: sessionKey, agentId: "main" });
  }
  const expected: typeof history = [];
  let steadyStarted = 0;
  for (let turn = 1; turn <= totalTurns; turn++) {
    const windowTurn = ((turn - 1) % turnCount) + 1;
    if (steadyMs && windowTurn === 1) {
      await rpc("sessions.reset", { key: sessionKey });
      expected.length = 0;
      expected.push({ role: "system", text: "Reset" });
      history = [];
    }
    if (windowTurn === 2 && settleMs) {
      await delay(settleMs);
    }
    const liveFile = `lane2113-payload-${windowTurn}.txt`;
    const liveContent = `SYNTHETIC_FS_TURN_OK_${windowTurn}`;
    if (values.live) {
      writeFileSync(path.join(workspace, liveFile), `${liveContent}\n`);
    }
    const message = values.live
      ? `Turn ${windowTurn}: I just created ${liveFile} in the workspace. Use the read tool to inspect this new file and reply with its exact contents.`
      : `Synthetic prompt ${windowTurn}.`;
    const answer = `Synthetic answer ${windowTurn}.`;
    const execMarker = replayEntries ? storedValue : `SYNTHETIC_EXEC_${windowTurn}`;
    const writeFile = `fixture-${windowTurn}.txt`;
    const toolCall = replayEntries
      ? {
          name: "exec",
          arguments: {
            title: "Load saved value",
            code: 'return await load("key");',
            awaitResults: true,
          },
        }
      : values.exec
        ? { name: "exec", arguments: { command: `printf '%s\\n' ${execMarker}` } }
        : workspaceWrite
          ? { name: "write", arguments: { path: writeFile, content: execMarker } }
          : undefined;
    writeFileSync(control, JSON.stringify({ text: answer, toolCall }));
    if (probePort && (!steadyMs || windowTurn === 2)) {
      const probe = new URL(`http://127.0.0.1:${probePort}/start`);
      probe.searchParams.set("delayMs", String(turn > 1 ? delayMs : 0));
      probe.searchParams.set("match", values["delay-match"]!);
      if (values.allocations) {
        probe.searchParams.set("allocations", "1");
      }
      await probeFetch(probe);
      if (steadyMs) {
        steadyStarted = performance.now();
      }
    }
    const start = performance.timeOrigin + performance.now();
    const started = await rpc("chat.send", {
      sessionKey,
      message,
      idempotencyKey: randomUUID(),
      originatingChannel: "webchat",
      originatingTo: sessionKey,
      originatingAccountId: "default",
    });
    assert(isRecord(started) && started.status === "started" && typeof started.runId === "string");
    const { settled, pendingWaits } = await waitForTranscriptTurn(rpc, started.runId);
    const end = performance.timeOrigin + performance.now();
    assert(
      settled.status === "ok",
      `Turn ${turn} returned agent.wait status ${String(settled.status)}`,
    );
    if (probePort && !steadyMs) {
      filesystem.push({
        turn,
        ...(await (await probeFetch(`http://127.0.0.1:${probePort}/stop`)).json()),
      });
    }
    turns.push({ turn, start, end, elapsedMs: end - start, pendingWaits });
    const result = await rpc("chat.history", { sessionKey, limit: 1_000 });
    assert(isRecord(result) && Array.isArray(result.messages));
    const previousHistoryLength = history.length;
    history = result.messages.map((item: unknown) => {
      assert(isRecord(item) && typeof item.role === "string");
      const text =
        typeof item.content === "string"
          ? item.content
          : Array.isArray(item.content)
            ? item.content
                .map((part: unknown) =>
                  isRecord(part) && typeof part.text === "string" ? part.text : "",
                )
                .join("")
            : "";
      return { role: item.role, text };
    });
    expected.push({ role: "user", text: message }, { role: "assistant", text: answer });
    if (values.live) {
      assert(
        history
          .slice(previousHistoryLength)
          .some((item) => item.role === "toolResult" && item.text.trim() === liveContent),
        "Each live turn must actually read the synthetic file",
      );
      assert.equal(history.at(-1)?.role, "assistant");
      assert(history.at(-1)?.text.trim(), "The live turn must produce a final answer");
    } else if (values.exec || workspaceWrite || replayEntries) {
      const turnStart = replayEntries
        ? history.findLastIndex((item) => item.role === "user" && item.text === message)
        : previousHistoryLength;
      assert(turnStart >= 0, "Expected this turn in the bounded history");
      assert(
        history
          .slice(turnStart)
          .some(
            (item) =>
              item.role === "toolResult" &&
              (workspaceWrite ||
                (replayEntries ? item.text === execMarker : item.text.includes(execMarker))),
          ),
        "Each synthetic tool turn must return a tool result",
      );
      if (workspaceWrite) {
        assert.equal(readFileSync(path.join(workspace, writeFile), "utf8"), execMarker);
      }
      assert.deepEqual(history.at(-1), { role: "assistant", text: answer });
    } else {
      assert.deepEqual(history, expected);
    }
    if (probePort) {
      if (!steadyMs) {
        await probeFetch(`http://127.0.0.1:${probePort}/start`);
      }
      await rpc("sessions.list", { limit: 50, includeActivitySummary: true });
      if (!steadyMs) {
        filesystem.push({
          rowsAfterTurn: turn,
          ...(await (await probeFetch(`http://127.0.0.1:${probePort}/stop`)).json()),
        });
      }
    }
    if (steadyMs && windowTurn > 1) {
      const until = steadyStarted + ((windowTurn - 1) * steadyMs) / steadyTurns;
      await delay(Math.max(0, until - performance.now()));
      if (windowTurn === turnCount) {
        filesystem.push({
          window: Math.floor((turn - 1) / turnCount) + 1,
          steadyTurns,
          ...(await (await probeFetch(`http://127.0.0.1:${probePort}/stop`)).json()),
        });
        writeFileSync(path.join(root, "filesystem.json"), JSON.stringify(filesystem, null, 2));
      }
    }
  }
  if (values["require-no-sync-directories"]) {
    const warmSamples = filesystem.filter(
      (sample) => isRecord(sample) && typeof sample.turn === "number" && sample.turn > 1,
    );
    assert.equal(warmSamples.length, turnCount - 1);
    for (const sample of warmSamples) {
      assert(isRecord(sample) && typeof sample.turn === "number" && Array.isArray(sample.records));
      assert.equal(sample.sawAgentTurn, true, `Warm turn ${sample.turn} was not observed`);
      const offenders = sample.records.filter(
        (record: unknown) =>
          isRecord(record) &&
          typeof record.directoryCount === "number" &&
          typeof record.task === "string" &&
          record.task.startsWith("reply.run_agent_turn"),
      );
      assert.equal(
        offenders.length,
        0,
        `Warm turn ${sample.turn} touched directories synchronously inside reply.run_agent_turn. See evidence.json for call counts and stacks.`,
      );
    }
  }
}
try {
  await run();
} catch (error) {
  failure = error;
} finally {
  await cleanup();
  const events = readFileSync(trace, "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      const event: unknown = JSON.parse(line);
      assert(isRecord(event));
      if (event.source === "native") {
        return [];
      }
      assert(
        typeof event.at === "number" &&
          typeof event.sql === "string" &&
          typeof event.engine === "string" &&
          typeof event.threadId === "number",
      );
      return [
        {
          at: event.at,
          sql: event.sql,
          engine: event.engine,
          threadId: event.threadId,
          durationMs: event.durationMs,
        },
      ];
    });
  function measureIndexedReplay(selected: typeof events) {
    const selectionMs: number[] = [];
    const bodyMs: number[] = [];
    // Only count indexed full replays. Checkpoint suffix reads have no navigation query.
    const reading = new Set<number>();
    for (const { sql, threadId, durationMs } of selected) {
      if (sql.includes("navigation_hint_json")) {
        assert(typeof durationMs === "number" && durationMs >= 0);
        selectionMs.push(durationMs);
        reading.add(threadId);
      } else if (reading.has(threadId)) {
        if (sql === "COMMIT" || sql === "ROLLBACK") {
          reading.delete(threadId);
        } else if (
          sql.includes("openclaw_transcript_payload_decode") &&
          sql.includes('from "transcript_events" where "session_id" = ? and "seq"')
        ) {
          assert(typeof durationMs === "number" && durationMs >= 0);
          bodyMs.push(durationMs);
        }
      }
    }
    return { selectionMs, bodyMs };
  }
  const counts = turns.map((turn) => {
    const selected = events.filter((event) => event.at >= turn.start && event.at <= turn.end);
    const sql = selected.flatMap((event) =>
      event.sql.split(";").filter((part: string) => part.trim()),
    );
    const byThread = [...new Set(selected.map((event) => event.threadId))].map((threadId) => {
      const thread = selected.filter((event) => event.threadId === threadId);
      return {
        threadId,
        statements: thread.flatMap((event) => event.sql.split(";").filter((part) => part.trim()))
          .length,
        trips: thread.filter((event) => event.engine === "postgres").length,
      };
    });
    return {
      turn: turn.turn,
      start: turn.start,
      end: turn.end,
      elapsedMs: turn.elapsedMs,
      pendingWaits: turn.pendingWaits,
      statements: sql.length,
      indexedReplay: replayEntries ? measureIndexedReplay(selected) : undefined,
      trips: selected.filter((event) => event.engine === "postgres").length,
      transactions: sql.filter((statement: string) => /^\s*BEGIN\b/iu.test(statement)).length,
      byThread,
    };
  });
  if (!failure && replayEntries) {
    for (const { turn, indexedReplay } of counts) {
      const expected = turn === 1 ? expectedIndexedBodyStatements : 0;
      if (
        indexedReplay?.selectionMs.length !== (turn === 1 ? 1 : 0) ||
        indexedReplay.bodyMs.length !== expected
      ) {
        failure = new Error(
          `Turn ${turn}: expected ${turn === 1 ? 1 : 0} indexed store selections and ${expected} full-replay body statements, saw ${indexedReplay?.selectionMs.length} and ${indexedReplay?.bodyMs.length}`,
        );
        break;
      }
    }
  }
  const evidence = {
    ...(warmWire ? { warmWire } : {}),
    scope: warmFollowup
      ? "synthetic Chat Completions carrier bytes and WS first-visible delta, no inference"
      : steadyMs
        ? "warm fixed windows: chat.send through agent.wait, history and list reads, plus background work"
        : "wall-window SQL from chat.send through agent.wait; history reads excluded; background work may overlap",
    workload: {
      entry: values.entry,
      steadyMs,
      windows,
      steadyTurns,
      settleMs,
      ...(replayEntries ? { replayEntries, expectedIndexedBodyStatements } : {}),
    },
    engine: values.engine,
    runtime: process.version,
    load: loadavg(),
    counts,
    filesystem,
    history,
    shutdown,
    error: failure instanceof Error ? failure.stack : failure,
  };
  writeFileSync(path.join(root, "evidence.json"), JSON.stringify(evidence, null, 2));
  console.log(
    JSON.stringify({
      ...evidence,
      filesystem: filesystem.map((sample) => {
        assert(isRecord(sample));
        return Object.assign({}, sample, {
          records: Array.isArray(sample.records) ? sample.records.length : undefined,
        });
      }),
    }),
  );
}
if (failure) {
  throw failure instanceof Error ? failure : new Error("Gateway proof failed", { cause: failure });
}

async function measureWarmFollowups(
  sessionKey: string,
  rpc: (method: string, params: unknown, timeoutMs?: number) => Promise<unknown>,
) {
  const phases = ["initial", "follow-up", "stop", "after-stop", "tool", "after-tool"] as const;
  const payload = "Synthetic reading: violet.";
  writeFileSync(path.join(workspace, "reading.txt"), payload);
  await rpc("sessions.subscribe", {});
  await rpc("sessions.messages.subscribe", { key: sessionKey });
  const firstVisibleMs: Array<number | null> = [];
  for (const [i, phase] of phases.entries()) {
    const stop = phase === "stop";
    const answer = `Synthetic answer ${i}.`;
    writeFileSync(
      control,
      JSON.stringify({
        text: answer,
        hold: stop,
        ...(phase === "tool"
          ? { toolCall: { name: "read", arguments: { path: "reading.txt" } } }
          : {}),
      }),
    );
    const runId = randomUUID();
    receipt = { sessionKey, runId, start: performance.now() };
    const sent = await rpc("chat.send", {
      sessionKey,
      message: `Synthetic input: ${phase}.`,
      idempotencyKey: runId,
      deliver: false,
      queueMode: "followup",
      originatingChannel: "webchat",
      originatingTo: sessionKey,
      originatingAccountId: "default",
    });
    assert(isRecord(sent) && sent.runId === runId && sent.status === "started");
    if (stop) {
      const deadline = performance.now() + 30_000;
      while (
        (await (await probeFetch(`http://127.0.0.1:${mockPort}/health`)).json()).requests.selections
          .global !==
        i + 1
      ) {
        assert(performance.now() < deadline, "Held request never reached the loopback provider");
        await delay(20);
      }
      const aborted = await rpc("chat.abort", { sessionKey, runId });
      assert(
        isRecord(aborted) &&
          aborted.aborted === true &&
          Array.isArray(aborted.runIds) &&
          aborted.runIds.includes(runId),
      );
    }
    const { settled } = await waitForTranscriptTurn(rpc, runId);
    if (stop) {
      assert(
        settled.status === "error" &&
          settled.stopReason === "rpc" &&
          receipt.firstAssistantDeltaMs === undefined,
      );
      firstVisibleMs.push(null);
    } else {
      assert(
        settled.status === "ok" &&
          isRecord(settled.terminalReply) &&
          settled.terminalReply.text === answer,
        `Unexpected terminal answer for ${phase}`,
      );
      const deadline = performance.now() + 5_000;
      while (receipt.firstAssistantDeltaMs === undefined) {
        assert(performance.now() < deadline, "Missing visible assistant delta");
        await delay(10);
      }
      firstVisibleMs.push(receipt.firstAssistantDeltaMs);
    }
    const idleDeadline = performance.now() + 10_000;
    for (;;) {
      const page = await rpc("chat.history", { sessionKey, limit: 1 });
      assert(isRecord(page) && isRecord(page.sessionInfo));
      if (page.sessionInfo.hasActiveRun === false) {
        break;
      }
      assert(performance.now() < idleDeadline, "Previous chat turn still active");
      await delay(20);
    }
    receipt = undefined;
  }
  const bodies = readFileSync(path.join(root, "provider-requests.jsonl"), "utf8")
    .trim()
    .split("\n")
    .flatMap((line) => {
      const row = JSON.parse(line);
      if (row.method !== "POST") {
        return [];
      }
      assert(
        row.path === "/v1/chat/completions" && typeof row.body === "string",
        "Unexpected route or truncated mock capture",
      );
      const messages: unknown = JSON.parse(row.body).messages;
      assert(Array.isArray(messages));
      return [messages];
    });
  assert.equal(
    bodies.length,
    phases.length + 1,
    "Expected one request per turn plus the read continuation",
  );
  const tool = phases.indexOf("tool");
  const continuation = bodies[tool + 1]!;
  assert.deepEqual(continuation.slice(0, bodies[tool]!.length), bodies[tool]);
  assert(
    continuation
      .slice(bodies[tool]!.length)
      .some(
        (m) =>
          isRecord(m) &&
          m.role === "tool" &&
          typeof m.content === "string" &&
          m.content.includes(payload),
      ),
    "Missing real read result",
  );
  return phases.map((phase, i) => {
    const messages = bodies[i + Number(i > tool)]!;
    if (phase === "after-stop") {
      assert(
        messages.some(
          (m) =>
            isRecord(m) &&
            m.role === "user" &&
            typeof m.content === "string" &&
            m.content.endsWith("Synthetic input: stop."),
        ),
        "Stopped user input was lost",
      );
    }
    const carriers = messages.flatMap((m) =>
      isRecord(m) &&
      typeof m.content === "string" &&
      m.content.startsWith("OpenClaw runtime context:\n")
        ? [m.content]
        : [],
    );
    assert.equal(carriers.length, i + 1, "Missing retained instruction carrier");
    if (phase === "after-tool") {
      assert(
        carriers.at(-1)!.includes("### Conversation Behavior"),
        "Post-tool guidance must be full",
      );
    }
    const fullCarriers = carriers.filter((c) => c.includes("### Conversation Behavior")).length;
    const renewals = carriers.filter((c) => c.includes("For this turn only, reapply")).length;
    assert(
      fullCarriers > 0 && fullCarriers + renewals === carriers.length,
      "Missing full instruction anchor or unknown carrier",
    );
    return {
      phase,
      newestCarrierBytes: Buffer.byteLength(carriers.at(-1)!),
      fullCarriers,
      renewals,
      providerCalls: phase === "tool" ? 2 : 1,
      firstVisibleMs: firstVisibleMs[i],
    };
  });
}
