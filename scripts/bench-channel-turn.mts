import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  renameSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { json } from "node:stream/consumers";
import { setImmediate as immediate, setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { isRecord as isJsonRecord } from "@openclaw/normalization-core/record-coerce";
import { startQaBusServer, createQaBusState } from "../extensions/qa-lab/bus-api.ts";
import type { AnyAgentTool } from "../src/agents/agent-tools.types.js";
import type { ToolHandlerContext } from "../src/agents/embedded-agent-subscribe.handlers.types.js";
import type { OpenClawConfig } from "../src/config/types.openclaw.js";
import { applyMockOpenAiModelConfig } from "./e2e/lib/fixtures/mock-openai-config.mjs";
import { readMockUserText } from "./e2e/lib/mock-inference-facts.ts";
import { stopChild } from "./lib/gateway-bench-child.ts";
import { getFreePort } from "./lib/gateway-bench-probes.ts";
import {
  controlGatewayProfile,
  measureGatewayCpuUsage,
  readGatewayCpuUsage,
  readGatewayResources,
  type GatewayCpuUsage,
  type GatewayResourceSnapshot,
} from "./lib/gateway-bench-profile.ts";
import {
  BASE_GATEWAY_BENCH_CONFIG,
  buildGatewayBenchChildArgs,
  createGatewayBenchEnv,
  waitForInitialProbe,
  writeGatewayBenchConfig,
} from "./lib/gateway-bench-runtime.ts";
const { values } = parseArgs({
  options: {
    entry: { type: "string", default: "dist/entry.js" },
    "mcp-list-delay-ms": { type: "string" },
    "fresh-chats": { type: "boolean", default: false },
    "mcp-first-ever": { type: "boolean", default: false },
    "state-dir": { type: "string" },
    "workspace-dir": { type: "string" },
    help: { type: "boolean", short: "h" },
    resources: { type: "boolean", default: false },
    "after-idle": { type: "boolean", default: false },
    voice: { type: "boolean", default: false },
    "cpu-profile": { type: "boolean", default: false },
    "tool-invocations": { type: "boolean", default: false },
    "tool-argument-bytes": { type: "string", default: "65536" },
    "tool-progress-events": { type: "string", default: "500" },
    "tool-calls": { type: "string", default: "200" },
    "tool-samples": { type: "string", default: "5" },
    "tool-start-file": { type: "string" },
    "tool-interval-ms": { type: "string", default: "100" },
    "tool-gc-log": { type: "string" },
    "tool-args-chars": { type: "string", default: "0" },
  },
});
if (values.help) {
  console.log(
    "Usage: node --import ./scripts/tsx.mjs scripts/bench-channel-turn.mts [--entry dist/entry.js] [--after-idle] [--voice] [--fresh-chats] [--tool-args-chars N]\nRuns one cold and ten warmed QA-channel turns with an isolated local mock provider. --after-idle waits 30 seconds after readiness before the first turn. --voice attaches a 1 s synthetic WAV voice note to each turn with a local CLI audio model in tools.media.models so media understanding runs end-to-end without external providers. --fresh-chats uses a distinct direct conversation for every turn and waits 30 seconds between the first two. --mcp-list-delay-ms=-1|3000|0 uses a successful seed catalog then ten fresh-session sends against a hung, slow, or healthy MCP fixture. --mcp-first-ever also delays the seed listing.\nWith --tool-args-chars, each turn first streams a Chat Completions write call carrying N content characters.\nOr use --tool-invocations [--tool-argument-bytes 65536] [--tool-progress-events 500] [--tool-calls 200] [--tool-samples 5] [--tool-interval-ms 100] --tool-gc-log <stdout-log> with --expose-gc --trace-gc-nvp, redirecting stdout to that log, for real tool-owner allocation, promotion, GC and latency measurements without a Gateway.",
  );
  process.exit(0);
}
if (values["tool-invocations"]) {
  await measureToolInvocations();
  process.exit(0);
}
const mcpListDelayMs =
  values["mcp-list-delay-ms"] === undefined ? undefined : Number(values["mcp-list-delay-ms"]);
if (
  mcpListDelayMs !== undefined &&
  (!Number.isSafeInteger(mcpListDelayMs) || mcpListDelayMs < -1)
) {
  throw new Error("--mcp-list-delay-ms requires -1 or a non-negative integer");
}
let mcpLists = 0;
const mcp =
  mcpListDelayMs === undefined
    ? undefined
    : createServer((req, res) => {
        void (async () => {
          if (req.method !== "POST") {
            res.writeHead(req.method === "DELETE" ? 204 : 405).end();
            return;
          }
          const message = (await json(req)) as {
            id?: number | string;
            method: string;
            params?: { protocolVersion?: string };
          };
          let result: unknown;
          if (message.method === "initialize") {
            result = {
              protocolVersion: message.params?.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: "synthetic-catalog", version: "1" },
            };
          } else if (message.method === "tools/list") {
            if (++mcpLists > 1 || values["mcp-first-ever"]) {
              if (mcpListDelayMs === -1) {
                return;
              }
              await delay(mcpListDelayMs);
            }
            result = {
              tools: [
                {
                  name: "probe",
                  description: "Read a synthetic fact.",
                  inputSchema: { type: "object" },
                },
              ],
            };
          } else {
            res.writeHead(202).end();
            return;
          }
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
        })().catch(() => res.writeHead(500).end());
      });
