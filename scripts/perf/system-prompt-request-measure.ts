import assert from "node:assert/strict";
import { Session } from "node:inspector/promises";
import { loadavg } from "node:os";
import { PerformanceObserver } from "node:perf_hooks";
import { setImmediate } from "node:timers/promises";
import { parseArgs } from "node:util";
import { Type } from "typebox";
import { Agent } from "../../packages/agent-core/src/agent.js";
import type { AgentTool, StreamFn } from "../../packages/agent-core/src/types.js";
import { buildOpenAICompletionsParams } from "../../packages/ai/src/transports/openai-completions-params.js";
import { buildOpenAIResponsesParams } from "../../packages/ai/src/transports/openai-responses-params-internal.js";
import { createAssistantMessageEventStream } from "../../packages/ai/src/utils/event-stream.js";
import { SYSTEM_PROMPT_CACHE_BOUNDARY } from "../../packages/ai/src/utils/system-prompt-cache-boundary.js";
import * as promptBoundary from "../../packages/ai/src/utils/system-prompt-cache-boundary.js";
import type { AssistantMessage, Model } from "../../packages/llm-core/src/types.js";
import { startCollectedHeapSampling } from "../lib/heap-sampling.ts";

const { values } = parseArgs({
  options: {
    mode: { type: "string", default: "timing" },
    sessions: { type: "string", default: "65" },
    iterations: { type: "string", default: "3000" },
    requests: { type: "string", default: "2" },
    chat: { type: "boolean", default: false },
    boundary: { type: "boolean", default: false },
    fresh: { type: "boolean", default: false },
  },
});
const mode = values.mode;
const sessions = Number(values.sessions);
const iterations = Number(values.iterations);
const requestsPerAttempt = Number(values.requests);
const hasRelocatableRegion = requestsPerAttempt > 2;
assert(mode === "timing" || mode === "allocation");
assert(Number.isSafeInteger(sessions) && sessions > 0);
assert(Number.isSafeInteger(iterations) && iterations > 0);
assert(
  Number.isSafeInteger(requestsPerAttempt) && requestsPerAttempt > 0 && requestsPerAttempt <= 41,
);
assert(global.gc, "Use --expose-gc");
assert(!values.chat || (values.fresh && hasRelocatableRegion && !values.boundary));
const model: Model = {
  id: "synthetic-model",
  name: "Synthetic model",
  api: "openai-responses",
  provider: "openai",
  baseUrl: "https://example.invalid/v1",
  reasoning: false,
  input: ["text"],
  compat: { supportsInstructions: true },
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128000,
  maxTokens: 256,
};
const chatModel: Model<"openai-completions"> = {
  ...model,
  api: "openai-completions",
  provider: "vllm",
};
const tools: AgentTool[] = Array.from({ length: 40 }, (_, index) => ({
  name: `synthetic_${index}`,
  label: `Synthetic ${index}`,
  description: "Read synthetic state.",
  parameters: Type.Object({}),
  execute: async () => ({ content: [{ type: "text", text: "synthetic result" }], details: {} }),
}));
let requests = 0;
let characters = 0;
function streamForPrompt(expected?: string): StreamFn {
  let step = 0;
  return (activeModel, context) => {
    let instructions: string | undefined;
    if (values.chat) {
      const first = buildOpenAICompletionsParams(chatModel, context, undefined).messages[0];
      assert(
        first &&
          typeof first === "object" &&
          "content" in first &&
          typeof first.content === "string",
      );
      instructions = first.content;
    } else {
      instructions = buildOpenAIResponsesParams(model, context, undefined).instructions;
    }
    if (expected !== undefined) {
      assert.equal(instructions, expected);
    }
    characters += instructions?.length ?? 0;
    requests++;
    const toolIndex = step++ % requestsPerAttempt;
    const done = toolIndex === requestsPerAttempt - 1;
    const stream = createAssistantMessageEventStream();
    const message: AssistantMessage = {
      role: "assistant",
      api: activeModel.api,
      provider: activeModel.provider,
      model: model.id,
      content: done
        ? [{ type: "text", text: "done" }]
        : [
            {
              type: "toolCall",
              id: `call_${toolIndex}`,
              name: `synthetic_${toolIndex}`,
              arguments: {},
            },
          ],
      stopReason: done ? "stop" : "toolUse",
      timestamp: 1,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    };
    queueMicrotask(() => {
      stream.push({ type: "done", reason: done ? "stop" : "toolUse", message });
      stream.end();
    });
    return stream;
  };
}
const promptParts = Array.from({ length: sessions }, (_, index) => ({
  stable: `## Synthetic session ${index}\n${"Keep exact prompt bytes, including 🦞.\n".repeat(1800).slice(0, 65536)}`,
  runtime: "Runtime facts.",
}));
const tail = "Dynamic instructions.";
const prompts = promptParts.map(
  ({ stable, runtime }) =>
    `${stable}${SYSTEM_PROMPT_CACHE_BOUNDARY}${hasRelocatableRegion ? `${promptBoundary.SYSTEM_PROMPT_RELOCATABLE_BOUNDARY}${runtime}${promptBoundary.SYSTEM_PROMPT_RELOCATABLE_BOUNDARY_END}\n${tail}` : runtime}`,
);
const expectedInstructions = values.fresh
  ? promptParts.map(
      ({ stable, runtime }) =>
        `${stable}\n${values.chat ? tail : hasRelocatableRegion ? `\n${runtime}\n${tail}` : runtime}`,
    )
  : [];
