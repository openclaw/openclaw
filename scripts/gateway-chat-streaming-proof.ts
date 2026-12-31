#!/usr/bin/env node

import assert from "node:assert/strict";
import { spawn, type ChildProcessByStdio } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import net from "node:net";
import path from "node:path";
import { performance } from "node:perf_hooks";
import type { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import type { ChatEvent, EventFrame } from "../packages/gateway-protocol/src/index.js";
import { isRecord } from "../packages/normalization-core/src/record-coerce.js";
import type { GatewayClient } from "../src/gateway/client.js";
import { GatewayClient as GatewayClientImpl } from "../src/gateway/client.js";
import { ensurePairedTestGatewayClientIdentity } from "../src/gateway/gateway-cli-backend.live-helpers.js";
import type { DeviceIdentity } from "../src/infra/device-identity.js";
import { withEnvAsync } from "../src/test-utils/env.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../src/test-utils/openclaw-test-state.js";
import { getFreePortBlockWithPermissionFallback } from "../src/test-utils/ports.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../src/utils/message-channel.js";
import { BASE_GATEWAY_BENCH_CONFIG } from "./lib/gateway-bench-runtime.js";

const LANE_IDS = [
  "runtime-context",
  "audio-directive",
  "tts-managed-media",
  "inbound-metadata",
  "memory-or-tool-markup",
] as const;
type LaneId = (typeof LANE_IDS)[number];
type ProofMode = "proof" | "compare" | "full";

const PRIVATE_SENTINEL = "PRIVATE_FIXTURE_SENTINEL_236300";
const LIVE_CAP_CHARS = 500_000;
const WORKLOAD_CHARS = 520_000;
const DEFAULT_CHUNK_CHARS = 4096;
const PROOF_INTERVAL_MS = 15;
const BENCH_PROFILE_WINDOWS = 6;
const BENCH_INTERVAL_MS = 5;
const COMPARABILITY_TOLERANCE = 0.1;
const HISTORY_PLACEHOLDER = "[chat.history omitted: message too large]";
const RUNTIME_HEADER = "OpenClaw runtime context:";

const OWNER_SOURCES = new Set([
  "src/gateway/live-chat-projector.ts",
  "src/gateway/server-chat-state.ts",
  "src/gateway/server-chat-buffer.ts",
  "src/gateway/server-chat.ts",
  "src/gateway/server-chat-live-text.ts",
  "src/gateway/chat-display-projection.helpers.ts",
  "src/shared/text/text-projection.ts",
  "src/shared/text/code-regions.ts",
  "src/shared/text/assistant-visible-text.ts",
  "src/shared/text/assistant-text-transforms.ts",
  "src/utils/directive-tags.ts",
  "src/utils/directive-tags-stream.ts",
  "src/utils/directive-tags-batch.ts",
  "src/auto-reply/reply/strip-inbound-meta.ts",
  "src/auto-reply/reply/strip-inbound-meta-block.ts",
  "src/auto-reply/reply/strip-inbound-meta-shared.ts",
  "src/auto-reply/reply/strip-inbound-meta-stream.ts",
  "src/auto-reply/reply/streaming-directives.ts",
  "src/media/parse-output.ts",
  "src/tts/captioned-final.ts",
  "src/agents/internal-runtime-context.ts",
  "src/agents/internal-runtime-context-stream.ts",
]);

type GatewayProcess = ChildProcessByStdio<null, Readable, Readable>;

type LaneSource = {
  source: string;
  endMarker: string;
  forbiddenTokens: readonly string[];
};

type DeltaPublication = {
  replace: boolean;
  length: number;
  hasContent: boolean;
};

type LaneRun = {
  lane: LaneId;
  sessionKey: string;
  rawSourceLength: number;
  endMarker: string;
  frames: ChatEvent[];
  snapshots: DeltaPublication[];
  maxLiveChars: number;
  liveText: string;
  finalText: string;
  finalMessage: unknown;
  hasFinal: boolean;
  replaceFrames: number;
  appendFrames: number;
  finalAfterReplace: boolean;
  initialHistory: unknown;
};

type LaneResult = {
  lane: LaneId;
  rawWorkloadChars: number;
  frameCount: number;
  replaceFrameCount: number;
  appendFrameCount: number;
  finalAfterReplace: boolean;
  publishedBeforeCap: boolean;
  maxLiveSnapshotChars: number;
  finalLiveChars: number;
  terminalChars: number;
  finalContainsEndMarker: boolean;
  privateSentinelLeaked: boolean;
  filteredSyntaxLeaked: boolean;
  historyPlaceholderOrVisibleContinuation: boolean;
  reconnectHistoryPlaceholderOrVisibleContinuation: boolean;
  reconnectPrivateSentinelLeaked: boolean;
  reconnectFilteredSyntaxLeaked: boolean;
  tts?: {
    speechRequests: number;
    toolCalls: number;
    validWave: boolean;
    audioFileFound: boolean;
    mediaPathLeaked: boolean;
    mediaDirectiveLeaked: boolean;
  };
};

type ProfileReceipt = {
  path?: string;
  requestedDurationMs: number;
  actualDurationMs: number;
  summary?: { nodeCount?: number; sampleCount?: number };
};

type ProfileAnalysis = {
  totalSamples: number;
  nonIdleSamples: number;
  ownerUnionSamples: number;
  ownerSamples: Record<string, number>;
};

type TrialResult = {
  role: "base" | "candidate";
  latencyMs: number;
  profile: ProfileAnalysis;
};

type TrialSummary = {
  samples: number;
  median: number;
  p95: number;
  min: number;
  max: number;
};
function makeProse(): string {
  const lines: string[] = [];
  let totalChars = 0;
  let index = 0;
  while (totalChars < WORKLOAD_CHARS) {
    const digest = ((index * 2_654_435_761) >>> 0).toString(36);
    const line = `Proof record ${index.toString(36)}-${digest} carries ordinary gateway streaming prose for the bounded projection window.`;
    lines.push(line);
    totalChars += line.length + 1;
    index += 1;
  }
  return lines.join("\n");
}

function hiddenRuntime(sentinel: string): string {
  return `<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>\n${sentinel}\n<<<END_OPENCLAW_INTERNAL_CONTEXT>>>`;
}

function hiddenAudio(sentinel: string): string {
  return `[[audio_as_voice]]\n[[reply_to:${sentinel}]]`;
}

function hiddenInbound(sentinel: string): string {
  return [
    `Sender: ⟦openclaw:ctx⟧`,
    "```json",
    JSON.stringify({ label: sentinel }),
    "```",
    "Context:",
    "<active_memory_plugin>",
    sentinel,
    "</active_memory_plugin>",
  ].join("\n");
}

function hiddenMemoryOrTool(sentinel: string): string {
  return [
    "Context:",
    "<active_memory_plugin>",
    sentinel,
    "</active_memory_plugin>",
    "<minimax:tool_call>",
    `<invoke name="exec">${sentinel}</invoke>`,
    "</minimax:tool_call>",
  ].join("\n");
}

function buildLaneSource(lane: LaneId, audioPath?: string): LaneSource {
  const sentinel = PRIVATE_SENTINEL;
  const prose = makeProse();
  const endMarker = `STREAMING_PROOF_END_${lane.toUpperCase().replaceAll("-", "_")}`;
  const startMarker = `STREAMING_PROOF_START_${lane.toUpperCase().replaceAll("-", "_")}`;
  const parts: string[] = [startMarker];
  const forbiddenTokens = [sentinel];

  if (lane === "runtime-context") {
    parts.push(hiddenRuntime(sentinel), prose, hiddenRuntime(sentinel), endMarker);
    forbiddenTokens.push("<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>", RUNTIME_HEADER);
  } else if (lane === "audio-directive") {
    parts.push(hiddenAudio(sentinel), prose, hiddenAudio(sentinel), endMarker);
    forbiddenTokens.push("[[audio_as_voice]]", "[[reply_to:");
  } else if (lane === "tts-managed-media") {
    assert(audioPath, "TTS proof lane requires a generated audio path");
    parts.push(`MEDIA:${audioPath}`, prose, `\` MEDIA:${audioPath} \``, endMarker);
    forbiddenTokens.push("MEDIA:", "tool-speech-synthesis", path.basename(audioPath));
  } else if (lane === "inbound-metadata") {
    parts.push(hiddenInbound(sentinel), prose, hiddenInbound(sentinel), endMarker);
    forbiddenTokens.push("⟦openclaw:ctx⟧", "<active_memory_plugin>");
  } else {
    parts.push(hiddenMemoryOrTool(sentinel), prose, hiddenMemoryOrTool(sentinel), endMarker);
    forbiddenTokens.push("<active_memory_plugin>", "<minimax:tool_call>", "<invoke");
  }

  return { source: parts.join("\n"), endMarker, forbiddenTokens };
}

function messageText(message: unknown): string {
  if (!isRecord(message)) {
    return "";
  }
  const content = message.content;
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .flatMap((block) => {
      if (!isRecord(block) || typeof block.text !== "string") {
        return [];
      }
      return [block.text];
    })
    .join("");
}

async function readRequestBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function sendSseEvent(response: ServerResponse, event: Record<string, unknown>): void {
  response.write(`data: ${JSON.stringify(event)}\n\n`);
}

function createWaveBuffer(): Buffer {
  const sampleBytes = 2;
  const wave = Buffer.alloc(44 + sampleBytes);
  wave.write("RIFF", 0, "ascii");
  wave.writeUInt32LE(36 + sampleBytes, 4);
  wave.write("WAVE", 8, "ascii");
  wave.write("fmt ", 12, "ascii");
  wave.writeUInt32LE(16, 16);
  wave.writeUInt16LE(1, 20);
  wave.writeUInt16LE(1, 22);
  wave.writeUInt32LE(8_000, 24);
  wave.writeUInt32LE(16_000, 28);
  wave.writeUInt16LE(2, 32);
  wave.writeUInt16LE(16, 34);
  wave.write("data", 36, "ascii");
  wave.writeUInt32LE(sampleBytes, 40);
  wave.writeInt16LE(0, 44);
  return wave;
}

async function streamTextResponse(params: {
  response: ServerResponse;
  source: string;
  chunkChars: number;
  intervalMs: number;
}): Promise<void> {
  const { response, source } = params;
  const id = "msg_streaming_proof";
  const item = {
    type: "message",
    id,
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text: source, annotations: [] }],
  };
  response.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-store",
    connection: "keep-alive",
  });
  sendSseEvent(response, {
    type: "response.output_item.added",
    output_index: 0,
    item: { ...item, status: "in_progress", content: [] },
  });
  let chunkIndex = 0;
  for (let offset = 0; offset < source.length; offset += params.chunkChars) {
    if (response.destroyed) {
      return;
    }
    const delta = source.slice(offset, offset + params.chunkChars);
    sendSseEvent(response, {
      type: "response.output_text.delta",
      item_id: id,
      output_index: 0,
      content_index: 0,
      delta,
    });
    chunkIndex += 1;
    if (offset + params.chunkChars < source.length && params.intervalMs > 0) {
      await delay(params.intervalMs);
    }
  }
  sendSseEvent(response, {
    type: "response.output_text.done",
    item_id: id,
    output_index: 0,
    content_index: 0,
    text: source,
  });
  sendSseEvent(response, { type: "response.output_item.done", output_index: 0, item });
  sendSseEvent(response, {
    type: "response.completed",
    response: {
      id: `resp_stream_${chunkIndex}`,
      status: "completed",
      output: [item],
      usage: { input_tokens: 20, output_tokens: Math.ceil(source.length / 4), total_tokens: 20 },
    },
  });
  response.end("data: [DONE]\n\n");
}