const toolArgsChars = Number(values["tool-args-chars"]);
if (!Number.isSafeInteger(toolArgsChars) || toolArgsChars < 0) {
  console.error("--tool-args-chars must be a non-negative integer");
  process.exit(2);
}
const toolCallSource = readFileSync(new URL(import.meta.url), "utf8");
const toolCallContent = toolCallSource
  .repeat(Math.ceil(toolArgsChars / toolCallSource.length))
  .slice(0, toolArgsChars);
const SYNTHETIC_VOICE_TRANSCRIPT_PREFIX = "Synthetic voice note transcript for benchmark turn";
const SYNTHETIC_VOICE_TRANSCRIPT_PATTERN = new RegExp(
  `${SYNTHETIC_VOICE_TRANSCRIPT_PREFIX} (\\d+)\\.`,
  "g",
);
const SYNTHETIC_VOICE_MARKER_PREFIX = "OPENCLAW_BENCH_TURN_";
const SYNTHETIC_VOICE_MARKER_SUFFIX = "_END";
function buildSyntheticVoiceWavBase64(turnIndex: number): string {
  const sampleRate = 16000;
  const numChannels = 1;
  const bitsPerSample = 16;
  const dataBytes = sampleRate * numChannels * (bitsPerSample / 8);
  const marker = Buffer.from(
    `${SYNTHETIC_VOICE_MARKER_PREFIX}${turnIndex}${SYNTHETIC_VOICE_MARKER_SUFFIX}\0`,
    "ascii",
  );
  const icmtChunkSize = marker.length;
  const icmtPad = icmtChunkSize % 2;
  const listPayloadBytes = 4 + 4 + 4 + icmtChunkSize + icmtPad;
  const buffer = Buffer.alloc(44 + dataBytes + 8 + listPayloadBytes);
  buffer.write("RIFF", 0, "ascii");
  buffer.writeUInt32LE(36 + dataBytes + 8 + listPayloadBytes, 4);
  buffer.write("WAVE", 8, "ascii");
  buffer.write("fmt ", 12, "ascii");
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(numChannels, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * numChannels * (bitsPerSample / 8), 28);
  buffer.writeUInt16LE(numChannels * (bitsPerSample / 8), 32);
  buffer.writeUInt16LE(bitsPerSample, 34);
  buffer.write("data", 36, "ascii");
  buffer.writeUInt32LE(dataBytes, 40);
  const listOffset = 44 + dataBytes;
  buffer.write("LIST", listOffset, "ascii");
  buffer.writeUInt32LE(listPayloadBytes, listOffset + 4);
  buffer.write("INFO", listOffset + 8, "ascii");
  buffer.write("ICMT", listOffset + 12, "ascii");
  buffer.writeUInt32LE(icmtChunkSize, listOffset + 16);
  marker.copy(buffer, listOffset + 20);
  return buffer.toString("base64");
}
function readCurrentTurnUserText(line: string): string | undefined {
  let entry: unknown;
  try {
    entry = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isJsonRecord(entry) || typeof entry.body !== "string") {
    return undefined;
  }
  if (
    isJsonRecord(entry.inferenceFacts) &&
    (entry.inferenceFacts.purpose === "activity-recap" ||
      entry.inferenceFacts.purpose === "session-observer")
  ) {
    return undefined;
  }
  let body: unknown;
  try {
    body = JSON.parse(entry.body);
  } catch {
    return undefined;
  }
  if (!isJsonRecord(body)) {
    return undefined;
  }
  const items = Array.isArray(body.input)
    ? body.input
    : Array.isArray(body.messages)
      ? body.messages
      : [];
  for (const item of items.toReversed()) {
    const text = readMockUserText(item);
    if (text !== undefined) {
      return text;
    }
  }
  return undefined;
}
const output = mkdtempSync(path.join(tmpdir(), "sqlmeasure-channel-"));
const fixture = values["state-dir"]
  ? path.resolve(values["state-dir"])
  : path.join(output, "fixture");
