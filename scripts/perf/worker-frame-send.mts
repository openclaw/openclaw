// node --import ./scripts/tsx.mjs scripts/perf/worker-frame-send.mts <isolated-root> [one-way-latency-ms=0]
// Synthetic send-boundary probe, not a worker dispatch or AWS end-to-end benchmark.
// Acceptance: separate synchronous send, write callback and raw receipt; never infer
// transport latency from a callback or a local deflate-size estimate.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { pbkdf2 } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import type { IncomingMessage } from "node:http";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { WebSocket, WebSocketServer } from "../../packages/gateway-client/src/websocket.js";
import type { GatewayFrameWriteObserver } from "../../src/gateway/server/connection-transport.js";
import { rawDataByteLength } from "../../src/infra/ws.js";

const now = () => performance.timeOrigin + performance.now();
if (process.argv[2] === "--peer") {
  const peer = new WebSocket(process.argv[3]!);
  peer.on("message", (data) =>
    process.send?.({ receivedAt: now(), bytes: rawDataByteLength(data) }),
  );
  await once(peer, "open");
  process.send?.({ open: true });
  process.on("disconnect", () => peer.terminate());
} else {
  assert.ok(process.argv[2], "Supply an isolated fixture root");
  const root = path.resolve(process.argv[2]);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  process.env.OPENCLAW_STATE_DIR = path.join(root, "state");
  process.env.OPENCLAW_CONFIG_PATH = path.join(root, "openclaw.json");
  const { GATEWAY_PER_MESSAGE_DEFLATE, installGatewayDeflateCodec } =
    await import("../../src/gateway/server/ws-compression.js");
  const { createGatewayWebSocketTransport } =
    await import("../../src/gateway/server/ws-transport.js");
  const { sendNodeWebSocketEvent } = await import("../../src/gateway/node-event-send.js");
  const { buildNodeInvokeRequest, serializeNodeEvent } =
    await import("../../src/gateway/node-invoke-request.js");
  const { NODE_WORKER_SUPERVISOR_LAUNCH_COMMAND } =
    await import("../../src/infra/node-commands.js");
  const { serializeGatewayFrame } = await import("../../src/gateway/serialized-json.js");
  const { createWorkerFrameWriteObserver } =
    await import("../../src/gateway/server/worker-frame-write.js");
  const server = new WebSocketServer({
    host: "127.0.0.1",
    port: 0,
    perMessageDeflate: GATEWAY_PER_MESSAGE_DEFLATE,
  });
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  const latencyMs = Number(process.argv[3] ?? 0);
  assert.ok(Number.isFinite(latencyMs) && latencyMs >= 0 && latencyMs <= 1000);
  const connections = new Set<Socket>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const proxy = createServer((downstream) => {
    const upstream = connect(port, "127.0.0.1");
    for (const [from, to] of [
      [downstream, upstream],
      [upstream, downstream],
    ] as const) {
      connections.add(from);
      from.on("error", () => to.destroy());
      from.on("close", () => to.destroy());
      from.on("data", (data) => {
        // Delay arrival, not each previous chunk's completion. A serialized
        // Transform callback would accidentally impose a bandwidth limit.
        const timer = setTimeout(() => {
          timers.delete(timer);
          to.write(data);
        }, latencyMs);
        timers.add(timer);
      });
    }
  });
  await once(proxy.listen(0, "127.0.0.1"), "listening");
  const url = `ws://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  let peer: ReturnType<typeof fork> | undefined;
  try {
    const accepted = once(server, "connection", { signal: AbortSignal.timeout(30_000) });
    peer = fork(fileURLToPath(import.meta.url), ["--peer", url], {
      stdio: ["ignore", "inherit", "inherit", "ipc"],
    });
    const opened = once(peer, "message");
    const [socket, request] = (await accepted) as [WebSocket, IncomingMessage];
    assert.deepEqual((await opened)[0], { open: true });
    const codec = installGatewayDeflateCodec(socket);
    assert.ok(codec, "The production inline codec must be installed");
    const transport = createGatewayWebSocketTransport(socket, request.socket, codec);
    const tools = Array.from({ length: 96 }, (_, i) => ({
      name: `synthetic_tool_${i}`,
      description: `Read synthetic resource ${i}. `.repeat(85),
      parameters: { type: "object", properties: { path: { type: "string" } } },
    }));
    // Deterministic high-entropy text plus tool schemas; escaping in paramsJSON
    // mirrors the nested JSON launch envelope. No captured prompts or credentials.
    let seed = 1;
    const text = Array.from({ length: 193_000 }, () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return String.fromCharCode(32 + (seed % 95));
    }).join("");
    const input = { assignment: { runId: "synthetic", tools }, prompt: text };
    const launch = serializeNodeEvent(
      "node.invoke.request",
      buildNodeInvokeRequest({
        id: "synthetic",
        nodeId: "synthetic-node",
        command: NODE_WORKER_SUPERVISOR_LAUNCH_COMMAND,
        params: input,
        timeoutMs: 30_000,
        idempotencyKey: "synthetic",
      }),
    );
    const hello = serializeGatewayFrame({
      type: "res",
      id: "synthetic",
      ok: true,
      payload: { toolSurface: tools, padding: text.slice(0, 80_000) },
    });
    assert.ok(typeof hello === "string");
    const frames: { kind: "launch" | "hello"; frame: string }[] = [
      { kind: "launch", frame: launch },
      { kind: "hello", frame: hello },
    ];
    const rows: Record<string, unknown>[] = [];
    const observations: Record<string, unknown>[] = [];
    const log = {
      isEnabled: () => true,
      debug: (_message: string, meta?: Record<string, unknown>) => {
        if (meta) {
          observations.push(meta);
        }
      },
    };
    for (let round = 0; round < 5; round++) {
      for (const loaded of [true, false]) {
        // Controlled pool pressure; actual dispatch also hands credential delivery
        // to its database worker. This intentionally tests the libuv hypothesis,
        // not the complete dispatch workload or the peer's event-loop load.
        for (const observed of [false, true]) {
          for (const { kind, frame } of frames) {
            const work = loaded
              ? Array.from({ length: 4 }, () =>
                  promisify(pbkdf2)("synthetic", "salt", 500_000, 32, "sha256"),
                )
              : [];
            const receipt: Promise<{ receivedAt: number; bytes: number }> = once(peer, "message", {
              signal: AbortSignal.timeout(30_000),
            }).then(([message]) => message);
            const before = request.socket.bytesWritten;
            const buffered = transport.bufferedAmount;
            const started = now();
            let writtenAt: number | undefined;
            let wireBytes: number | undefined;
            let written: Promise<void>;
            const observe: GatewayFrameWriteObserver | undefined = observed
              ? createWorkerFrameWriteObserver(transport, log, "Worker frame phase", { kind })
              : undefined;
            const callback =
              (resolve: () => void, reject: (error: Error) => void) => (error?: Error | null) => {
                writtenAt = now();
                wireBytes = request.socket.bytesWritten - before;
                if (error) {
                  reject(error);
                } else {
                  resolve();
                }
              };
            if (kind === "launch") {
              // Baseline helper lacks a callback; a following empty native write
              // settles behind the exact production send, without adding a WS frame.
              assert.ok(
                sendNodeWebSocketEvent(transport, "node.invoke.request", () => frame, observe),
              );
              written = new Promise((resolve, reject) => {
                request.socket.write("", callback(resolve, reject));
              });
            } else {
              const onWritten = observe?.(Buffer.byteLength(frame));
              written = new Promise((resolve, reject) => {
                transport.send(frame, (error) => {
                  onWritten?.(error);
                  callback(resolve, reject)(error);
                });
              });
            }
            const returnedAt = now();
            const [received] = await Promise.all([receipt, written]);
            assert.equal(received.bytes, Buffer.byteLength(frame));
            rows.push({
              round,
              loaded,
              observed,
              kind,
              frameBytes: received.bytes,
              buffered,
              wireBytes,
              sendMs: returnedAt - started,
              writtenMs: writtenAt! - started,
              receiptMs: received.receivedAt - started,
            });
            await Promise.all(work);
          }
        }
      }
    }
    console.log(
      JSON.stringify(
        {
          node: process.version,
          load: os.loadavg(),
          latencyMs,
          extensions: socket.extensions,
          rows,
          observations,
        },
        null,
        2,
      ),
    );
  } finally {
    peer?.kill();
    for (const timer of timers) {
      clearTimeout(timer);
    }
    for (const connection of connections) {
      connection.destroy();
    }
    await promisify(proxy.close.bind(proxy))();
    for (const socket of server.clients) {
      socket.terminate();
    }
    await promisify(server.close.bind(server))();
  }
}