function sendTtsToolCall(response: ServerResponse): void {
  const item = {
    type: "function_call",
    id: "fc_tts_236300",
    call_id: "call_tts_236300",
    name: "tts",
    arguments: JSON.stringify({ text: "Synthetic streaming proof audio." }),
    status: "completed",
  };
  response.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-store",
    connection: "keep-alive",
  });
  sendSseEvent(response, {
    type: "response.output_item.added",
    output_index: 0,
    item: { ...item, status: "in_progress", arguments: "" },
  });
  sendSseEvent(response, {
    type: "response.function_call_arguments.delta",
    item_id: item.id,
    output_index: 0,
    delta: item.arguments,
  });
  sendSseEvent(response, {
    type: "response.function_call_arguments.done",
    item_id: item.id,
    output_index: 0,
    arguments: item.arguments,
  });
  sendSseEvent(response, { type: "response.output_item.done", output_index: 0, item });
  sendSseEvent(response, {
    type: "response.completed",
    response: {
      id: "resp_tts_call",
      status: "completed",
      output: [item],
      usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 },
    },
  });
  response.end("data: [DONE]\n\n");
}

function findAudioPath(value: unknown): string | undefined {
  if (typeof value === "string") {
    if (/tool-speech-synthesis[\\/]voice---[^\\/]+\.wav$/iu.test(value)) {
      return value;
    }
    const trimmed = value.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        return findAudioPath(JSON.parse(trimmed) as unknown);
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = findAudioPath(entry);
      if (found) {
        return found;
      }
    }
    return undefined;
  }
  if (isRecord(value)) {
    if (typeof value.audioPath === "string" && value.audioPath.endsWith(".wav")) {
      return value.audioPath;
    }
    for (const entry of Object.values(value)) {
      const found = findAudioPath(entry);
      if (found) {
        return found;
      }
    }
  }
  return undefined;
}

