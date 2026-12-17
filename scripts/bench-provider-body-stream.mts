import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { Session } from "node:inspector/promises";
import type { AddressInfo } from "node:net";
import { setImmediate, setTimeout } from "node:timers/promises";

const streams = 20;
const deltas = 2_400;
const text = "the stream returns λ data ";
const sizes = [2, 12, 24, 50].map((size) => size * 1024);
const args = sizes.map((size) => JSON.stringify({ text: "x".repeat(size) }));
const usage = { prompt_tokens: 10, completion_tokens: 10_000, total_tokens: 10_010 };
const frame = (delta: object, finish_reason: string | null = null) =>
  `data: ${JSON.stringify({
    id: "chatcmpl_fixture",
    object: "chat.completion.chunk",
    created: 1,
    model: "fixture",
    choices: [{ index: 0, delta, finish_reason }],
    ...(finish_reason ? { usage } : {}),
  })}\n\n`;
const batches: string[] = [];
for (let index = 0; index < deltas; index += 4) {
  batches.push(
    frame({ content: text }).repeat(4) +
      (index % 40 === 0 ? ": ping\n\nevent: ping\n\ndata: \t\n\n" : ""),
  );
}
for (const [index, argumentsJson] of args.entries()) {
  batches.push(
    frame({
      tool_calls: [
        {
          index,
          id: `call_${index}`,
          type: "function",
          function: { name: "write", arguments: argumentsJson },
        },
      ],
    }),
  );
}
batches.push(frame({}, "tool_calls") + "data: [DONE]\n\n");
const bytes = batches.reduce((total, batch) => total + Buffer.byteLength(batch), 0) * streams;