mkdirSync(fixture, { recursive: true });
type TurnIdentity = { phase: string; turnId: string };
type TurnEvidence = TurnIdentity & {
  key: string;
  messageId: string;
  firstOutboundMs: number;
  finalOutboundMs: number;
  settledMs: number;
  outboundMessages: number;
  cpu?: GatewayCpuUsage;
  result: { status: "ok" };
  outboundId: string;
};
const evidence: {
  output: string;
  harnessVersion: string;
  toolArgsChars: number;
  phases: { phase: string; start: number; end: number }[];
  turns: TurnEvidence[];
  children: { name: string; pid: number }[];
  ports?: { port: number; mockPort: number };
  ready?: unknown;
  shutdown?: [number | null, NodeJS.Signals | null];
  bus?: unknown;
  resources?: { before: GatewayResourceSnapshot; after: GatewayResourceSnapshot };
  voice?: {
    enabled: boolean;
    turnsWithCurrentTranscript: number;
    missingTurnIndexes: number[];
    ambiguousTurnIndexes: number[];
    turnRequests: number;
    totalRequests: number;
    totalTurns: number;
  };
  ok?: boolean;
  error?: string;
} = {
  output,
  harnessVersion: "2.0.0-channel.1",
  toolArgsChars,
  phases: [],
  turns: [],
  children: [],
};
const children: ChildProcess[] = [];
const traces: Record<string, TurnIdentity> = {};
const messages: Record<string, TurnIdentity> = {};
let phase = "01.boot";
let phaseStart = Date.now();
let bus: Awaited<ReturnType<typeof startQaBusServer>> | undefined;
let gateway: ChildProcess | undefined;
let interrupted = false;
let cleanupPromise: Promise<void> | undefined;
function save() {
  writeFileSync(path.join(output, "evidence.json"), JSON.stringify(evidence, null, 2));
}
function cleanup() {
  return (cleanupPromise ??= (async () => {
    try {
      await Promise.all(
        children.map((child) => stopChild(child, { teardownGraceMs: 10000, killGraceMs: 2000 })),
      );
    } finally {
      mcp?.closeAllConnections();
      mcp?.close();
      await bus?.stop();
      evidence.phases.push({ phase, start: phaseStart, end: Date.now() });
      save();
    }
  })());
}
function interrupt(signal: "SIGINT" | "SIGTERM") {
  if (interrupted) {
    return;
  }
  interrupted = true;
  evidence.ok = false;
  evidence.error = `Interrupted by ${signal}`;
  void cleanup().finally(() => process.exit(signal === "SIGINT" ? 130 : 143));
}
const onSigint = () => interrupt("SIGINT");
const onSigterm = () => interrupt("SIGTERM");
process.on("SIGINT", onSigint);
process.on("SIGTERM", onSigterm);
function setPhase(next: string) {
  evidence.phases.push({ phase, start: phaseStart, end: Date.now() });
  phase = next;
  phaseStart = Date.now();
  writeFileSync(path.join(output, "phase.new"), phase);
  renameSync(path.join(output, "phase.new"), path.join(output, "phase"));
  console.log("PHASE", phase);
  save();
}
function launch(args: string[], env: NodeJS.ProcessEnv, name: string, ipc = false) {
  if (interrupted) {
    throw new Error("Benchmark interrupted");
  }
  const out = createWriteStream(path.join(output, name + ".log"));
  const child = spawn(process.execPath, args, {
    cwd: process.cwd(),
    env,
    stdio: ipc ? ["ignore", "pipe", "pipe", "ipc"] : ["ignore", "pipe", "pipe"],
    detached: true,
  });
  child.stdout?.pipe(out);
  child.stderr?.pipe(out);
  children.push(child);
  if (child.pid === undefined) {
    throw new Error(`Failed to spawn ${name}`);
  }
  evidence.children.push({ name, pid: child.pid });
  save();
  return child;
}
function publish(file: string, value: unknown) {
  const target = path.join(output, file);
  writeFileSync(target + ".new", JSON.stringify(value));
  renameSync(target + ".new", target);
}
writeFileSync(path.join(output, "phase"), phase);
console.log("OUTPUT", output);
try {
  mcp?.listen(0, "127.0.0.1");
  if (mcp) {
    await once(mcp, "listening");
  }
  const port = await getFreePort();
  const mockPort = await getFreePort();
  evidence.ports = { port, mockPort };
  const state = createQaBusState();
  bus = await startQaBusServer({ state });
  const cfg: OpenClawConfig = structuredClone(BASE_GATEWAY_BENCH_CONFIG);
  cfg.tools = { codeMode: false };
  if (values.voice) {
    const voiceTranscriber = path.join(output, "voice-transcribe.sh");
    writeFileSync(
      voiceTranscriber,
      [
        "#!/bin/sh",
        `marker=$(LC_ALL=C grep -ao '${SYNTHETIC_VOICE_MARKER_PREFIX}[0-9][0-9]*${SYNTHETIC_VOICE_MARKER_SUFFIX}' "$1" | head -n 1)`,
        `turn=\${marker#${SYNTHETIC_VOICE_MARKER_PREFIX}}`,
        `turn=\${turn%${SYNTHETIC_VOICE_MARKER_SUFFIX}}`,
        'if [ -z "$turn" ]; then',
        '  echo "missing benchmark turn marker in $1" >&2',
        "  exit 1",
        "fi",
        `printf '%s %s.\\n' '${SYNTHETIC_VOICE_TRANSCRIPT_PREFIX}' "$turn"`,
        "",
      ].join("\n"),
    );
    chmodSync(voiceTranscriber, 0o755);
    cfg.tools = {
      ...cfg.tools,
      media: {
        audio: { enabled: true },
        models: [
          {
            type: "cli",
            command: voiceTranscriber,
            args: ["{{MediaPath}}"],
            capabilities: ["audio"],
          },
        ],
      },
    };
  }
  const mcpAddress = mcp?.address();
  if (mcpAddress && typeof mcpAddress !== "string") {
    cfg.mcp = {
      servers: {
        fixture: { transport: "streamable-http", url: `http://127.0.0.1:${mcpAddress.port}/mcp` },
      },
    };
  }
  applyMockOpenAiModelConfig(cfg, {
    mockPort,
    modelRef: toolArgsChars > 0 ? "mock-completions/gpt-4.1" : "openai/gpt-4.1",
  });
  const mockProvider = cfg.models?.providers?.openai;
  if (toolArgsChars > 0 && mockProvider) {
    mockProvider.api = "openai-completions";
    for (const model of mockProvider.models) {
      model.api = "openai-completions";
    }
    cfg.models = { ...cfg.models, providers: { "mock-completions": mockProvider } };
  }
  const separateChats = values["fresh-chats"] || toolArgsChars > 0 || mcp;
  if (separateChats) {
    cfg.session = { dmScope: "per-peer" };
  }
  cfg.agents = {
    ...cfg.agents,
    defaults: { ...cfg.agents?.defaults, skipBootstrap: true },
  };
  const workspace = values["workspace-dir"]
    ? path.resolve(values["workspace-dir"])
    : path.join(fixture, "workspace");
  cfg.agents.entries = { main: { workspace } };
  mkdirSync(workspace, { recursive: true });
  cfg.plugins = {
    ...cfg.plugins,
    entries: {
      ...cfg.plugins?.entries,

      "qa-channel": { enabled: true },
    },
  };
  cfg.channels = {
    "qa-channel": { enabled: true, baseUrl: bus.baseUrl, allowFrom: ["*"], pollTimeoutMs: 100 },
  };
  const configPath = writeGatewayBenchConfig(fixture, cfg, {});
  const control = path.join(output, "mock-control.json");
  publish("channel-turns.json", messages);
  publish("trace-map.json", traces);
  launch(
    ["scripts/e2e/mock-openai-server.mjs"],
    {
      PATH: process.env.PATH,
      HOME: fixture,
      MOCK_PORT: String(mockPort),
      MOCK_RESPONSE_CONTROL: control,
      MOCK_REQUEST_LOG: path.join(output, "provider-requests.jsonl"),
    },
    "mock",
  );
  const mockReady = await waitForInitialProbe({
    port: mockPort,
    path: "/health",
    startAt: performance.now(),
    deadlineAt: performance.now() + 30000,
  });
  if (mockReady.status !== 200) {
    throw new Error("Mock provider not ready");
  }
  const observe = values.resources || values["cpu-profile"];
  const profilePath = path.join(output, "warm.cpuprofile");
  gateway = launch(
    buildGatewayBenchChildArgs(values.entry, port, [
      ...(observe
        ? [
            "--import",
            "./scripts/tsx.mjs",
            "--import",
            "./scripts/lib/gateway-bench-profile-preload.ts",
          ]
        : []),
      ...(values["cpu-profile"] ? ["--cpu-prof", `--cpu-prof-dir=${output}`] : []),
    ]),
    {
      ...createGatewayBenchEnv(fixture, configPath, { caseEnv: {} }),
      OPENAI_API_KEY: "synthetic-sqlmeasure-fixture",
      SQLMEASURE_OUT: output,
      NODE_OPTIONS: process.env.OPENCLAW_CHANNEL_BENCH_NODE_OPTIONS ?? "--enable-source-maps",
      NODE_DISABLE_COMPILE_CACHE: process.env.NODE_DISABLE_COMPILE_CACHE,
    },
    "gateway",
    observe,
  );
  const ready = await waitForInitialProbe({
    port,
    path: "/readyz",
    startAt: performance.now(),
    deadlineAt: performance.now() + 300000,
    isDone: () => gateway != null && (gateway.exitCode !== null || gateway.signalCode !== null),
  });
  evidence.ready = ready;
  if (ready.status !== 200) {
    throw new Error("Gateway not ready");
  }
  await delay(values["after-idle"] ? 30_000 : 1000);
  let warmResources: GatewayResourceSnapshot | undefined;
  for (let i = 0; i <= 10; i++) {
    if (i === 1) {
      if (values.resources) {
        warmResources = await readGatewayResources(gateway);
      }
      if (values["cpu-profile"]) {
        await controlGatewayProfile(gateway, "cpu", "start", profilePath, { includeWorkers: true });
      }
    }
    const cpuBefore = observe
      ? await readGatewayCpuUsage(gateway, { includeWorkers: values.resources })
      : undefined;
    setPhase(i === 0 ? "02.first-turn" : `03.turn-${String(i).padStart(2, "0")}`);
    const turnId = createHash("sha256").update(phase).digest("hex").slice(0, 32);
    const messageId = `sqlmeasure-${i}`;
    traces[turnId] = { phase, turnId };
    messages[messageId] = { phase, turnId };
    publish("trace-map.json", traces);
    publish("channel-turns.json", messages);
    const reply = `Synthetic channel measurement response ${i}. The Gateway receives this streamed answer from the local mock provider and delivers it to the isolated QA bus.`;
    publish("mock-control.json", {
      text: reply,
      chunkDelayMs: 5,
      ...(toolArgsChars > 0
        ? {
            toolCall: {
              name: "write",
              arguments: { path: `turn-${i}.ts`, content: toolCallContent },
              argumentChunkChars: 4,
            },
          }
        : {}),
    });
    const peer = separateChats ? `sqlmeasure-peer-${i}` : "sqlmeasure-peer";
    const start = Date.now();
    const cursor = state.getSnapshot().cursor;
    const firstOutbound = state
      .waitForCursorAdvance(cursor, 180000, (snapshot) =>
        snapshot.messages.some(
          (message) => message.direction === "outbound" && message.replyToId === messageId,
        ),
      )
      .then(() => Date.now() - start);
    void firstOutbound.catch(() => {});
    state.addInboundMessage(
      {
        accountId: "default",
        conversation: { kind: "direct", id: peer },
        senderId: separateChats ? `sqlmeasure-user-${i}` : "sqlmeasure-user",
        senderName: "SQL measurement",
        text: values.voice
          ? ""
          : `Please give a short synthetic status report for measurement turn ${i}.`,
        ...(values.voice
          ? {
              attachments: [
                {
                  id: `voice-${i}`,
                  kind: "audio" as const,
                  mimeType: "audio/wav",
                  fileName: "voice-note.wav",
                  inline: true,
                  contentBase64: buildSyntheticVoiceWavBase64(i),
                  durationMs: 1000,
                },
              ],
            }
          : {}),
        timestamp: 1800000000000 + i,
      },
      messageId,
    );
    const inboundCursor = state.getSnapshot().cursor;
    await state.waitFor({
      kind: "message-text",
      direction: "outbound",
      textIncludes: reply,
      timeoutMs: 180000,
    });
    const finalOutboundMs = Date.now() - start;
    const firstOutboundMs = await firstOutbound;
    const deadline = Date.now() + 180000;
    while (!state.hasCompletedInboundEvent("default", inboundCursor)) {
      if (gateway.exitCode !== null || gateway.signalCode !== null) {
        throw new Error("Gateway exited during turn");
      }
      if (Date.now() >= deadline) {
        throw new Error("Inbound dispatch did not settle");
      }
      await delay(50);
    }
    const settledMs = Date.now() - start;
    const cpu = cpuBefore
      ? measureGatewayCpuUsage(
          cpuBefore,
          await readGatewayCpuUsage(gateway, { includeWorkers: values.resources }),
        )
      : undefined;
    const result = state
      .getSnapshot()
      .messages.find(
        (message) =>
          message.direction === "outbound" &&
          message.replyToId === messageId &&
          message.text === reply &&
          !message.deleted &&
          !message.isError,
      );
    if (!result) {
      throw new Error("No durable outbound reply after dispatch settled");
    }
    if (mcp) {
      console.log("MCP_LISTS", mcpLists);
    }
    evidence.turns.push({
      phase,
      key: `qa-channel:${peer}`,
      turnId,
      messageId,
      firstOutboundMs,
      finalOutboundMs,
      settledMs,
      outboundMessages: state
        .getSnapshot()
        .messages.filter(
          (message) => message.direction === "outbound" && message.replyToId === messageId,
        ).length,
      ...(cpu ? { cpu } : {}),
      result: { status: "ok" },
      outboundId: result.id,
    });
    save();
    if (i === 10) {
      if (values["cpu-profile"]) {
        await controlGatewayProfile(gateway, "cpu", "stop", profilePath);
      }
      if (warmResources) {
        evidence.resources = { before: warmResources, after: await readGatewayResources(gateway) };
      }
    }
    await delay(values["fresh-chats"] && i === 0 ? 30_000 : 1000);
  }
  setPhase("08.shutdown");
  const closed = new Promise<[number | null, NodeJS.Signals | null]>((resolve) => {
    gateway?.once("close", (code, signal) => resolve([code, signal]));
  });
  gateway.kill("SIGTERM");
  evidence.shutdown = await Promise.race<[number | null, NodeJS.Signals | null]>([
    closed,
    delay(120000, undefined, { ref: false }).then(() => {
      throw new Error("shutdown timeout");
    }),
  ]);
  evidence.bus = state.getSnapshot();
  if (values.voice) {
    const reqLogPath = path.join(output, "provider-requests.jsonl");
    const reqLines = existsSync(reqLogPath)
      ? readFileSync(reqLogPath, "utf8").split("\n").filter(Boolean)
      : [];
    const turnTexts = reqLines
      .map((line) => readCurrentTurnUserText(line))
      .filter((text): text is string => text !== undefined);
    const missingTurnIndexes: number[] = [];
    const ambiguousTurnIndexes: number[] = [];
    for (let turnIndex = 0; turnIndex < evidence.turns.length; turnIndex += 1) {
      const text = turnTexts[turnIndex] ?? "";
      const matchedTurnLabels = Array.from(
        text.matchAll(SYNTHETIC_VOICE_TRANSCRIPT_PATTERN),
        (match) => match[1],
      ).filter((label): label is string => label !== undefined);
      const expectedLabel = String(turnIndex);
      const isExactMatch = matchedTurnLabels.length === 1 && matchedTurnLabels[0] === expectedLabel;
      if (matchedTurnLabels.length > 1 || (matchedTurnLabels.length === 1 && !isExactMatch)) {
        ambiguousTurnIndexes.push(turnIndex);
      }
      if (!isExactMatch) {
        missingTurnIndexes.push(turnIndex);
      }
    }
    const turnsWithCurrentTranscript = evidence.turns.length - missingTurnIndexes.length;
    evidence.voice = {
      enabled: true,
      turnsWithCurrentTranscript,
      missingTurnIndexes,
      ambiguousTurnIndexes,
      turnRequests: turnTexts.length,
      totalRequests: reqLines.length,
      totalTurns: evidence.turns.length,
    };
  }
  evidence.ok =
    evidence.turns.length === 11 &&
    evidence.shutdown[0] === 0 &&
    (!evidence.voice ||
      (evidence.voice.turnRequests === evidence.turns.length &&
        evidence.voice.turnsWithCurrentTranscript === evidence.turns.length));
  setPhase("done");
  console.log("COMPLETE", output, "ok=" + evidence.ok);
  if (!evidence.ok) {
    process.exitCode = 1;
  }
} catch (error) {
  evidence.error = String(error);
  console.error(error);
  process.exitCode = 1;
} finally {
  await cleanup();
  process.off("SIGINT", onSigint);
  process.off("SIGTERM", onSigterm);
}