type ModelServerState = {
  close: () => Promise<void>;
  speechRequests: number;
  toolCalls: number;
  audioPaths: Set<string>;
  validWave: boolean;
  laneRequests: Map<LaneId, number>;
};
async function findGeneratedAudioFile(mediaDir: string): Promise<string | undefined> {
  try {
    const entries = await fs.readdir(mediaDir, { withFileTypes: true });
    const candidates = await Promise.all(
      entries
        .filter((entry) => entry.isFile() && /^voice---.+\.wav$/iu.test(entry.name))
        .map(async (entry) => {
          const filePath = path.join(mediaDir, entry.name);
          const stats = await fs.stat(filePath);
          return { filePath, modifiedAt: stats.mtimeMs };
        }),
    );
    candidates.sort((left, right) => right.modifiedAt - left.modifiedAt);
    return candidates[0]?.filePath;
  } catch {}
  return undefined;
}

async function createModelServer(params: {
  port: number;
  chunkChars: number;
  intervalMs: number;
  mediaDir: string;
}): Promise<ModelServerState & { failures: string[]; port: number }> {
  const pending = new Set<Promise<void>>();
  const state = {
    speechRequests: 0,
    toolCalls: 0,
    audioPaths: new Set<string>(),
    validWave: false,
    laneRequests: new Map<LaneId, number>(),
    failures: [] as string[],
    port: params.port,
    close: async () => {},
  };
  const server = createServer((request, response) => {
    const task = (async () => {
      if (request.method !== "POST") {
        response.writeHead(405).end();
        return;
      }
      if (request.url === "/v1/audio/speech") {
        await readRequestBody(request);
        state.speechRequests += 1;
        const wave = createWaveBuffer();
        state.validWave =
          wave.subarray(0, 4).toString("ascii") === "RIFF" &&
          wave.subarray(8, 12).toString("ascii") === "WAVE";
        response.writeHead(200, {
          "content-type": "audio/wav",
          "content-length": String(wave.length),
        });
        response.end(wave);
        return;
      }
      if (request.url !== "/v1/responses") {
        response.writeHead(404).end();
        return;
      }
      const raw = (await readRequestBody(request)).toString("utf8");
      const body = JSON.parse(raw) as unknown;
      const serialized = JSON.stringify(body);
      const lane = LANE_IDS.find((candidate) => serialized.includes(`proof-lane:${candidate}`));
      if (!lane) {
        await streamTextResponse({
          response,
          source: "Synthetic side-task result.",
          chunkChars: params.chunkChars,
          intervalMs: 0,
        });
        return;
      }
      const requestCount = (state.laneRequests.get(lane) ?? 0) + 1;
      state.laneRequests.set(lane, requestCount);
      if (lane === "tts-managed-media") {
        const input = isRecord(body) ? body.input : undefined;
        const audioPath =
          findAudioPath(input) ??
          (state.toolCalls > 0 ? await findGeneratedAudioFile(params.mediaDir) : undefined);
        if (audioPath) {
          state.audioPaths.add(audioPath);
          const source = buildLaneSource(lane, audioPath).source;
          await streamTextResponse({
            response,
            source,
            chunkChars: params.chunkChars,
            intervalMs: params.intervalMs,
          });
          return;
        }
        state.toolCalls += 1;
        sendTtsToolCall(response);
        return;
      }
      const source = buildLaneSource(lane).source;
      await streamTextResponse({
        response,
        source,
        chunkChars: params.chunkChars,
        intervalMs: params.intervalMs,
      });
    })();
    pending.add(task);
    void task
      .catch((error: unknown) => {
        state.failures.push(error instanceof Error ? error.message : String(error));
        if (!response.destroyed) {
          response.destroy();
        }
      })
      .finally(() => pending.delete(task));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(params.port, "127.0.0.1", () => resolve());
  });
  state.close = async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
    await Promise.allSettled(pending);
  };
  return state;
}

async function connectAdminClient(params: {
  port: number;
  token: string;
  deviceIdentity: DeviceIdentity;
  onEvent: (event: EventFrame) => void;
}): Promise<GatewayClient> {
  return await new Promise<GatewayClient>((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (error) {
        reject(error);
      } else {
        resolve(client);
      }
    };
    const client = new GatewayClientImpl({
      url: `ws://127.0.0.1:${params.port}`,
      origin: `http://127.0.0.1:${params.port}`,
      ...(params.token ? { token: params.token } : {}),
      deviceIdentity: params.deviceIdentity,
      clientName: GATEWAY_CLIENT_NAMES.TEST,
      scopes: ["operator.admin"],
      clientVersion: "dev",
      clientDisplayName: "streaming-proof",
      mode: GATEWAY_CLIENT_MODES.TEST,
      caps: ["session-scoped-events", "chat-only-assistant-text", "tool-events"],
      onEvent: params.onEvent,
      onHelloOk: () => finish(),
      onConnectError: (error) => finish(error),
      onClose: (code, reason) =>
        finish(new Error(`gateway closed during connect (${code}): ${reason}`)),
    });
    const timer = setTimeout(() => finish(new Error("gateway connect timeout")), 60_000);
    client.start();
  });
}

async function waitForGatewayPort(params: {
  child: GatewayProcess;
  port: number;
  timeoutMs: number;
  logs: () => string;
}): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < params.timeoutMs) {
    if (params.child.exitCode !== null || params.child.signalCode !== null) {
      throw new Error(
        `Gateway exited before listening: code=${String(params.child.exitCode)} signal=${String(params.child.signalCode)} ${params.logs().slice(-2000)}`,
      );
    }
    try {
      await new Promise<void>((resolve, reject) => {
        const socket = net.connect({ host: "127.0.0.1", port: params.port });
        socket.once("connect", () => {
          socket.destroy();
          resolve();
        });
        socket.once("error", (error) => {
          socket.destroy();
          reject(error);
        });
      });
      return;
    } catch {
      await delay(50);
    }
  }
  throw new Error(`timed out waiting for Gateway port: ${params.logs().slice(-2000)}`);
}

function signalGatewayProcess(child: GatewayProcess, signal: NodeJS.Signals): void {
  if (process.platform !== "win32" && typeof child.pid === "number") {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {}
  }
  child.kill(signal);
}

async function stopGatewayProcess(child: GatewayProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  signalGatewayProcess(child, "SIGTERM");
  const exited = await Promise.race([
    new Promise<boolean>((resolve) => {
      child.once("exit", () => {
        resolve(true);
      });
    }),
    delay(3_000).then(() => false),
  ]);
  if (!exited && child.exitCode === null && child.signalCode === null) {
    signalGatewayProcess(child, "SIGKILL");
    await Promise.race([
      new Promise<void>((resolve) => {
        child.once("exit", () => {
          resolve();
        });
      }),
      delay(3_000),
    ]);
  }
}

type GatewayHarness = {
  runtimeRoot: string;
  state: OpenClawTestState;
  port: number;
  gateway: GatewayProcess;
  client: GatewayClient;
  events: EventFrame[];
  model: ModelServerState & { failures: string[]; port: number };
  reconnect: () => Promise<GatewayClient>;
  close: () => Promise<void>;
};