function createAgent(index: number) {
  const streamFn = streamForPrompt(expectedInstructions[index % sessions]);
  const stripBoundary = values.boundary
    ? (promptBoundary.createSystemPromptCacheBoundaryStripper?.() ??
      ((context: Parameters<StreamFn>[1]) => ({
        ...context,
        systemPrompt: promptBoundary.stripSystemPromptCacheBoundary(context.systemPrompt ?? ""),
      })))
    : undefined;
  return new Agent({
    initialState: {
      model: values.chat ? chatModel : model,
      tools,
      systemPrompt: prompts[index % sessions]!,
    },
    streamFn: stripBoundary
      ? (activeModel, context, options) => streamFn(activeModel, stripBoundary(context), options)
      : streamFn,
  });
}
const agents = values.fresh
  ? []
  : Array.from({ length: sessions }, (_, index) => createAgent(index));
async function run(count: number) {
  if (values.fresh) {
    for (let offset = 0; offset < count; offset += sessions) {
      await Promise.all(
        Array.from({ length: Math.min(sessions, count - offset) }, async (_, i) => {
          const agent = createAgent(offset + i);
          await agent.prompt("Read synthetic state.");
          assert.equal(agent.state.errorMessage, undefined);
        }),
      );
    }
    return;
  }
  for (let i = 0; i < count; i++) {
    const agent = agents[i % agents.length]!;
    agent.state.messages = [];
    await agent.prompt("Read synthetic state.");
    assert.equal(agent.state.errorMessage, undefined);
  }
}
await run(sessions * 2);
global.gc();
await setImmediate();
await setImmediate();
const gc: number[] = [];
const gcKinds: Record<string, { count: number; ms: number; maxMs: number }> = {};
const observer = new PerformanceObserver((list) => {
  for (const entry of list.getEntries()) {
    gc.push(entry.duration);
    const kind = String((entry as typeof entry & { detail: { kind: number } }).detail.kind);
    const aggregate = (gcKinds[kind] ??= { count: 0, ms: 0, maxMs: 0 });
    aggregate.count++;
    aggregate.ms += entry.duration;
    aggregate.maxMs = Math.max(aggregate.maxMs, entry.duration);
  }
});
observer.observe({ entryTypes: ["gc"] });
const inspector = new Session();
try {
  if (mode === "allocation") {
    await startCollectedHeapSampling(inspector, 16384);
  }
  requests = 0;
  characters = 0;
  const loadBefore = loadavg();
  const memoryBefore = process.memoryUsage();
  const cpu = process.cpuUsage();
  const start = performance.now();
  await run(iterations);
  const wallMs = performance.now() - start;
  const used = process.cpuUsage(cpu);
  const memoryAfter = process.memoryUsage();
  await setImmediate();
  await setImmediate();
  observer.disconnect();
  const sampledBytes =
    mode === "allocation"
      ? (await inspector.post("HeapProfiler.stopSampling")).profile.samples.reduce(
          (sum, sample) => sum + sample.size,
          0,
        )
      : undefined;
  assert.equal(requests, iterations * requestsPerAttempt);
  assert(characters > requests * 65536);
  global.gc();
  console.log(
    JSON.stringify({
      mode,
      chat: values.chat,
      sessions,
      boundary: values.boundary,
      iterations,
      requests,
      characters,
      wallMs,
      cpuMs: (used.user + used.system) / 1000,
      sampledBytes,
      gcMs: gc.reduce((sum, value) => sum + value, 0),
      gcCount: gc.length,
      gcKinds,
      fresh: values.fresh,
      maxGcMs: Math.max(0, ...gc),
      memoryBefore,
      memoryAfter,
      memoryAfterGc: process.memoryUsage(),
      loadBefore,
      loadAfter: loadavg(),
      node: process.version,
    }),
  );
} finally {
  observer.disconnect();
  inspector.disconnect();
}
