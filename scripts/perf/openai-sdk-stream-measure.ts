/**
 * Real OpenAI transport + SDK against synthetic loopback SSE (300 deltas/turn).
 * node --import ./scripts/tsx.mjs scripts/perf/openai-sdk-stream-measure.ts
 *   --api completions --turns 20 --mode allocation --output .local/openai-stream.json
 * Run timing and allocation separately, alternating already-prepared base/candidate
 * checkouts. --owner accepts an alternate completions transport module in the same
 * source tree. Allocation profiles retain dependency frames; no provider credentials.
 * Requests and events are hashed outside measurement (only timestamps normalized).
 * Add --api responses --text-only for 200 reasoning/text deltas without a tool call.
 * Use --chunks 1200 --first-event-timeout-ms 30000 --diagnostics for an observed
 * Responses stream with thousands of deltas and the first-event deadline enabled.
 * For network-free replay, pass --api responses --fixture <recorded.sse>.
 * Each run records its synthetic wire fixture at <output>.sse for later replay.
 * The recording must match this script's fixture and the selected --text-only mode;
 * replay splits its bytes into 1 KiB chunks before starting measurement.
 * For outbound counters, compare --managed --stall-monitor --concurrency 12
 * with and without --outbound-http-metrics, using --sse-padding-bytes 850.
 * Use --history-turns 100 for long prompts and --native-fixture with --fixture
 * to measure the native Responses route against an in-process mock fetch.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { Session } from "node:inspector/promises";
import { loadavg } from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { promiseHooks } from "node:v8";
import { configureAiTransportHost } from "../../packages/ai/src/host.js";
import { PROVIDER_STATE_SCOPE } from "../../packages/ai/src/provider-types.js";
import { claimConversationProviderState } from "../../packages/ai/src/session-resources.js";
import { createOpenAIResponsesTransportStreamFn } from "../../packages/ai/src/transports/openai-responses-client.js";
import type { Context, Model } from "../../packages/ai/src/types.js";
import { wrapStreamFnWithDiagnosticModelCallEvents } from "../../src/agents/embedded-agent-runner/run/attempt.model-diagnostic-events.js";
import { createDiagnosticTraceContext } from "../../src/infra/diagnostic-trace-context.js";
import { freezeJsonSnapshot, isDeeplyFrozenPlainData } from "../../src/shared/immutable-data.js";
import { startCollectedHeapSampling } from "../lib/heap-sampling.ts";

const { values } = parseArgs({
  options: {
    api: { type: "string", default: "completions" },
    turns: { type: "string", default: "20" },
    warmup: { type: "string", default: "10" },
    mode: { type: "string", default: "timing" },
    owner: { type: "string" },
    output: { type: "string" },
    fixture: { type: "string" },
    "text-only": { type: "boolean", default: false },
    chunks: { type: "string", default: "100" },
    "first-event-timeout-ms": { type: "string", default: "0" },
    diagnostics: { type: "boolean", default: false },
    managed: { type: "boolean", default: false },
    "stall-monitor": { type: "boolean", default: false },
    "outbound-http-metrics": { type: "boolean", default: false },
    concurrency: { type: "string", default: "1" },
    "wire-batch-size": { type: "string", default: "8" },
    "sse-padding-bytes": { type: "string", default: "0" },
    "history-turns": { type: "string", default: "0" },
    "native-fixture": { type: "boolean", default: false },
  },
});
assert(values.api === "completions" || values.api === "responses");
const textOnly = values["text-only"];
assert(!textOnly || values.api === "responses", "--text-only requires --api responses");
assert(["timing", "allocation", "count"].includes(values.mode));
assert(values.output, "--output is required");
const turns = Number(values.turns);
assert(Number.isSafeInteger(turns) && turns > 0);
const concurrency = Number(values.concurrency);
assert(Number.isSafeInteger(concurrency) && concurrency > 0 && turns % concurrency === 0);
const paddingBytes = Number(values["sse-padding-bytes"]);
assert(Number.isSafeInteger(paddingBytes) && paddingBytes >= 0);
const wireBatchSize = Number(values["wire-batch-size"]);
assert(Number.isSafeInteger(wireBatchSize) && wireBatchSize > 0);
assert(!values.managed || !values.fixture, "--managed requires the loopback fixture");
assert(!values["outbound-http-metrics"] || values.managed);
const nativeFixture = values["native-fixture"];
assert(!nativeFixture || (values.api === "responses" && values.fixture));
const historyTurns = Number(values["history-turns"]);
assert(Number.isSafeInteger(historyTurns) && historyTurns >= 0);
const warmup = Number(values.warmup);
assert(Number.isSafeInteger(warmup) && warmup >= 0);
const {
  createOpenAICompletionsTransportStreamFn,
}: typeof import("../../packages/ai/src/transports/openai-completions-transport.js") = await import(
  values.owner
    ? pathToFileURL(path.resolve(values.owner)).href
    : "../../packages/ai/src/transports/openai-completions-transport.js"
);
const delta = "A synthetic streaming delta café 🦞. ";
const count = Number(values.chunks);
assert(Number.isSafeInteger(count) && count >= 2);
const firstEventTimeoutMs = Number(values["first-event-timeout-ms"]);
assert(Number.isSafeInteger(firstEventTimeoutMs) && firstEventTimeoutMs >= 0);
const deltasPerTurn = count * (textOnly ? 2 : 3);
const text = delta.repeat(count);
const argsParts = ['{"query":"', ...Array.from({ length: count - 2 }, () => "synthetic "), '"}'];
const args = argsParts.join("");
const events: Record<string, unknown>[] = [];
if (values.api === "responses") {
  const reasoning = { id: "rs_fixture", type: "reasoning", summary: [] };
  const message = {
    id: "msg_fixture",
    type: "message",
    role: "assistant",
    status: "in_progress",
    content: [],
  };
  const tool = {
    id: "fc_fixture",
    call_id: "call_fixture",
    type: "function_call",
    name: "lookup",
    arguments: "",
  };
  const add = (item: object, index: number) =>
    events.push({ type: "response.output_item.added", output_index: index, item });
  const done = (item: object, index: number) =>
    events.push({ type: "response.output_item.done", output_index: index, item });
  add(reasoning, 0);
  events.push({
    type: "response.reasoning_summary_part.added",
    item_id: reasoning.id,
    output_index: 0,
    summary_index: 0,
    part: { type: "summary_text", text: "" },
  });
  for (let i = 0; i < count; i++) {
    events.push({
      type: "response.reasoning_summary_text.delta",
      item_id: reasoning.id,
      output_index: 0,
      summary_index: 0,
      delta,
    });
  }
  const finalReasoning = { ...reasoning, summary: [{ type: "summary_text", text }] };
  done(finalReasoning, 0);
  add(message, 1);
  events.push({
    type: "response.content_part.added",
    item_id: message.id,
    output_index: 1,
    content_index: 0,
    part: { type: "output_text", text: "", annotations: [] },
  });
  for (let i = 0; i < count; i++) {
    events.push({
      type: "response.output_text.delta",
      item_id: message.id,
      output_index: 1,
      content_index: 0,
      delta,
    });
  }
  const finalMessage = {
    ...message,
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };
  done(finalMessage, 1);
  const finalTool = { ...tool, arguments: args, status: "completed" };
  if (!textOnly) {
    add(tool, 2);
    for (const argumentDelta of argsParts) {
      events.push({
        type: "response.function_call_arguments.delta",
        item_id: tool.id,
        output_index: 2,
        delta: argumentDelta,
      });
    }
    done(finalTool, 2);
  }
  events.push({
    type: "response.completed",
    response: {
      id: "resp_fixture",
      status: "completed",
      output: textOnly ? [finalReasoning, finalMessage] : [finalReasoning, finalMessage, finalTool],
      usage: { input_tokens: 100, output_tokens: 300, total_tokens: 400 },
    },
  });
} else {
  const chunk = (contentDelta: object, finish_reason: string | null = null) => ({
    id: "chat_fixture",
    object: "chat.completion.chunk",
    created: 1,
    model: "fixture",
    choices: [{ index: 0, delta: contentDelta, finish_reason }],
  });
  for (let i = 0; i < count; i++) {
    events.push(chunk({ reasoning_content: delta }));
  }
  for (let i = 0; i < count; i++) {
    events.push(chunk({ content: delta }));
  }
  for (const [i, argumentsPart] of argsParts.entries()) {
    events.push(
      chunk({
        tool_calls: [
          {
            index: 0,
            ...(i === 0 ? { id: "call_fixture", type: "function" } : {}),
            function: { ...(i === 0 ? { name: "lookup" } : {}), arguments: argumentsPart },
          },
        ],
      }),
    );
  }
  events.push(chunk({}, "tool_calls"));
}
const frames = events.map((event) =>
  Buffer.from(
    `data: ${JSON.stringify(paddingBytes ? { ...event, fixture_padding: "x".repeat(paddingBytes) } : event)}\n\n`,
  ),
);
frames.push(Buffer.from("data: [DONE]\n\n"));
let capturedRequest = "";
let capture = false;
let requests = 0;
const server = createServer((req, res) => {
  let body = "";
  req.setEncoding("utf8");
  req.on("data", (chunk: string) => {
    body += chunk;
  });
  req.on("end", () => {
    if (capture) {
      capturedRequest = body;
    }
    requests++;
    res.writeHead(200, { "content-type": "text/event-stream" });
    void (async () => {
      for (const [i, frame] of frames.entries()) {
        res.write(frame);
        // Keep wire chunks realistic instead of handing the SDK one prebuilt body.
        if ((i + 1) % wireBatchSize === 0) {
          await setImmediate();
        }
      }
      res.end();
    })();
  });
});
const replay = values.fixture ? await readFile(values.fixture) : undefined;
await writeFile(`${values.output}.sse`, replay ?? Buffer.concat(frames));
if (replay) {
  const chunks = Array.from({ length: Math.ceil(replay.length / 1024) }, (_, index) =>
    replay.subarray(index * 1024, (index + 1) * 1024),
  );
  configureAiTransportHost({
    immutableData: nativeFixture ? { freezeJsonSnapshot, isDeeplyFrozenPlainData } : undefined,
    buildModelFetch: () => async (_input, init) => {
      if (capture) {
        capturedRequest = await new Response(init?.body).text();
      }
      requests++;
      let index = 0;
      return new Response(
        new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              const chunk = chunks[index++];
              if (chunk !== undefined) {
                controller.enqueue(chunk);
              } else {
                controller.close();
              }
            },
          },
          { highWaterMark: 0 },
        ),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
}
if (values.managed) {
  const { configureAiTransportBaseHost } = await import("../../src/llm/ai-transport-host.js");
  configureAiTransportBaseHost();
}
// Explicit loopback port range; fixture replay never opens a socket.
if (!replay) {
  for (let port = 41000; ; port++) {
    try {
      server.listen(port, "127.0.0.1");
      await once(server, "listening");
      break;
    } catch (error) {
      if (
        !(error instanceof Error && "code" in error && error.code === "EADDRINUSE") ||
        port >= 41999
      ) {
        throw error;
      }
    }
  }
}
const address = server.address();
assert(replay || (address && typeof address !== "string"));
const model: Model = {
  id: nativeFixture ? "gpt-6-astra" : "fixture",
  name: "Synthetic fixture",
  provider: "openai",
  api: values.api === "responses" ? "openai-responses" : "openai-completions",
  baseUrl: nativeFixture
    ? "https://api.openai.com/v1"
    : replay
      ? "https://fixture.invalid/v1"
      : `http://127.0.0.1:${address && typeof address !== "string" ? address.port : 41000}/v1`,
  reasoning: true,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128000,
  maxTokens: 4096,
};
const stream =
  values.api === "responses"
    ? createOpenAIResponsesTransportStreamFn()
    : createOpenAICompletionsTransportStreamFn();
let calls = 0;
const observedStream = values.diagnostics
  ? wrapStreamFnWithDiagnosticModelCallEvents(stream, {
      runId: "synthetic-openai-stream",
      sessionKey: "agent:synthetic:stream",
      provider: model.provider,
      model: model.id,
      trace: createDiagnosticTraceContext(),
      nextCallId: () => `synthetic-call-${++calls}`,
      suppressPluginHooks: true,
    })
  : stream;
const user = { role: "user" as const, content: "Run a synthetic lookup.", timestamp: 1 };
const context: Context = {
  messages: [
    ...Array.from({ length: historyTurns }, (_, index) => [
      freezeJsonSnapshot({
        role: "user" as const,
        content: `Synthetic history question ${index}. ${delta.repeat(24)}`,
        timestamp: index * 2,
      }),
      freezeJsonSnapshot({
        role: "assistant" as const,
        content: [
          { type: "text" as const, text: `Synthetic history answer ${index}. ${delta.repeat(24)}` },
        ],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { ...model.cost, total: 0 },
        },
        stopReason: "stop" as const,
        timestamp: index * 2 + 1,
      }),
    ]).flat(),
    nativeFixture ? freezeJsonSnapshot(user) : user,
  ],
  tools: [
    {
      name: "lookup",
      description: "Synthetic lookup",
      parameters: {
        type: "object" as const,
        properties: { query: { type: "string" } },
        required: ["query"],
      },
    },
  ],
};
const stateScope = nativeFixture
  ? claimConversationProviderState("responses-stream-measure")
  : undefined;
let eventCount = 0;
const run = async (hash?: ReturnType<typeof createHash>) => {
  const options = {
    apiKey: "synthetic-fixture-key",
    transport: "sse" as const,
    firstEventTimeoutMs,
    ...(nativeFixture
      ? { reasoningEffort: "low" as const, [PROVIDER_STATE_SCOPE]: stateScope }
      : {}),
  };
  const result = await observedStream(model, context, options);
  let terminal = false;
  for await (const event of result) {
    eventCount++;
    hash?.update(JSON.stringify(event, (key, value: unknown) => (key === "timestamp" ? 0 : value)));
    if (event.type === "error") {
      throw new Error(event.error.errorMessage);
    }
    if (event.type === "done") {
      terminal = true;
      assert.equal(event.message.stopReason, textOnly ? "stop" : "toolUse");
      if (!textOnly) {
        const tool = event.message.content.find((part) => part.type === "toolCall");
        assert(tool?.type === "toolCall");
        assert.deepEqual(tool.arguments, JSON.parse(args));
      }
    }
  }
  assert(terminal);
  assert.equal((await result.result()).stopReason, textOnly ? "stop" : "toolUse");
};
const inspector = new Session();
let stopCounting: ReturnType<typeof promiseHooks.createHook> | undefined;
const httpMetrics = values["outbound-http-metrics"]
  ? await import("../../src/infra/net/outbound-http-body-metrics.js")
  : undefined;
const stopHttpMetrics = httpMetrics?.observeOutboundHttpBodies();
const stallMonitor = values["stall-monitor"]
  ? (await import("../../src/infra/main-thread-stall.js")).createMainThreadStallMonitor()
  : undefined;
stallMonitor?.setEventLoopSampling(true);
try {
  capture = true;
  const hash = createHash("sha256");
  await run(hash);
  capture = false;
  const eventHash = hash.digest("hex");
  const requestHash = createHash("sha256").update(capturedRequest).digest("hex");
  if (nativeFixture) {
    await writeFile(`${values.output}.request.json`, capturedRequest);
  }
  for (let i = 0; i < warmup; i++) {
    await run();
  }
  eventCount = 0;
  requests = 0;
  if (values.mode === "allocation") {
    await startCollectedHeapSampling(inspector, 32768);
  }
  let promises = 0;
  if (values.mode === "count") {
    stopCounting = promiseHooks.createHook({ init: () => promises++ });
  }
  const turnTimings: number[] = [];
  const hostLoad = loadavg();
  const cpuStart = process.cpuUsage();
  const threadStart = process.threadCpuUsage();
  const start = performance.now();
  const timedRun = async () => {
    const turnStart = performance.now();
    await run();
    turnTimings.push(performance.now() - turnStart);
  };
  for (let i = 0; i < turns; i += concurrency) {
    if (concurrency === 1) {
      await timedRun();
    } else {
      await Promise.all(Array.from({ length: concurrency }, timedRun));
    }
  }
  const elapsedMs = performance.now() - start;
  const cpu = process.cpuUsage(cpuStart);
  const thread = process.threadCpuUsage(threadStart);
  stopCounting?.();
  turnTimings.sort((a, b) => a - b);
  let sampledBytes: number | undefined;
  if (values.mode === "allocation") {
    const { profile } = await inspector.post("HeapProfiler.stopSampling");
    sampledBytes = profile.samples.reduce((sum, sample) => sum + sample.size, 0);
    await writeFile(`${values.output}.heapprofile`, JSON.stringify(profile));
  }
  const result = {
    api: values.api,
    textOnly,
    mode: values.mode,
    turns,
    warmup,
    concurrency,
    wireBatchSize,
    historyTurns,
    nativeFixture,
    deltas: turns * deltasPerTurn,
    requests,
    eventCount,
    requestHash,
    eventHash,
    firstEventTimeoutMs,
    diagnostics: values.diagnostics,
    promises: values.mode === "count" ? promises : undefined,
    turnP95Ms: turnTimings[Math.ceil(turns * 0.95) - 1],
    elapsedMs,
    cpuMs: (cpu.user + cpu.system) / 1000,
    cpuMsPer1000Deltas: (cpu.user + cpu.system) / (turns * deltasPerTurn),
    mainThreadCpuMsPer1000Deltas: (thread.user + thread.system) / (turns * deltasPerTurn),
    sampledBytes,
    sampledBytesPer1000Deltas:
      sampledBytes === undefined ? undefined : (sampledBytes * 1000) / (turns * deltasPerTurn),
    hostLoad,
    outboundHttp: httpMetrics?.getOutboundHttpBodyMetrics(),
    memory: process.memoryUsage(),
  };
  await writeFile(values.output, `${JSON.stringify(result, null, 2)}\n`);
  console.log(JSON.stringify(result));
} finally {
  stopCounting?.();
  stopHttpMetrics?.();
  stallMonitor?.stop();
  inspector.disconnect();
  if (values.managed) {
    const { closeProviderTransportDispatcherPool } =
      await import("../../src/agents/provider-transport-dispatcher-pool.js");
    await closeProviderTransportDispatcherPool();
  }
  if (!replay) {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
}