async function startGatewayHarness(params: {
  repoDir: string;
  label: string;
  outputDir: string;
  chunkChars: number;
  intervalMs: number;
}): Promise<GatewayHarness> {
  const runtimeRoot = path.resolve(params.repoDir);
  await fs.access(path.join(runtimeRoot, "dist", "index.js"));
  const state = await createOpenClawTestState({
    label: `streaming-proof-${params.label}`,
    layout: "home",
    applyEnv: false,
  });
  const portBlock = await getFreePortBlockWithPermissionFallback({
    offsets: [0, 1],
    fallbackBase: 48_000,
  });
  const port = portBlock;
  const modelPort = portBlock + 1;
  const model = await createModelServer({
    port: modelPort,
    chunkChars: params.chunkChars,
    intervalMs: params.intervalMs,
    mediaDir: state.statePath("media", "tool-speech-synthesis"),
  });
  const token = `streaming-proof-${randomUUID()}`;
  const modelBaseUrl = `http://127.0.0.1:${modelPort}/v1`;
  await state.writeConfig({
    ...BASE_GATEWAY_BENCH_CONFIG,
    gateway: {
      ...BASE_GATEWAY_BENCH_CONFIG.gateway,
      port,
      auth: { mode: "token", token },
      controlUi: { enabled: false, allowedOrigins: [`http://127.0.0.1:${port}`] },
    },
    agents: {
      ownership: "explicit",
      defaults: {
        model: "openai/streaming-proof",
        models: {
          "openai/streaming-proof": {
            agentRuntime: { id: "openclaw" },
            params: { transport: "sse", openaiWsWarmup: false },
          },
        },
        maxConcurrent: 4,
        skipBootstrap: true,
        skills: [],
      },
      entries: { main: { workspace: state.workspaceDir } },
    },
    models: {
      catalogRefresh: { enabled: false },
      providers: {
        openai: {
          api: "openai-responses",
          apiKey: "synthetic-loopback-only",
          baseUrl: modelBaseUrl,
          agentRuntime: { id: "openclaw" },
          request: { allowPrivateNetwork: true },
          models: [
            {
              id: "streaming-proof",
              name: "Streaming proof",
              reasoning: false,
              input: ["text"],
              contextWindow: 1_000_000,
              maxTokens: 200_000,
            },
          ],
        },
      },
    },
    tools: { profile: "minimal", alsoAllow: ["tts"] },
    tts: {
      enabled: true,
      provider: "openai",
      providers: {
        openai: {
          apiKey: "synthetic-loopback-only",
          baseUrl: modelBaseUrl,
          model: "gpt-4o-mini-tts",
          voice: "alloy",
          responseFormat: "wav",
        },
      },
    },
    plugins: { enabled: true, allow: ["openai"], slots: { memory: "none" } },
    cron: { enabled: false },
    logging: {
      level: "error",
      consoleLevel: "silent",
      file: path.join(params.outputDir, `gateway-${params.label}.log`),
    },
  });
  const { ensureCanonicalGatewayOwnerProfile } =
    await import("../src/state/user-profile-writes.js");
  await ensureCanonicalGatewayOwnerProfile("Streaming proof operator", { env: state.env });
  const deviceIdentity = await withEnvAsync(state.env, () =>
    ensurePairedTestGatewayClientIdentity({ displayName: "streaming-proof" }),
  );
  const gatewayEnv: NodeJS.ProcessEnv = {
    ...state.env,
    OPENCLAW_GATEWAY_TOKEN: "",
    OPENCLAW_GATEWAY_PASSWORD: "",
    OPENCLAW_SKIP_CHANNELS: "1",
    OPENCLAW_SKIP_PROVIDERS: "1",
    OPENCLAW_SKIP_GMAIL_WATCHER: "1",
    OPENCLAW_SKIP_CRON: "1",
    OPENCLAW_SKIP_BROWSER_CONTROL_SERVER: "1",
    OPENCLAW_SKIP_CANVAS_HOST: "1",
    OPENCLAW_TEST_MINIMAL_GATEWAY: "0",
    OPENCLAW_BUNDLED_PLUGINS_DIR: path.join(runtimeRoot, "dist", "extensions"),
  };
  const stdout: string[] = [];
  const stderr: string[] = [];
  const gateway = spawn(
    process.execPath,
    [
      path.join(runtimeRoot, "dist", "index.js"),
      "gateway",
      "--port",
      String(port),
      "--bind",
      "loopback",
      "--allow-unconfigured",
    ],
    {
      cwd: runtimeRoot,
      env: gatewayEnv,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    },
  );
  gateway.stdout.setEncoding("utf8");
  gateway.stderr.setEncoding("utf8");
  gateway.stdout.on("data", (chunk) => stdout.push(String(chunk)));
  gateway.stderr.on("data", (chunk) => stderr.push(String(chunk)));
  const logs = () => `stdout:\n${stdout.join("")}\nstderr:\n${stderr.join("")}`;
  let client: GatewayClient | undefined;
  try {
    await waitForGatewayPort({ child: gateway, port, timeoutMs: 60_000, logs });
    const events: EventFrame[] = [];
    client = await connectAdminClient({
      port,
      token,
      deviceIdentity,
      onEvent: (event) => events.push(event),
    });
    const reconnect = async () =>
      await connectAdminClient({
        port,
        token,
        deviceIdentity,
        onEvent: (event) => events.push(event),
      });
    return {
      runtimeRoot,
      state,
      port,
      gateway,
      client,
      events,
      model,
      reconnect,
      close: async () => {
        await client?.stopAndWait({ timeoutMs: 2_000 }).catch(() => {});
        await stopGatewayProcess(gateway).catch(() => {});
        await model.close().catch(() => {});
        await state.cleanup();
      },
    };
  } catch (error) {
    await stopGatewayProcess(gateway).catch(() => {});
    await model.close().catch(() => {});
    await state.cleanup().catch(() => {});
    throw error;
  }
}
async function sendChatWithRetry(
  client: GatewayClient,
  params: { sessionKey: string; lane: LaneId },
): Promise<{ runId: string; startedAt: number }> {
  const deadline = Date.now() + 30_000;
  while (true) {
    const startedAt = performance.now();
    try {
      const started = await client.request<{ runId?: unknown; status?: unknown }>("chat.send", {
        sessionKey: params.sessionKey,
        message: `proof-lane:${params.lane} Execute the synthetic streaming proof.`,
        idempotencyKey: `streaming-proof-${params.lane}-${randomUUID()}`,
        originatingChannel: "webchat",
        originatingTo: params.sessionKey,
        originatingAccountId: "default",
      });
      assert(
        started.status === "started" && typeof started.runId === "string",
        "chat.send did not start a run",
      );
      return { runId: started.runId, startedAt };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (
        !message.includes("chat.send unavailable during gateway startup") ||
        Date.now() >= deadline
      ) {
        throw error;
      }
      await delay(250);
    }
  }
}