if (process.argv.includes("--serve")) {
  const yieldBatch = process.argv.includes("--pace") ? () => setTimeout(1) : setImmediate;
  async function respond(response: ServerResponse) {
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const batch of batches) {
      if (response.destroyed) {
        break;
      }
      if (!response.write(batch)) {
        await once(response, "drain");
      }
      await yieldBatch();
    }
    response.end();
  }
  const server = createServer((request, response) => {
    request.resume();
    void respond(response).catch((error: unknown) => {
      response.destroy(error instanceof Error ? error : undefined);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  process.send!((server.address() as AddressInfo).port);
} else {
  await import("../src/llm/ai-transport-host.js");
  const { createOpenAICompletionsTransportStreamFn } = await import("@openclaw/ai/transports");
  const { makeProviderModelFixture } =
    await import("../src/agents/test-helpers/provider-model-fixture.js");
  const { createMainThreadStallMonitor } = await import("../src/infra/main-thread-stall.js");
  const { closeProviderTransportDispatcherPool } =
    await import("../src/agents/provider-transport-dispatcher-pool.js");

  const server = fork(process.argv[1]!, ["--serve", ...process.argv.slice(2)]);
  const exited = once(server, "exit");
  const [port] = await Promise.race([
    once(server, "message"),
    exited.then(() => {
      throw new Error("SSE fixture exited before listening");
    }),
  ]);
  assert.equal(typeof port, "number");
  const model = makeProviderModelFixture({
    id: "fixture",
    api: "openai-completions",
    provider: "openrouter",
    baseUrl: `http://127.0.0.1:${port}/v1`,
  });
  const stream = createOpenAICompletionsTransportStreamFn();
  const monitor = createMainThreadStallMonitor();
  monitor.setEventLoopSampling(true);

  async function run() {
    const start = performance.now();
    const cpu = process.threadCpuUsage();
    const first = await Promise.all(
      Array.from({ length: streams }, async () => {
        const result = await stream(
          model,
          { messages: [{ role: "user", content: "Stream a synthetic reply", timestamp: 0 }] },
          { apiKey: "synthetic-local-key" },
        );
        let firstDelta: number | undefined;
        let textCount = 0;
        for await (const event of result) {
          if (event.type === "text_delta") {
            firstDelta ??= performance.now() - start;
            textCount++;
          }
        }
        const message = await result.result();
        assert.equal(message.stopReason, "toolUse", message.errorMessage);
        assert.equal(textCount, deltas);
        assert.equal(
          message.content.find((item) => item.type === "text")?.text,
          text.repeat(deltas),
        );
        assert.deepEqual(
          message.content.filter((item) => item.type === "toolCall").map((item) => item.arguments),
          args.map((json) => JSON.parse(json)),
        );
        return firstDelta!;
      }),
    );
    const elapsed = performance.now() - start;
    const { user, system } = process.threadCpuUsage(cpu);
    first.sort((left, right) => left - right);
    return {
      cpuMsPerMB: ((user + system) * 1_000) / bytes,
      wallMs: elapsed,
      firstDeltaP95Ms: first[Math.ceil(first.length * 0.95) - 1],
    };
  }

  try {
    const cold = await run();
    await run();
    const warm = await run();
    const details = process.argv.includes("--detail");
    const counts = { undici: 0, managed: 0, sanitized: 0, doneDetector: 0, sseLineSplits: 0 };
    let allocations: Awaited<ReturnType<typeof sampleHeap>> | undefined;
    async function sampleHeap() {
      const session = new Session();
      session.connect();
      await session.post("HeapProfiler.startSampling", {
        samplingInterval: 4096,
        includeObjectsCollectedByMajorGC: true,
        includeObjectsCollectedByMinorGC: true,
      });
      await run();
      const { profile } = await session.post("HeapProfiler.stopSampling");
      session.disconnect();
      return profile;
    }
    if (details) {
      // oxlint-disable-next-line typescript/unbound-method -- Called with the instrumented controller.
      const byteEnqueue = ReadableByteStreamController.prototype.enqueue;
      // oxlint-disable-next-line typescript/unbound-method -- Called with the instrumented controller.
      const enqueue = ReadableStreamDefaultController.prototype.enqueue;
      // oxlint-disable-next-line typescript/unbound-method -- Called with the instrumented controller.
      const transformEnqueue = TransformStreamDefaultController.prototype.enqueue;
      const split = RegExp.prototype[Symbol.split];
      ReadableByteStreamController.prototype.enqueue = function (chunk) {
        counts.undici++;
        return byteEnqueue.call(this, chunk);
      };
      const byController = new WeakMap<ReadableStreamDefaultController, "managed" | "sanitized">();
      ReadableStreamDefaultController.prototype.enqueue = function (chunk) {
        let layer = byController.get(this);
        if (!layer) {
          layer = new Error().stack?.includes("enqueueSanitized") ? "sanitized" : "managed";
          byController.set(this, layer);
        }
        counts[layer]++;
        return enqueue.call(this, chunk);
      };
      TransformStreamDefaultController.prototype.enqueue = function (chunk) {
        counts.doneDetector++;
        return transformEnqueue.call(this, chunk);
      };
      // oxlint-disable-next-line no-extend-native -- Count splits only in this dedicated pass.
      RegExp.prototype[Symbol.split] = function (input, limit) {
        if (this.source === "\\r\\n|\\n|\\r") {
          counts.sseLineSplits++;
        }
        return split.call(this, input, limit);
      };
      try {
        await run();
      } finally {
        ReadableByteStreamController.prototype.enqueue = byteEnqueue;
        ReadableStreamDefaultController.prototype.enqueue = enqueue;
        TransformStreamDefaultController.prototype.enqueue = transformEnqueue;
        // oxlint-disable-next-line no-extend-native -- Restore after the counted pass.
        RegExp.prototype[Symbol.split] = split;
      }
      allocations = await sampleHeap();
    }
    console.log(
      JSON.stringify({
        streams,
        deltas,
        bytes,
        cold,
        warm,
        ...(details && { counts, allocations }),
      }),
    );
  } finally {
    monitor.stop();
    try {
      await closeProviderTransportDispatcherPool();
    } finally {
      server.kill();
      await exited;
    }
  }
}