async function measureToolInvocations() {
  const integerOption = (
    name:
      | "tool-argument-bytes"
      | "tool-progress-events"
      | "tool-calls"
      | "tool-samples"
      | "tool-interval-ms",
    minimum = 1,
  ) => {
    const value = Number(values[name]);
    if (!Number.isSafeInteger(value) || value < minimum) {
      throw new Error(`--${name} must be an integer >= ${minimum}`);
    }
    return value;
  };
  const argumentBytes = integerOption("tool-argument-bytes");
  const progressEvents = integerOption("tool-progress-events", 0);
  const calls = integerOption("tool-calls");
  const sampleCount = integerOption("tool-samples");
  const intervalMs = integerOption("tool-interval-ms");
  const gcLog = values["tool-gc-log"];
  if (!globalThis.gc) {
    throw new Error("--tool-invocations requires node --expose-gc");
  }
  if (!gcLog || !process.execArgv.includes("--trace-gc-nvp")) {
    throw new Error("--tool-invocations requires --trace-gc-nvp and --tool-gc-log <stdout-log>");
  }
  const [
    { Session },
    { Type },
    { isRecord },
    { wrapToolWithBeforeToolCallHook },
    { finalizeToolTerminalPresentation },
    { peekAdjustedParamsForToolCall },
    { createAgentHarnessToolExecutionBoundaryRegistry },
    { runAgentHarnessToolInvocation },
    { handleToolExecutionUpdate },
    { EmbeddedAgentSubscribeState },
    { createToolTerminalObserver },
    { setToolTerminalPresentation },
    { startGatewayBenchDiagnostics },
    { writeGatewayGcTraceMarker, readGatewayGcTrace },
  ] = await Promise.all([
    import("node:inspector/promises"),
    import("typebox"),
    import("@openclaw/normalization-core/record-coerce"),
    import("../src/agents/agent-tools.before-tool-call.wrapper.js"),
    import("../src/agents/agent-tools.before-tool-call.diagnostics.js"),
    import("../src/agents/agent-tools.before-tool-call.state.js"),
    import("../src/agents/harness/tool-execution.js"),
    import("../src/agents/harness/tool-invocation.js"),
    import("../src/agents/embedded-agent-subscribe.handlers.tools.progress.js"),
    import("../src/agents/embedded-agent-subscribe.run-state.js"),
    import("../src/agents/tool-terminal-outcome.js"),
    import("../src/agents/tool-terminal-presentation.js"),
    import("./lib/gateway-bench-diagnostics.ts"),
    import("./lib/gateway-bench-profile.ts"),
  ]);
  const toolOutput = mkdtempSync(path.join(tmpdir(), "tool-invocations-"));
  const runId = `tool-invocation-benchmark-${process.pid}`;
  const boundaries = createAgentHarnessToolExecutionBoundaryRegistry();
  const observeTerminal = createToolTerminalObserver(runId);
  const toolFixture = {
    benchmarkArgument: true,
    mutation: { executor: false, middleware: false },
    payload: {
      rows: Array.from({ length: Math.ceil(argumentBytes / 1024) }, (_, index) => ({
        index,
        text: "x".repeat(1024),
      })),
    },
  };
  const fixtureJson = JSON.stringify(toolFixture);
  const mutationOf = (args: unknown) => {
    if (!isRecord(args) || !isRecord(args.mutation)) {
      throw new Error("Synthetic tool received malformed nested arguments");
    }
    return args.mutation;
  };
  let updates = 0;
  let presentations = 0;
  let nextCall = 0;
  const noop = () => {};
  const ctx: ToolHandlerContext = {
    params: {
      runId,
      onAgentEvent(event) {
        if (event.stream === "item" && event.data.phase === "update") {
          updates += 1;
        }
      },
    },
    state: new EmbeddedAgentSubscribeState({}),
    log: { debug: noop, info: noop, warn: console.warn },
    flushBlockReplyBuffer: noop,
    shouldEmitToolResult: () => false,
    shouldEmitToolOutput: () => false,
    emitToolSummary: noop,
    emitToolOutput: noop,
    trimMessagingToolSent: noop,
  };
  const source: AnyAgentTool = {
    name: "synthetic_stream",
    label: "Synthetic stream",
    description: "Emit synthetic progress for allocation measurement.",
    parameters: Type.Object({}, { additionalProperties: true }),
    async execute(toolCallId, args) {
      mutationOf(args).executor = true;
      for (let index = 0; index < progressEvents; index++) {
        handleToolExecutionUpdate(ctx, {
          type: "tool_execution_update",
          toolName: source.name,
          toolCallId,
          args,
          partialResult: { content: [{ type: "text", text: `progress ${index}` }], details: {} },
        });
      }
      return { content: [{ type: "text", text: "synthetic tool completed" }], details: {} };
    },
  };
  setToolTerminalPresentation(source, (args) => {
    const mutation = mutationOf(args);
    if (mutation.executor !== true || mutation.middleware !== false) {
      throw new Error("Terminal formatter lost its post-execution argument snapshot");
    }
    return { text: "synthetic terminal verified" };
  });
  const tool = wrapToolWithBeforeToolCallHook(
    source,
    {
      runId,
      onToolOutcome: (outcome) => {
        if (
          outcome.presentationOnly &&
          outcome.terminalPresentation === "synthetic terminal verified"
        ) {
          presentations += 1;
        }
      },
    },
    { emitDiagnostics: false },
  );
  const invoke = async () => {
    const toolCallId = `synthetic-call-${nextCall++}`;
    const args: unknown = JSON.parse(fixtureJson);
    const previousUpdates = updates;
    const previousPresentations = presentations;
    await runAgentHarnessToolInvocation({
      tool,
      call: { toolCallId, toolName: source.name, arguments: args },
      runId,
      signal: new AbortController().signal,
      boundaries,
      retainExecutionSnapshot: true,
      applyMiddleware: async (event) => {
        mutationOf(event.args).middleware = true;
        return event.result;
      },
      onResult: (execution) => {
        const mutation = mutationOf(execution.executedArguments);
        if (mutation.executor !== false || mutation.middleware !== false) {
          throw new Error("Executed argument snapshot aliases mutable tool or middleware input");
        }
        observeTerminal({
          toolCallId,
          toolName: source.name,
          arguments: execution.executedArguments,
          result: execution.result,
          outcome: "success",
          executionStarted: execution.boundary.executionStarted,
        });
        finalizeToolTerminalPresentation({
          toolCallId,
          runId,
          result: execution.result,
          isError: execution.isError,
        });
      },
      onError: ({ error }) => {
        throw error;
      },
    });
    const snapshot = boundaries.consume(toolCallId);
    const mutation = mutationOf(args);
    if (
      !snapshot?.executionStarted ||
      peekAdjustedParamsForToolCall(toolCallId, runId) !== undefined ||
      mutation.executor !== true ||
      mutation.middleware !== false ||
      updates - previousUpdates !== progressEvents ||
      presentations - previousPresentations !== 1
    ) {
      throw new Error("Tool invocation, progress, presentation, or cleanup invariant failed");
    }
  };
  const inspector = new Session();
  inspector.connect();
  const originalClone = globalThis.structuredClone;
  let clones = 0;
  let argumentClones = 0;
  const percentile = (numbers: number[], fraction: number) =>
    numbers.toSorted((a, b) => a - b)[Math.ceil(numbers.length * fraction) - 1]!;
  const sample = async (samplePhase: string, count: number, cadenceMs: number) => {
    const profilePath = path.join(toolOutput, `${samplePhase}.heapprofile`);
    globalThis.gc?.();
    await delay(0);
    clones = 0;
    argumentClones = 0;
    const startFile = values["tool-start-file"];
    if (samplePhase === "warm-0" && startFile) {
      writeFileSync(`${startFile}.${process.pid}.ready`, "ready");
      const deadline = Date.now() + 120000;
      while (!existsSync(startFile)) {
        if (Date.now() > deadline) {
          throw new Error("Timed out waiting for the paired measurement barrier");
        }
        await delay(10);
      }
      const startAt = Number(readFileSync(startFile, "utf8"));
      if (!Number.isSafeInteger(startAt) || startAt < Date.now()) {
        throw new Error("Paired measurement barrier needs a future Unix timestamp in milliseconds");
      }
      await delay(startAt - Date.now());
    }
    await inspector.post("HeapProfiler.startSampling", {
      samplingInterval: 32768,
      includeObjectsCollectedByMajorGC: true,
      includeObjectsCollectedByMinorGC: true,
    });
    const durations: number[] = [];
    let overCadenceCalls = 0;
    let lateStarts = 0;
    let maxStartLatenessMs = 0;
    globalThis.structuredClone = (value, options) => {
      clones += 1;
      if (isRecord(value) && value.benchmarkArgument === true) {
        argumentClones += 1;
      }
      return originalClone(value, options);
    };
    const stopDiagnostics = startGatewayBenchDiagnostics();
    writeGatewayGcTraceMarker("heap-start", profilePath);
    const windowStart = performance.now();
    let diagnostics: ReturnType<typeof stopDiagnostics>;
    try {
      for (let index = 0; index < count; index++) {
        const scheduledAt = windowStart + index * cadenceMs;
        if (cadenceMs) {
          await delay(Math.max(0, scheduledAt - performance.now()));
        }
        const started = performance.now();
        const latenessMs = Math.max(0, started - scheduledAt);
        maxStartLatenessMs = Math.max(maxStartLatenessMs, latenessMs);
        if (cadenceMs && latenessMs >= cadenceMs) {
          lateStarts += 1;
        }
        await invoke();
        const durationMs = performance.now() - started;
        durations.push(durationMs);
        if (cadenceMs && durationMs > cadenceMs) {
          overCadenceCalls += 1;
        }
      }
      await delay(Math.max(0, windowStart + count * cadenceMs - performance.now()));
      await immediate();
    } finally {
      diagnostics = stopDiagnostics();
      writeGatewayGcTraceMarker("heap-stop", profilePath);
      globalThis.structuredClone = originalClone;
    }
    const { profile } = await inspector.post("HeapProfiler.stopSampling");
    const trace = readGatewayGcTrace(gcLog, profilePath);
    writeFileSync(profilePath, JSON.stringify(profile));
    const nodes = [profile.head];
    let allocatedBytes = 0;
    while (nodes.length) {
      const node = nodes.pop();
      if (node) {
        allocatedBytes += node.selfSize;
        nodes.push(...node.children);
      }
    }
    return {
      phase: samplePhase,
      calls: count,
      clonesPerTool: clones / count,
      argumentClonesPerTool: argumentClones / count,
      sampledAllocatedBytesPerTool: allocatedBytes / count,
      promotedBytesPerTool: trace.promotedBytes / count,
      gcTrace: trace,
      diagnostics,
      gcSecondsPerMinute: {
        minor: ((diagnostics.gc.minorDurationMs?.total ?? 0) / diagnostics.durationMs) * 60,
        major: ((diagnostics.gc.majorDurationMs?.total ?? 0) / diagnostics.durationMs) * 60,
      },
      pacing: {
        intervalMs: cadenceMs,
        targetDurationMs: count * cadenceMs,
        overCadenceCalls,
        startsAtLeastOneIntervalLate: lateStarts,
        maxStartLatenessMs,
        skippedCalls: 0,
      },
      latencyMs: {
        median: percentile(durations, 0.5),
        p95: percentile(durations, 0.95),
        p99: percentile(durations, 0.99),
        mean: durations.reduce((sum, value) => sum + value, 0) / count,
      },
      profilePath,
    };
  };
  try {
    writeGatewayGcTraceMarker("identify-start");
    globalThis.gc();
    writeGatewayGcTraceMarker("identify-stop");
    const cold = await sample("cold", 1, 0);
    for (let index = 0; index < 3; index++) {
      await invoke();
    }
    const samples = [];
    for (let index = 0; index < sampleCount; index++) {
      samples.push(await sample(`warm-${index}`, calls, intervalMs));
    }
    const result = {
      scenario: "tool-invocations",
      output: toolOutput,
      argumentBytes: Buffer.byteLength(fixtureJson),
      progressEvents,
      samplingIntervalBytes: 32768,
      includesCollectedObjects: true,
      note: "Main-isolate owner workload; imports, forced GC and profiler teardown excluded from warm captures. Tool latency excludes pacing and includes allocation sampling and clone counting. No enabled bundled plugins, Gateway RPC or provider work.",
      cold,
      samples,
      summary: {
        clonesPerTool: percentile(
          samples.map((value) => value.clonesPerTool),
          0.5,
        ),
        argumentClonesPerTool: percentile(
          samples.map((value) => value.argumentClonesPerTool),
          0.5,
        ),
        allocatedBytesPerTool: {
          median: percentile(
            samples.map((value) => value.sampledAllocatedBytesPerTool),
            0.5,
          ),
          p95: percentile(
            samples.map((value) => value.sampledAllocatedBytesPerTool),
            0.95,
          ),
        },
        latencyMs: {
          median: percentile(
            samples.map((value) => value.latencyMs.median),
            0.5,
          ),
          p95: percentile(
            samples.map((value) => value.latencyMs.p95),
            0.95,
          ),
          medianSampleP99: percentile(
            samples.map((value) => value.latencyMs.p99),
            0.5,
          ),
        },
      },
    };
    writeFileSync(path.join(toolOutput, "evidence.json"), JSON.stringify(result, null, 2));
    console.log(JSON.stringify(result));
  } finally {
    globalThis.structuredClone = originalClone;
    inspector.disconnect();
  }
}