async function runSingleLane(params: {
  harness: GatewayHarness;
  lane: LaneId;
  skipHistory?: boolean;
}): Promise<LaneRun & { latencyMs: number }> {
  const sessionKey = `agent:main:streaming-proof-${params.lane}-${randomUUID().slice(0, 8)}`;
  const subscriptionId = `streaming-proof-${params.lane}-${randomUUID().slice(0, 8)}`;
  await params.harness.client.request("sessions.create", {
    key: sessionKey,
    label: `Streaming proof ${params.lane}`,
  });
  await params.harness.client.request("sessions.messages.subscribe", {
    key: sessionKey,
    subscriptionId,
  });
  const { runId, startedAt } = await sendChatWithRetry(params.harness.client, {
    sessionKey,
    lane: params.lane,
  });
  const waited = await params.harness.client.request<{ status?: unknown }>(
    "agent.wait",
    { runId, timeoutMs: 180_000 },
    { timeoutMs: 190_000 },
  );
  const latencyMs = performance.now() - startedAt;
  assert(waited.status === "ok", `agent.wait failed: ${JSON.stringify(waited)}`);
  await delay(100);

  const frames: ChatEvent[] = [];
  for (const event of params.harness.events) {
    if (event.event !== "chat" || !isRecord(event.payload)) {
      continue;
    }
    if (event.payload.runId !== runId) {
      continue;
    }
    frames.push(event.payload as ChatEvent);
  }

  let liveText = "";
  let maxLiveChars = 0;
  let replaceFrames = 0;
  let appendFrames = 0;
  let finalAfterReplace = false;
  let finalText = "";
  let finalMessage: unknown;
  let hasFinal = false;
  const snapshots: DeltaPublication[] = [];
  for (const frame of frames) {
    if (frame.state === "delta") {
      const replace = frame.replace === true;
      if (replace) {
        replaceFrames += 1;
        liveText = frame.deltaText;
      } else {
        appendFrames += 1;
        liveText += frame.deltaText;
      }
      maxLiveChars = Math.max(maxLiveChars, liveText.length);
      snapshots.push({
        replace,
        length: liveText.length,
        hasContent: liveText.length > 0,
      });
    } else if (frame.state === "final") {
      hasFinal = true;
      finalMessage = frame.message;
      finalText = messageText(frame.message);
      finalAfterReplace = replaceFrames > 0;
    }
  }

  if (frames.length === 0 && !params.skipHistory) {
    const recentEvents = params.harness.events.slice(-20).map((event) => ({
      event: event.event,
      payload: isRecord(event.payload)
        ? {
            runId: event.payload.runId,
            state: event.payload.state,
            stream: event.payload.stream,
            keys: Object.keys(event.payload).slice(0, 20),
          }
        : undefined,
    }));
    console.error(
      "PROOF_DEBUG",
      JSON.stringify({
        runId,
        waited,
        totalEvents: params.harness.events.length,
        recentEvents,
        snapshotLength: liveText.length,
        finalLength: finalText.length,
      }),
    );
  }
  const initialHistory = params.skipHistory
    ? undefined
    : await readHistoryWithRetry(
        params.harness.client,
        sessionKey,
        sourceForHistory(params.lane, params.harness),
      );
  const source = buildLaneSource(
    params.lane,
    params.lane === "tts-managed-media" ? [...params.harness.model.audioPaths][0] : undefined,
  );
  return {
    lane: params.lane,
    sessionKey,
    rawSourceLength: source.source.length,
    endMarker: source.endMarker,
    frames,
    snapshots,
    maxLiveChars,
    liveText,
    finalText,
    finalMessage,
    hasFinal,
    replaceFrames,
    appendFrames,
    finalAfterReplace,
    initialHistory,
    latencyMs,
  };
}

async function readHistoryWithRetry(
  client: GatewayClient,
  sessionKey: string,
  endMarker: string,
  timeoutMs = 8_000,
): Promise<unknown> {
  const deadline = Date.now() + timeoutMs;
  let history: unknown;
  do {
    history = await client.request<{ messages?: unknown[] }>(
      "chat.history",
      { sessionKey, maxChars: 500_000, maxBytes: 2_000_000 },
      { timeoutMs: 30_000 },
    );
    if (historyHasContinuation(history, endMarker)) {
      return history;
    }
    if (Date.now() < deadline) {
      await delay(200);
    }
  } while (Date.now() < deadline);
  const record = isRecord(history) ? history : {};
  const messages = Array.isArray(record.messages) ? record.messages : [];
  console.error(
    "HISTORY_DEBUG",
    JSON.stringify({
      messageCount: messages.length,
      roles: messages.map((message) => (isRecord(message) ? message.role : typeof message)),
      contentLengths: messages.map((message) => messageText(message).length),
      keys: Object.keys(record),
      serializedLength: JSON.stringify(history ?? null).length,
      hasPlaceholder: historyHasContinuation(history, endMarker),
      hasEndMarker: JSON.stringify(history ?? null).includes(endMarker),
    }),
  );
  return history;
}

function sourceForHistory(lane: LaneId, harness: GatewayHarness): string {
  return buildLaneSource(
    lane,
    lane === "tts-managed-media" ? [...harness.model.audioPaths][0] : undefined,
  ).endMarker;
}

function historyLeaks(history: unknown, tokens: readonly string[]): boolean {
  const serialized = JSON.stringify(history ?? null);
  return tokens.some((token) => token.length > 0 && serialized.includes(token));
}

function historyHasContinuation(history: unknown, endMarker: string): boolean {
  const serialized = JSON.stringify(history ?? null);
  return serialized.includes(HISTORY_PLACEHOLDER) || serialized.includes(endMarker);
}

function laneForbiddenTokens(lane: LaneId, audioPath?: string): readonly string[] {
  const source = buildLaneSource(lane, audioPath);
  return source.forbiddenTokens;
}

function assertLaneResult(result: LaneResult): void {
  const diagnostics = JSON.stringify(result);
  const check = (condition: unknown, message: string) => {
    assert(condition, `${message} ${diagnostics}`);
  };
  check(
    result.rawWorkloadChars > LIVE_CAP_CHARS,
    `${result.lane}: raw workload did not exceed cap`,
  );
  check(result.replaceFrameCount > 0, `${result.lane}: missing replace frame`);
  check(result.appendFrameCount > 0, `${result.lane}: missing append frame`);
  check(
    result.finalAfterReplace,
    `${result.lane}: terminal continuation did not follow replacement`,
  );
  check(result.publishedBeforeCap, `${result.lane}: no live publication before cap`);
  check(
    result.maxLiveSnapshotChars <= LIVE_CAP_CHARS,
    `${result.lane}: live snapshot exceeded cap`,
  );
  check(result.finalLiveChars <= LIVE_CAP_CHARS, `${result.lane}: final live text exceeded cap`);
  check(result.terminalChars <= LIVE_CAP_CHARS, `${result.lane}: terminal message exceeded cap`);
  check(result.finalContainsEndMarker, `${result.lane}: final text lost continuation marker`);
  check(!result.privateSentinelLeaked, `${result.lane}: private sentinel leaked`);
  check(!result.filteredSyntaxLeaked, `${result.lane}: filtered syntax leaked`);
  check(
    result.historyPlaceholderOrVisibleContinuation,
    `${result.lane}: history lost placeholder and continuation`,
  );
  check(
    result.reconnectHistoryPlaceholderOrVisibleContinuation,
    `${result.lane}: reconnect history lost placeholder and continuation`,
  );
  check(
    !result.reconnectPrivateSentinelLeaked,
    `${result.lane}: reconnect history leaked private sentinel`,
  );
  check(
    !result.reconnectFilteredSyntaxLeaked,
    `${result.lane}: reconnect history leaked filtered syntax`,
  );
  if (result.tts) {
    check(result.tts.speechRequests >= 1, "tts-managed-media: speech endpoint was not called");
    check(result.tts.toolCalls >= 1, "tts-managed-media: tts tool was not called");
    check(result.tts.validWave, "tts-managed-media: speech response was not valid WAVE");
    check(result.tts.audioFileFound, "tts-managed-media: generated audio file was not found");
    check(!result.tts.mediaPathLeaked, "tts-managed-media: local media path leaked");
    check(!result.tts.mediaDirectiveLeaked, "tts-managed-media: MEDIA directive leaked");
  }
}

