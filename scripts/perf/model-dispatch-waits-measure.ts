import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { loadavg } from "node:os";
import path from "node:path";
import { finished } from "node:stream/promises";
import { parseArgs } from "node:util";
import type { OpenClawConfig } from "../../src/config/types.openclaw.js";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { getFreePort } from "../lib/gateway-bench-probes.ts";
import { BASE_GATEWAY_BENCH_CONFIG, createGatewayBenchEnv } from "../lib/gateway-bench-runtime.ts";
import { listenOnLoopback } from "../lib/loopback-listen.ts";
import { seedTeamShapeSessions } from "./team-shape-sessions.ts";

const { values } = parseArgs({
  options: {
    output: { type: "string" },
    sessions: { type: "string", default: "24" },
    entries: { type: "string", default: "160" },
  },
});
assert(values.output, "--output must name a new synthetic directory");
const directory = path.resolve(values.output);
const sessions = Number(values.sessions);
const entries = Number(values.entries);
assert(Number.isInteger(sessions) && sessions >= 1 && sessions <= 50);
assert(Number.isInteger(entries) && entries >= 1 && entries <= 400);
mkdirSync(directory);
for (const name of ["home", "workspace", "tmp"]) {
  mkdirSync(path.join(directory, name));
}
const port = await getFreePort();
const configPath = path.join(directory, "openclaw.json");
const logPath = path.join(directory, "gateway.log");
const token = randomBytes(32).toString("hex");
const model = "gpt-4.1";
let mockRequests = 0;
let releaseResponses: Promise<void> | undefined;
let recordRequest: (() => void) | undefined;
const provider = createServer((request, response) => {
  if (request.method !== "POST" || request.url !== "/v1/responses") {
    response.writeHead(404).end();
    return;
  }
  request.resume();
  void finished(request)
    .then(async () => {
      const index = ++mockRequests;
      recordRequest?.();
      await releaseResponses;
      writeOpenAiResponsesText(response, {
        text: "Synthetic result.",
        messageId: `msg_${index}`,
        responseId: `resp_${index}`,
        usage: { input_tokens: 30_000, output_tokens: 4, total_tokens: 30_004 },
      });
    })
    .catch(() => response.destroy());
});
await listenOnLoopback(provider);
const address = provider.address();
assert(address && typeof address !== "string");
const config = {
  ...BASE_GATEWAY_BENCH_CONFIG,
  logging: { level: "trace", consoleLevel: "warn", file: logPath },
  gateway: {
    ...BASE_GATEWAY_BENCH_CONFIG.gateway,
    auth: { mode: "token", token },
    controlUi: { enabled: false, allowedOrigins: [`http://127.0.0.1:${port}`] },
  },
  plugins: { allow: ["openai"], entries: { openai: { enabled: true } }, slots: { memory: "none" } },
  agents: {
    defaults: {
      workspace: path.join(directory, "workspace"),
      skipBootstrap: true,
      model: { primary: `openai/${model}` },
      utilityModel: "",
      maxConcurrent: sessions,
    },
  },
  models: {
    mode: "replace",
    providers: {
      openai: {
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        api: "openai-responses",
        apiKey: "synthetic-dispatch-provider-key",
        models: [
          {
            id: model,
            name: "Synthetic loopback",
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 500_000,
            maxTokens: 2048,
          },
        ],
      },
    },
  },
  cron: { enabled: false },
} satisfies OpenClawConfig;
writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
process.env = createGatewayBenchEnv(path.join(directory, "home"), configPath, {
  startupTrace: false,
  caseEnv: {
    OPENCLAW_STATE_DIR: directory,
    OPENCLAW_SKIP_CHANNELS: "1",
    TMPDIR: path.join(directory, "tmp"),
  },
});
const warmupKey = "agent:main:dispatch-warmup";
const keys = Array.from({ length: sessions }, (_, index) => `agent:main:dispatch-bench-${index}`);
await seedTeamShapeSessions({
  stateDir: directory,
  now: Date.now(),
  seed: 3131,
  transcriptBytes: 0,
  sessions: sessions + 1,
  retainedRuns: 0,
  longTranscriptEntries: entries,
  longTranscriptSessions: sessions + 1,
  chatStartupSessions: sessions + 1,
  sessionKeys: [warmupKey, ...keys],
});
const { startGatewayServer } = await import("../../src/gateway/server.js");
const { GatewayClient } = await import("../../src/gateway/client.js");
const { flushLogger } = await import("../../src/logging/logger.js");
const { abortable } = await import("../../src/agents/embedded-agent-runner/run/abortable.js");
const server = await startGatewayServer(port, { bind: "loopback", controlUiEnabled: false });
const ready = Promise.withResolvers<void>();
const client = new GatewayClient({
  url: `ws://127.0.0.1:${port}`,
  token,
  origin: `http://127.0.0.1:${port}`,
  clientName: "openclaw-control-ui",
  mode: "webchat",
  platform: "web",
  instanceId: "synthetic-dispatch-bench",
  scopes: ["operator.admin"],
  requestTimeoutMs: 120_000,
  onHelloOk: () => ready.resolve(),
  onConnectError: ready.reject,
});
function send(sessionKey: string, runId: string) {
  return client.request<{ runId: string }>("chat.send", {
    sessionKey,
    message: "Summarize the synthetic task.",
    idempotencyKey: runId,
  });
}
async function waitForRun({ runId }: { runId: string }) {
  const settled = await client.request<{ status: string }>("agent.wait", {
    runId,
    timeoutMs: 110_000,
  });
  assert.equal(settled.status, "ok", JSON.stringify(settled));
}
const runIds = keys.map((_, index) => `dispatch-measure-${index}`);
const waitingResponses = Promise.withResolvers<void>();
try {
  client.start();
  await ready.promise;
  await waitForRun(await send(warmupKey, "dispatch-warmup"));
  assert.equal(mockRequests, 1);
  const arrivals = Promise.withResolvers<ReturnType<typeof process.threadCpuUsage>>();
  releaseResponses = waitingResponses.promise;
  const hostLoad = loadavg();
  const before = process.threadCpuUsage();
  recordRequest = () => {
    if (mockRequests === sessions + 1) {
      arrivals.resolve(process.threadCpuUsage(before));
    }
  };
  const burst = Promise.all(keys.map((key, index) => send(key, runIds[index]!)));
  const [cpu, acknowledgements] = await abortable(
    AbortSignal.timeout(110_000),
    Promise.all([arrivals.promise, burst]),
  );
  waitingResponses.resolve();
  await Promise.all(acknowledgements.map(waitForRun));
  assert.equal(mockRequests, sessions + 1, "Exactly one model request per start");
  await flushLogger();
  const lines = readFileSync(logPath, "utf8").split("\n");
  const requiredWaits = [
    "prompt-preflight",
    "prompt-submission",
    "agent-loop-context",
    "stream-history-transform",
    "transcript-persistence",
    "token-pressure",
    "prompt-cache",
    "context-accounting",
    "compaction-check",
    "provider-request-preparation",
  ];
  const samples = runIds.map((runId) => {
    const line = lines.find(
      (entry) =>
        entry.includes("prep stages:") &&
        entry.includes(`runId=${runId} `) &&
        entry.includes("phase=model-dispatch "),
    );
    const start = line?.match(/(?:stages=|,)stream-setup:\d+ms@(\d+)ms/);
    const dispatch = line?.match(/(?:stages=|,)model-dispatch:(\d+)ms@(\d+)ms/);
    assert(dispatch, `Missing first-model dispatch timing for ${runId}`);
    assert(start, `Missing stream setup timing for ${runId}`);
    const waits = Object.fromEntries(
      [...line!.matchAll(/(model-dispatch\.[\w-]+):(\d+)ms/g)].map((match) => [
        match[1],
        Number(match[2]),
      ]),
    );
    for (const name of requiredWaits) {
      assert(Object.hasOwn(waits, `model-dispatch.${name}`), `Missing ${name} timing for ${runId}`);
    }
    return {
      runId,
      dispatchMs: Number(dispatch[1]),
      streamToModelMs: Number(dispatch[2]) - Number(start[1]),
      waits,
    };
  });
  const summary = {
    sessions,
    entries,
    hostLoad,
    mainThreadCpuMsPerStart: (cpu.user + cpu.system) / 1000 / sessions,
    samples,
  };
  writeFileSync(path.join(directory, "summary.json"), JSON.stringify(summary, null, 2));
} finally {
  waitingResponses.resolve();
  await client.stopAndWait();
  await server.close();
  provider.close();
}
