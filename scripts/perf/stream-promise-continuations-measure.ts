import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Session } from "node:inspector/promises";
import { loadavg } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { promiseHooks } from "node:v8";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { mergeChatStreamMessage } from "../../packages/gateway-client/src/chat-stream-message.js";
import type { OpenClawConfig } from "../../src/config/types.openclaw.js";
import { writeOpenAiResponsesSse } from "../../test/helpers/openai-responses-sse.js";
import { getFreePort } from "../lib/gateway-bench-probes.ts";
import { BASE_GATEWAY_BENCH_CONFIG, createGatewayBenchEnv } from "../lib/gateway-bench-runtime.ts";
import { listenOnLoopback } from "../lib/loopback-listen.ts";

type GatewayCommand = "pre-stream" | "begin" | "end" | "close";

async function runGateway(port: number, count: boolean, observe: boolean) {
  const send = process.send?.bind(process);
  assert(send, "Gateway must have a benchmark IPC channel");
  const { startGatewayServer } = await import("../../src/gateway/server.js");
  const { getOutboundHttpBodyMetrics, observeOutboundHttpBodies } =
    await import("../../src/infra/net/outbound-http-body-metrics.js");
  const stopBodyMetrics = observeOutboundHttpBodies();
  const provider = getOutboundHttpBodyMetrics().find(({ family }) => family === "provider");
  assert(provider);
  const server = await startGatewayServer(port, { bind: "loopback", controlUiEnabled: false });
  let continuations = 0;
  let stopCounting: ReturnType<typeof promiseHooks.onBefore> | undefined;
  let start = process.threadCpuUsage();
  let initialChunks = 0;
  let preStreamCpu = process.cpuUsage();
  let preStreamMain = process.threadCpuUsage();
  const inspector = observe ? new Session() : undefined;
  if (inspector) {
    inspector.connect();
    await inspector.post("Profiler.enable");
    await inspector.post("Profiler.startPreciseCoverage", { callCount: true, detailed: false });
  }
  const runCommand = async (command: GatewayCommand) => {
    if (command === "pre-stream") {
      await inspector?.post("Profiler.takePreciseCoverage");
      preStreamCpu = process.cpuUsage();
      preStreamMain = process.threadCpuUsage();
      send(null);
    } else if (command === "begin") {
      const cpu = process.cpuUsage(preStreamCpu);
      const main = process.threadCpuUsage(preStreamMain);
      const rss = process.memoryUsage.rss();
      const coverage = await inspector?.post("Profiler.takePreciseCoverage");
      const reads = coverage?.result
        .filter((script) => script.url.endsWith("/session-observer-read.ts"))
        .flatMap((script) => script.functions);
      const calls = (name: string) =>
        reads?.reduce(
          (n, fn) => n + (fn.functionName === name ? (fn.ranges[0]?.count ?? 0) : 0),
          0,
        );
      continuations = 0;
      initialChunks = provider.chunks;
      start = process.threadCpuUsage();
      stopCounting = count ? promiseHooks.onBefore(() => continuations++) : undefined;
      send({
        cpuUs: cpu.user + cpu.system,
        mainCpuUs: main.user + main.system,
        rss,
        captures: calls("captureSessionObserverRead"),
        observerReads: calls("withRead"),
      });
    } else if (command === "end") {
      stopCounting?.();
      send({
        cpu: process.threadCpuUsage(start),
        chunks: provider.chunks - initialChunks,
        continuations: count ? continuations : null,
      });
    } else {
      stopCounting?.();
      inspector?.disconnect();
      stopBodyMetrics();
      await server.close();
      process.disconnect?.();
    }
  };
  process.on("message", (command: GatewayCommand) => {
    void runCommand(command);
  });
  send(null);
}

if (process.argv[2] === "--gateway") {
  await runGateway(
    Number(process.argv[3]),
    process.argv[4] === "count",
    process.argv[5] === "observe",
  );
} else {
  await runFixture();
}