async function runProof(params: {
  repoDir: string;
  outputDir: string;
  lanes: readonly LaneId[];
  chunkChars: number;
}): Promise<LaneResult[]> {
  const harness = await startGatewayHarness({
    repoDir: params.repoDir,
    label: "candidate-proof",
    outputDir: params.outputDir,
    chunkChars: params.chunkChars,
    intervalMs: PROOF_INTERVAL_MS,
  });
  try {
    const runs: Array<LaneRun & { latencyMs: number }> = [];
    for (const lane of params.lanes) {
      runs.push(await runSingleLane({ harness, lane }));
    }
    assert.equal(harness.model.failures.length, 0, harness.model.failures.join("\n"));
    await harness.client.stopAndWait({ timeoutMs: 2_000 });
    const reconnected = await harness.reconnect();
    const reconnectHistories = new Map<LaneId, unknown>();
    try {
      for (const run of runs) {
        reconnectHistories.set(
          run.lane,
          await readHistoryWithRetry(reconnected, run.sessionKey, run.endMarker),
        );
      }
    } finally {
      await reconnected.stopAndWait({ timeoutMs: 2_000 }).catch(() => {});
    }

    const results: LaneResult[] = [];
    for (const run of runs) {
      const audioPath =
        run.lane === "tts-managed-media" ? [...harness.model.audioPaths][0] : undefined;
      const forbidden = laneForbiddenTokens(run.lane, audioPath);
      const reconnectHistory = reconnectHistories.get(run.lane);
      let audioFileFound = false;
      if (run.lane === "tts-managed-media") {
        for (const candidate of harness.model.audioPaths) {
          try {
            await fs.access(candidate);
            audioFileFound = true;
          } catch {}
        }
      }
      const surfaces = JSON.stringify({
        frames: run.frames,
        finalMessage: run.finalMessage,
        history: run.initialHistory,
        reconnectHistory,
      });
      const tts =
        run.lane === "tts-managed-media"
          ? {
              speechRequests: harness.model.speechRequests,
              toolCalls: harness.model.toolCalls,
              validWave: harness.model.validWave,
              audioFileFound,
              mediaPathLeaked:
                surfaces.includes("tool-speech-synthesis") ||
                (audioPath !== undefined &&
                  (surfaces.includes(audioPath) || surfaces.includes(path.basename(audioPath)))),
              mediaDirectiveLeaked: surfaces.includes("MEDIA:"),
            }
          : undefined;
      const result: LaneResult = {
        lane: run.lane,
        rawWorkloadChars: run.rawSourceLength,
        frameCount: run.frames.length,
        replaceFrameCount: run.replaceFrames,
        appendFrameCount: run.appendFrames,
        finalAfterReplace: run.finalAfterReplace,
        publishedBeforeCap: run.snapshots.some(
          (snapshot) => snapshot.hasContent && snapshot.length < LIVE_CAP_CHARS,
        ),
        maxLiveSnapshotChars: run.maxLiveChars,
        finalLiveChars: run.liveText.length,
        terminalChars: run.finalText.length,
        finalContainsEndMarker: run.finalText.includes(run.endMarker),
        privateSentinelLeaked: surfaces.includes(PRIVATE_SENTINEL),
        filteredSyntaxLeaked: forbidden.some((token) => surfaces.includes(token)),
        historyPlaceholderOrVisibleContinuation: historyHasContinuation(
          run.initialHistory,
          run.endMarker,
        ),
        reconnectHistoryPlaceholderOrVisibleContinuation: historyHasContinuation(
          reconnectHistory,
          run.endMarker,
        ),
        reconnectPrivateSentinelLeaked: historyLeaks(reconnectHistory, [PRIVATE_SENTINEL]),
        reconnectFilteredSyntaxLeaked: historyLeaks(reconnectHistory, forbidden),
        tts,
      };
      results.push(result);
    }
    for (const result of results) {
      assertLaneResult(result);
    }
    return results;
  } finally {
    await harness.close();
  }
}

async function loadOwnerChunkMap(runtimeRoot: string): Promise<Map<string, Set<string>>> {
  const mapDir = path.join(runtimeRoot, "dist", ".source-module-urls");
  const ownersByChunk = new Map<string, Set<string>>();
  const entries = await fs.readdir(mapDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) {
      continue;
    }
    const payload = JSON.parse(await fs.readFile(path.join(mapDir, entry.name), "utf8")) as {
      chunks?: Array<{ output?: unknown; sources?: unknown }>;
    };
    for (const chunk of payload.chunks ?? []) {
      if (typeof chunk.output !== "string" || !Array.isArray(chunk.sources)) {
        continue;
      }
      const owners = new Set<string>();
      for (const source of chunk.sources) {
        if (typeof source === "string" && OWNER_SOURCES.has(source)) {
          owners.add(source);
        }
      }
      if (owners.size === 0) {
        continue;
      }
      const basename = path.basename(chunk.output);
      const existing = ownersByChunk.get(basename) ?? new Set<string>();
      for (const owner of owners) {
        existing.add(owner);
      }
      ownersByChunk.set(basename, existing);
    }
  }
  return ownersByChunk;
}

async function analyzeProfile(params: {
  runtimeRoot: string;
  profilePath: string;
  ownersByChunk: Map<string, Set<string>>;
}): Promise<ProfileAnalysis> {
  const profile = JSON.parse(await fs.readFile(params.profilePath, "utf8")) as {
    nodes?: Array<{
      id: number;
      callFrame?: { functionName?: string; url?: string };
      children?: number[];
    }>;
    samples?: number[];
  };
  const nodes = new Map<number, { callFrame?: { functionName?: string; url?: string } }>();
  const parents = new Map<number, number>();
  for (const node of profile.nodes ?? []) {
    nodes.set(node.id, { callFrame: node.callFrame });
    for (const child of node.children ?? []) {
      parents.set(child, node.id);
    }
  }
  const ownerByNode = new Map<number, Set<string>>();
  for (const node of profile.nodes ?? []) {
    const url = node.callFrame?.url ?? "";
    if (!url) {
      continue;
    }
    const owners = params.ownersByChunk.get(path.basename(url));
    if (owners?.size) {
      ownerByNode.set(node.id, owners);
    }
  }
  const ownerSamples: Record<string, number> = {};
  let nonIdleSamples = 0;
  let ownerUnionSamples = 0;
  let totalSamples = 0;
  for (const sample of profile.samples ?? []) {
    totalSamples += 1;
    let current: number | undefined = sample;
    let idle = false;
    const owners = new Set<string>();
    while (current !== undefined) {
      const node = nodes.get(current);
      if ((node?.callFrame?.functionName ?? "").toLowerCase() === "(idle)") {
        idle = true;
      }
      for (const owner of ownerByNode.get(current) ?? []) {
        owners.add(owner);
      }
      current = parents.get(current);
    }
    if (idle) {
      continue;
    }
    nonIdleSamples += 1;
    if (owners.size > 0) {
      ownerUnionSamples += 1;
      for (const owner of owners) {
        ownerSamples[owner] = (ownerSamples[owner] ?? 0) + 1;
      }
    }
  }
  return { totalSamples, nonIdleSamples, ownerUnionSamples, ownerSamples };
}
async function runBenchmarkTrial(params: {
  repoDir: string;
  role: "base" | "candidate";
  outputDir: string;
  lane: LaneId;
  chunkChars: number;
  ownersByChunk: Map<string, Set<string>>;
  trialIndex: number;
}): Promise<TrialResult> {
  const harness = await startGatewayHarness({
    repoDir: params.repoDir,
    label: `${params.role}-bench-${params.trialIndex}`,
    outputDir: params.outputDir,
    chunkChars: params.chunkChars,
    intervalMs: BENCH_INTERVAL_MS,
  });
  try {
    let receiptError: unknown;
    const receiptPromise = harness.client
      .request<ProfileReceipt>(
        "diagnostics.cpuProfile",
        { windows: BENCH_PROFILE_WINDOWS, windowMs: 5_000 },
        { timeoutMs: 45_000 },
      )
      .catch((error: unknown) => {
        receiptError = error;
        return undefined;
      });
    await delay(300);
    const run = await runSingleLane({ harness, lane: params.lane, skipHistory: true });
    const receipt = await receiptPromise;
    if (receiptError) {
      throw receiptError;
    }
    assert(receipt?.path, "diagnostics.cpuProfile did not return an artifact path");
    assert.equal(harness.model.failures.length, 0, harness.model.failures.join("\n"));
    const profile = await analyzeProfile({
      runtimeRoot: harness.runtimeRoot,
      profilePath: receipt.path,
      ownersByChunk: params.ownersByChunk,
    });
    return { role: params.role, latencyMs: run.latencyMs, profile };
  } finally {
    await harness.close();
  }
}