async function runFixture() {
  const { values } = parseArgs({
    options: {
      output: { type: "string" },
      sessions: { type: "string", default: "24" },
      samples: { type: "string", default: "1" },
      count: { type: "boolean" },
      "observer-reads": { type: "boolean" },
    },
  });
  assert(values.output, "--output must name a new synthetic directory");
  const root = path.resolve(values.output);
  const sessions = Number(values.sessions);
  const samples = Number(values.samples);
  assert(Number.isInteger(sessions) && sessions > 0 && sessions <= 60);
  assert(Number.isInteger(samples) && samples > 0 && samples <= 10);
  mkdirSync(root);
  for (const name of ["home", "workspace", "tmp"]) {
    mkdirSync(path.join(root, name));
  }
  const fixture = "Synthetic file contents.";
  writeFileSync(path.join(root, "workspace", "fixture.txt"), fixture);

  const usage = { input_tokens: 300, output_tokens: 256, total_tokens: 556 };
  const deltas = Array.from({ length: 256 }, (_, index) => ` item-${index} é`);
  const expected = deltas.join("").trim();
  const minimumLiveChars = Math.ceil(expected.length * 0.75);
  let serial = 0;
  let pending: { response: ServerResponse; index: number }[] = [];
  let arrivals = Promise.withResolvers<void>();
  let expectedArrivals = 1;
  let providerError: unknown;
  async function serve(request: IncomingMessage, response: ServerResponse) {
    try {
      assert.equal(request.method, "POST");
      assert.equal(request.url, "/v1/responses");
      let body = "";
      for await (const part of request) {
        body += String(part);
      }
      const payload: unknown = JSON.parse(body);
      assert(
        payload &&
          typeof payload === "object" &&
          "input" in payload &&
          Array.isArray(payload.input),
      );
      const output = (payload.input as unknown[]).findLast(
        (item) =>
          item &&
          typeof item === "object" &&
          "type" in item &&
          item.type === "function_call_output",
      );
      const index = ++serial;
      if (output) {
        assert(
          typeof output === "object" &&
            "output" in output &&
            typeof output.output === "string" &&
            output.output.includes(fixture),
          "The model must receive the tool result",
        );
        pending.push({ response, index });
        if (pending.length === expectedArrivals) {
          arrivals.resolve();
        }
        return;
      }
      const call = {
        type: "function_call",
        id: `fc_${index}`,
        call_id: `call_${index}`,
        name: "read",
        arguments: '{"path":"fixture.txt"}',
        status: "completed",
      };
      writeOpenAiResponsesSse(response, [
        { type: "response.output_item.added", output_index: 0, item: { ...call, arguments: "" } },
        {
          type: "response.function_call_arguments.delta",
          item_id: call.id,
          output_index: 0,
          delta: call.arguments,
        },
        { type: "response.output_item.done", output_index: 0, item: call },
        {
          type: "response.completed",
          response: { id: `resp_${index}`, status: "completed", output: [call], usage },
        },
      ]);
    } catch (error) {
      providerError = error;
      arrivals.reject(error);
      response.destroy();
    }
  }
  const provider = createServer((request, response) => {
    void serve(request, response);
  });
  await listenOnLoopback(provider);
  const address = provider.address();
  assert(address && typeof address !== "string");
  const port = await getFreePort();
  const configPath = path.join(root, "openclaw.json");
  const token = randomBytes(32).toString("hex");
  const model = "gpt-4.1";
  const config = {
    ...BASE_GATEWAY_BENCH_CONFIG,
    logging: { level: "warn", consoleLevel: "warn", file: path.join(root, "gateway.log") },
    gateway: { ...BASE_GATEWAY_BENCH_CONFIG.gateway, auth: { mode: "token", token } },
    plugins: {
      allow: ["openai"],
      entries: { openai: { enabled: true } },
      slots: { memory: "none" },
    },
    agents: {
      defaults: {
        workspace: path.join(root, "workspace"),
        skipBootstrap: true,
        model: { primary: `openai/${model}` },
        utilityModel: "",
        maxConcurrent: sessions,
        models: { [`openai/${model}`]: { params: { transport: "sse", openaiWsWarmup: false } } },
      },
    },
    tools: { allow: ["read"] },
    models: {
      mode: "replace",
      providers: {
        openai: {
          baseUrl: `http://127.0.0.1:${address.port}/v1`,
          api: "openai-responses",
          apiKey: "synthetic-stream-provider-key",
          models: [
            {
              id: model,
              name: "Synthetic loopback",
              reasoning: false,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 128_000,
              maxTokens: 8192,
            },
          ],
        },
      },
    },
    cron: { enabled: false },
  } satisfies OpenClawConfig;
  writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
  const benchEnv = createGatewayBenchEnv(path.join(root, "home"), configPath, {
    startupTrace: false,
    caseEnv: {
      OPENCLAW_SKIP_CHANNELS: "1",
      OPENCLAW_SKIP_STARTUP_MODEL_PREWARM: "1",
      TMPDIR: path.join(root, "tmp"),
    },
  });
  process.env = benchEnv;
  const { GatewayClient } = await import("../../src/gateway/client.js");
  const { abortable } = await import("../../src/agents/embedded-agent-runner/run/abortable.js");
  const gateway = fork(
    import.meta.filename,
    [
      "--gateway",
      String(port),
      values.count ? "count" : "",
      values["observer-reads"] ? "observe" : "",
    ],
    {
      env: benchEnv,
    },
  );
  const failed = Promise.withResolvers<never>();
  const closed = Promise.withResolvers<number | null>();
  void failed.promise.catch(() => {});
  gateway.once("error", failed.reject);
  gateway.once("exit", (code) => failed.reject(new Error(`Gateway exited with code ${code}`)));
  gateway.once("close", (code) => closed.resolve(code));
  function receive<T>(): Promise<T> {
    return Promise.race([
      failed.promise,
      new Promise<T>((resolve) => {
        gateway.once("message", resolve);
      }),
    ]);
  }
  async function gatewayCommand<T>(command: Exclude<GatewayCommand, "close">) {
    const result = receive<T>();
    gateway.send(command);
    return await result;
  }
  const ready = Promise.withResolvers<void>();
  function textOf(message: unknown) {
    const content = isRecord(message) ? message.content : undefined;
    if (typeof content === "string") {
      return content;
    }
    return Array.isArray(content)
      ? content
          .map((part: unknown) =>
            isRecord(part) && part.type === "text" && typeof part.text === "string"
              ? part.text
              : "",
          )
          .join("")
      : undefined;
  }

  const chatStates = new Map<string, unknown>();
  const liveText = new Map<string, { message: unknown; text: string; ordered: boolean }>();
  let live: { pending: Set<string>; complete: () => void } | undefined;
  let terminalFramesSent = false;
  let sessionEvents = 0;
  const client = new GatewayClient({
    url: `ws://127.0.0.1:${port}`,
    token,
    origin: `http://127.0.0.1:${port}`,
    clientName: "openclaw-control-ui",
    mode: "webchat",
    platform: "web",
    scopes: ["operator.admin"],
    requestTimeoutMs: 180_000,
    onHelloOk: () => ready.resolve(),
    onConnectError: ready.reject,
    onEvent: (event) => {
      if (event.event === "session.message") {
        sessionEvents++;
      }
      const payload = event.payload;
      if (event.event !== "chat" || !isRecord(payload) || typeof payload.runId !== "string") {
        return;
      }
      const { runId } = payload;
      if (payload.state === "final" && payload.message) {
        chatStates.set(runId, payload.message);
      } else if (payload.state === "delta") {
        const previous = liveText.get(runId);
        const message = mergeChatStreamMessage(previous?.message, payload);
        const mergedText = textOf(message)?.trim() ?? "";
        const clearsDraft =
          terminalFramesSent && payload.replace === true && payload.deltaText === "" && !mergedText;
        const text = clearsDraft ? (previous?.text ?? "") : mergedText;
        const ordered =
          expected.startsWith(text) &&
          (previous === undefined || (previous.ordered && text.startsWith(previous.text)));
        liveText.set(runId, { message, text, ordered });
        if (
          ordered &&
          text.length >= minimumLiveChars &&
          live?.pending.delete(runId) &&
          live.pending.size === 0
        ) {
          live.complete();
        }
      }
    },
  });

  function frame(event: object) {
    return `data: ${JSON.stringify(event)}\n\n`;
  }

  async function measure(wave: number, count: number) {
    terminalFramesSent = false;
    expectedArrivals = count;
    pending = [];
    arrivals = Promise.withResolvers<void>();
    const keys = Array.from({ length: count }, (_, id) => `agent:main:stream-bench-${wave}-${id}`);
    const initialEvents = sessionEvents;
    // From chat.send through the fixture tool call until every provider stream is ready.
    await gatewayCommand("pre-stream");
    const preStreamStart = performance.now();
    const runs = await Promise.all(
      keys.map((sessionKey) =>
        client.request<{ runId: string }>("chat.send", {
          sessionKey,
          message: "Read fixture.txt, then produce the synthetic report.",
          idempotencyKey: sessionKey,
        }),
      ),
    );
    const terminal = Promise.all(
      runs.map(async ({ runId }) => {
        const result = await client.request<{ status: string }>("agent.wait", {
          runId,
          timeoutMs: 175_000,
        });
        assert.equal(result.status, "ok", JSON.stringify(result));
      }),
    );
    void terminal.catch(() => {});
    await abortable(
      AbortSignal.timeout(170_000),
      Promise.race([
        arrivals.promise,
        terminal.then(() =>
          assert.fail("Runs finished before the measured model requests arrived"),
        ),
      ]),
    );
    assert.equal(providerError, undefined);
    const pendingLive = new Set(runs.map(({ runId }) => runId));
    const liveComplete = Promise.withResolvers<void>();
    live = { pending: pendingLive, complete: liveComplete.resolve };
    const hostLoad = loadavg();
    const preStreamMs = performance.now() - preStreamStart;
    const preStream = await gatewayCommand<{ captures?: number; observerReads?: number }>("begin");
    if (values["observer-reads"]) {
      assert(preStream.captures, "Observer coverage must include captured sources");
    }
    const start = performance.now();
    for (const { response, index } of pending) {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(
        frame({
          type: "response.output_item.added",
          output_index: 0,
          item: { type: "message", id: `msg_${index}`, role: "assistant", content: [] },
        }),
      );
    }
    for (const [position, delta] of deltas.entries()) {
      for (const { response, index } of pending) {
        response.write(
          frame({
            type: "response.output_text.delta",
            item_id: `msg_${index}`,
            output_index: 0,
            content_index: 0,
            delta,
          }),
        );
      }
      if (position % 8 === 7) {
        await delay(1);
      }
    }
    await abortable(AbortSignal.timeout(15_000), liveComplete.promise).catch((error: unknown) => {
      throw new Error(
        `Timed out waiting for live progress on ${pendingLive.size} replies (visible lengths: ${[...pendingLive].map((runId) => liveText.get(runId)?.text.length ?? 0).join(", ")})`,
        {
          cause: error,
        },
      );
    });
    for (const { runId } of runs) {
      const latest = liveText.get(runId);
      assert(
        latest?.ordered && latest.text.length >= minimumLiveChars,
        "Live WebSocket progress before terminal",
      );
    }
    terminalFramesSent = true;
    for (const { response, index } of pending) {
      const item = {
        type: "message",
        id: `msg_${index}`,
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: deltas.join(""), annotations: [] }],
      };
      response.end(
        frame({ type: "response.output_item.done", output_index: 0, item }) +
          frame({
            type: "response.completed",
            response: { id: `resp_${index}`, status: "completed", output: [item], usage },
          }) +
          "data: [DONE]\n\n",
      );
    }
    await terminal;
    const elapsedMs = performance.now() - start;
    const { cpu, chunks, continuations } = await gatewayCommand<{
      cpu: NodeJS.CpuUsage;
      chunks: number;
      continuations: number | null;
    }>("end");
    assert(chunks > 0, "The Gateway must receive provider HTTP body chunks");
    const records = (deltas.length + 4) * count;
    const hash = createHash("sha256");
    for (const [index, { runId }] of runs.entries()) {
      assert(liveText.get(runId)?.ordered, "Live WebSocket ordering through terminal");
      const finalText = textOf(chatStates.get(runId));
      assert.equal(finalText?.trim(), expected, "Final WebSocket bytes");
      chatStates.delete(runId);
      liveText.delete(runId);
      const { messages } = await client.request<{ messages: unknown[] }>("chat.history", {
        sessionKey: keys[index],
        limit: 20,
      });
      assert.equal(textOf(messages.at(-1))?.trim(), expected);
      hash.update(
        JSON.stringify(
          messages.map((message) => {
            assert(isRecord(message));
            return { role: message.role, text: textOf(message) };
          }),
        ),
      );
    }
    const deliveredSessionEvents = sessionEvents - initialEvents;
    assert(deliveredSessionEvents > 0, "Expected the real Gateway session broadcast path");
    return {
      wave,
      records,
      chunks,
      continuations,
      continuationsPerChunk: continuations === null ? null : continuations / chunks,
      continuationsPerRecord: continuations === null ? null : continuations / records,
      cpuMsPerThousandChunks: (cpu.user + cpu.system) / chunks,
      cpuMsPerThousandRecords: (cpu.user + cpu.system) / records,
      elapsedMs,
      hostLoad,
      preStreamMs,
      preStream,
      deliveredSessionEvents,
      transcriptHash: hash.digest("hex"),
    };
  }

  try {
    await abortable(AbortSignal.timeout(120_000), receive());
    client.start();
    await abortable(AbortSignal.timeout(60_000), ready.promise);
    await client.request("sessions.subscribe", { includeMessageBodies: true });
    for (let wave = 0; wave <= samples; wave++) {
      console.log(JSON.stringify(await measure(wave, wave === 0 ? 1 : sessions)));
    }
  } finally {
    try {
      await client.stopAndWait({ timeoutMs: 10_000 });
    } finally {
      provider.closeAllConnections();
      provider.close();
      if (gateway.connected) {
        gateway.send("close", () => {});
      }
      try {
        const exitCode = await abortable(AbortSignal.timeout(10_000), closed.promise);
        assert.equal(exitCode, 0, "Gateway shutdown exit code");
      } catch (error) {
        gateway.kill("SIGKILL");
        console.error("Gateway benchmark cleanup failed", error);
        process.exitCode = 1;
      }
    }
  }
}