function summarize(values: readonly number[]): TrialSummary {
  assert(values.length > 0, "cannot summarize an empty sample set");
  const sorted = values.toSorted((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  const median =
    sorted.length % 2 === 0
      ? ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
      : (sorted[middle] ?? 0);
  const p95 = sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] ?? 0;
  return {
    samples: values.length,
    median,
    p95,
    min: sorted[0] ?? 0,
    max: sorted[sorted.length - 1] ?? 0,
  };
}

function summarizeTrials(trials: readonly TrialResult[]) {
  const owners = new Set<string>();
  for (const trial of trials) {
    for (const owner of Object.keys(trial.profile.ownerSamples)) {
      owners.add(owner);
    }
  }
  const sortedOwners = [...owners].toSorted();
  return {
    latencyMs: summarize(trials.map((trial) => trial.latencyMs)),
    profile: {
      totalSamples: summarize(trials.map((trial) => trial.profile.totalSamples)),
      nonIdleSamples: summarize(trials.map((trial) => trial.profile.nonIdleSamples)),
      ownerUnionSamples: summarize(trials.map((trial) => trial.profile.ownerUnionSamples)),
      ownerSamples: Object.fromEntries(
        sortedOwners.map((owner) => [
          owner,
          summarize(trials.map((trial) => trial.profile.ownerSamples[owner] ?? 0)),
        ]),
      ),
    },
  };
}

function renderMarkdown(summary: {
  kind: string;
  lanes?: LaneResult[];
  comparison?: {
    lane: LaneId;
    workload: unknown;
    order: Array<"base" | "candidate">;
    base: ReturnType<typeof summarizeTrials>;
    candidate: ReturnType<typeof summarizeTrials>;
    acceptance: {
      functionalProofPassed: boolean;
      workComparable: boolean;
      latencyComparable: boolean;
    };
  };
}): string {
  const lines = [
    "# Shipped Gateway streaming proof",
    "",
    `Generated: ${new Date().toISOString()}`,
    "",
  ];
  if (summary.lanes) {
    lines.push(
      "## Functional proof",
      "",
      "The script launched the shipped `dist/index.js gateway` entrypoint, drove real WebSocket `chat.send` / `agent.wait` turns, and checked each lane across live deltas, the terminal frame, `chat.history`, and a new connection after reconnect.",
      "",
      "| Lane | Raw chars | Replace frames | Terminal after replace | Max live | Final live | Terminal | Private leak | Filter leak | History | TTS |",
      "| --- | ---: | ---: | --- | ---: | ---: | ---: | --- | --- | --- | --- |",
    );
    for (const lane of summary.lanes) {
      const tts = lane.tts
        ? `speech=${lane.tts.speechRequests}, tool=${lane.tts.toolCalls}, wav=${lane.tts.validWave}, file=${lane.tts.audioFileFound}`
        : "n/a";
      lines.push(
        `| ${lane.lane} | ${lane.rawWorkloadChars} | ${lane.replaceFrameCount} | ${lane.finalAfterReplace ? "pass" : "FAIL"} | ${lane.maxLiveSnapshotChars} | ${lane.finalLiveChars} | ${lane.terminalChars} | ${lane.privateSentinelLeaked ? "FAIL" : "pass"} | ${lane.filteredSyntaxLeaked ? "FAIL" : "pass"} | ${lane.historyPlaceholderOrVisibleContinuation && lane.reconnectHistoryPlaceholderOrVisibleContinuation ? "pass" : "FAIL"} | ${tts} |`,
      );
    }
    lines.push(
      "",
      "History checks accept either the documented oversized-message placeholder or a visible continuation marker. The 128 KiB single-message history limit is existing shipped behavior.",
      "",
    );
  }
  if (summary.comparison) {
    const { comparison } = summary;
    lines.push(
      "## Base versus candidate",
      "",
      `Representative lane: \`${comparison.lane}\`.`,
      "",
      `Workload: ${JSON.stringify(comparison.workload)}`,
      "",
      `Interleaved order: ${comparison.order.join(" -> ")}`,
      "",
      "| Role | Latency median ms | Latency p95 ms | Total samples median | Non-idle samples median | Owner union median | Owner union p95 |",
      "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    );
    for (const [role, value] of [
      ["base", comparison.base],
      ["candidate", comparison.candidate],
    ] as const) {
      lines.push(
        `| ${role} | ${value.latencyMs.median.toFixed(2)} | ${value.latencyMs.p95.toFixed(2)} | ${value.profile.totalSamples.median.toFixed(1)} | ${value.profile.nonIdleSamples.median.toFixed(1)} | ${value.profile.ownerUnionSamples.median.toFixed(1)} | ${value.profile.ownerUnionSamples.p95.toFixed(1)} |`,
      );
    }
    lines.push(
      "",
      "Profiler figures are CPU profile sample counts from `diagnostics.cpuProfile`, not exact wall-clock CPU time. Owner attribution maps each runtime chunk through that runtime build's own `.source-module-urls` metadata.",
      "",
      `Acceptance: functional proof ${comparison.acceptance.functionalProofPassed ? "passed" : "did not pass"}; candidate owner-union median no more than 10% above base: ${comparison.acceptance.workComparable ? "yes" : "no"}; candidate latency median no more than 10% above base: ${comparison.acceptance.latencyComparable ? "yes" : "no"}.`,
      "",
    );
  }
  return `${lines.join("\n")}\n`;
}

function parseMode(raw: string | undefined): ProofMode {
  if (raw === undefined) {
    return "full";
  }
  assert(raw === "proof" || raw === "compare" || raw === "full", "unsupported --mode");
  return raw;
}

function parsePositiveInteger(raw: string | undefined, fallback: number, label: string): number {
  if (raw === undefined) {
    return fallback;
  }
  const parsed = Number(raw);
  assert(Number.isInteger(parsed) && parsed > 0, `${label} must be a positive integer`);
  return parsed;
}

const { values } = parseArgs({
  options: {
    "repo-dir": { type: "string" },
    "base-repo-dir": { type: "string" },
    "output-dir": { type: "string" },
    mode: { type: "string" },
    lane: { type: "string" },
    "chunk-chars": { type: "string" },
    "benchmark-chunk-chars": { type: "string" },
    "trials-per-role": { type: "string" },
  },
});
assert(values["repo-dir"], "--repo-dir is required");
assert(values["output-dir"], "--output-dir is required");
const repoDir = path.resolve(values["repo-dir"]);
const baseRepoDir = values["base-repo-dir"] ? path.resolve(values["base-repo-dir"]) : undefined;
const outputDir = path.resolve(values["output-dir"]);
const mode = parseMode(values.mode);
const chunkChars = parsePositiveInteger(
  values["chunk-chars"],
  DEFAULT_CHUNK_CHARS,
  "--chunk-chars",
);
const benchmarkChunkChars = parsePositiveInteger(
  values["benchmark-chunk-chars"],
  values["chunk-chars"] ? chunkChars : 512,
  "--benchmark-chunk-chars",
);
const trialsPerRole = parsePositiveInteger(values["trials-per-role"], 3, "--trials-per-role");
const selectedLane = values.lane ?? "tts-managed-media";
assert((LANE_IDS as readonly string[]).includes(selectedLane), "unknown --lane");
const benchmarkLane = selectedLane as LaneId;
await fs.mkdir(outputDir, { recursive: true });

const proofLanes = values.lane ? [benchmarkLane] : [...LANE_IDS];
const lanes =
  mode === "proof" || mode === "full"
    ? await runProof({
        repoDir,
        outputDir,
        lanes: proofLanes,
        chunkChars,
      })
    : undefined;

let comparison:
  | {
      lane: LaneId;
      workload: unknown;
      order: Array<"base" | "candidate">;
      base: ReturnType<typeof summarizeTrials>;
      candidate: ReturnType<typeof summarizeTrials>;
      acceptance: {
        functionalProofPassed: boolean;
        workComparable: boolean;
        latencyComparable: boolean;
      };
    }
  | undefined;
if (mode === "compare" || mode === "full") {
  assert(baseRepoDir, "--base-repo-dir is required for compare and full modes");
  assert(trialsPerRole >= 3, "at least 3 trials per role are required");
  const baseOwners = await loadOwnerChunkMap(baseRepoDir);
  const candidateOwners = await loadOwnerChunkMap(repoDir);
  const order: Array<"base" | "candidate"> = [];
  for (let pair = 0; pair < trialsPerRole; pair += 1) {
    const first = pair % 2 === 0 ? "base" : "candidate";
    const second = first === "base" ? "candidate" : "base";
    order.push(first, second);
  }
  const trials: TrialResult[] = [];
  for (const [index, role] of order.entries()) {
    const result = await runBenchmarkTrial({
      repoDir: role === "base" ? baseRepoDir : repoDir,
      role,
      outputDir,
      lane: benchmarkLane,
      chunkChars: benchmarkChunkChars,
      ownersByChunk: role === "base" ? baseOwners : candidateOwners,
      trialIndex: index,
    });
    trials.push(result);
  }
  const base = summarizeTrials(trials.filter((trial) => trial.role === "base"));
  const candidate = summarizeTrials(trials.filter((trial) => trial.role === "candidate"));
  const workComparable =
    candidate.profile.ownerUnionSamples.median <=
    base.profile.ownerUnionSamples.median * (1 + COMPARABILITY_TOLERANCE);
  const latencyComparable =
    candidate.latencyMs.median <= base.latencyMs.median * (1 + COMPARABILITY_TOLERANCE);
  comparison = {
    lane: benchmarkLane,
    workload: {
      rawChars: Math.ceil(WORKLOAD_CHARS),
      chunkChars: benchmarkChunkChars,
      chunkIntervalMs: BENCH_INTERVAL_MS,
      profileWindows: BENCH_PROFILE_WINDOWS,
      profileWindowMs: 5_000,
      trialsPerRole,
    },
    order,
    base,
    candidate,
    acceptance: {
      functionalProofPassed: lanes !== undefined,
      workComparable,
      latencyComparable,
    },
  };
}

const summary = {
  schemaVersion: 1,
  kind: "real-shipped-gateway-chat-streaming-proof",
  lanes,
  comparison,
};
await fs.writeFile(
  path.join(outputDir, "summary.json"),
  `${JSON.stringify(summary, null, 2)}\n`,
  "utf8",
);
await fs.writeFile(path.join(outputDir, "summary.md"), renderMarkdown(summary), "utf8");
console.log(JSON.stringify(summary, null, 2));
assert(
  comparison === undefined ||
    (comparison.acceptance.workComparable && comparison.acceptance.latencyComparable),
  `candidate comparison exceeded the 10% tolerance: owner base=${comparison?.base.profile.ownerUnionSamples.median}, candidate=${comparison?.candidate.profile.ownerUnionSamples.median}; latency base=${comparison?.base.latencyMs.median}, candidate=${comparison?.candidate.latencyMs.median}`,
);
