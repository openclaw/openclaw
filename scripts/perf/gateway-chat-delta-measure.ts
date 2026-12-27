import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { Session, type HeapProfiler } from "node:inspector/promises";
import { loadavg } from "node:os";
import { resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import { WebSocket, WebSocketServer } from "ws";
import { GATEWAY_CLIENT_CAPS } from "../../packages/gateway-protocol/src/client-info.js";
import type { AgentEventRuntimePayload } from "../../src/infra/agent-events.types.js";
import { sumSampledHeapBytes } from "../lib/heap-sampling.js";

const [directory, label, sizeList, clientList, count, mode] = process.argv.slice(2);
assert(
  directory && label && sizeList && clientList && count && (mode === "cpu" || mode === "alloc"),
);
const root = resolve(directory);
mkdirSync(root, { recursive: true });
Object.assign(process.env, {
  HOME: root,
  OPENCLAW_HOME: root,
  OPENCLAW_STATE_DIR: resolve(root, "state"),
  OPENCLAW_CONFIG_PATH: resolve(root, "openclaw.json"),
});
const { createGatewayBroadcaster } = await import("../../src/gateway/server-broadcast.js");
const {
  createAgentEventHandler,
  createChatRunState,
  createSessionEventSubscriberRegistry,
  createSessionMessageSubscriberRegistry,
} = await import("../../src/gateway/server-chat.js");
const { GatewayClientRegistry } = await import("../../src/gateway/server/client-registry.js");
const { createGatewayWebSocketTransport } =
  await import("../../src/gateway/server/ws-transport.js");
const { installGatewayDeflateCodec } = await import("../../src/gateway/server/ws-compression.js");

const sessionKey = "agent:main:synthetic";
const runId = "synthetic-run";
const start = 1_700_000_000_000;
const managedMediaUrls = ["./plot.png"];
const deltaChunk = "Synthetic response prose for benchmark replay.    ";
assert.equal(deltaChunk.length, 50);

function allocatedUnder(
  node: HeapProfiler.SamplingHeapProfileNode,
  matches: (frame: HeapProfiler.SamplingHeapProfileNode["callFrame"]) => boolean,
): number {
  return matches(node.callFrame)
    ? sumSampledHeapBytes(node)
    : node.children.reduce((sum, child) => sum + allocatedUnder(child, matches), 0);
}

function buildStream(size: number, mixed: boolean) {
  const events: Array<AgentEventRuntimePayload & { assistantAppendBase?: string }> = [];
  const push = (stream: string, data: Record<string, unknown>, appendBase?: string) => {
    const seq = events.length + 1;
    const event = {
      runId,
      sessionKey,
      seq,
      ts: start + seq * 4,
      stream,
      data,
      projectSessionLifecycle: false,
    };
    if (appendBase !== undefined) {
      Object.defineProperty(event, "assistantAppendBase", { value: appendBase });
    }
    events.push(event);
  };
  push("lifecycle", { phase: "start", startedAt: start });
  if (mixed) {
    push("assistant", { itemId: "draft", text: "Temporary draft.", replaceable: true });
    push("assistant", { itemId: "item-0", text: "", replace: true, replaceable: true });
  }
  const chunks = Math.ceil(size / deltaChunk.length);
  const perItem = mixed ? Math.ceil(chunks / 4) : chunks;
  let text = "";
  for (let i = 0; i < chunks; i++) {
    const item = Math.floor(i / perItem);
    const itemId = `item-${item}`;
    if (i % perItem === 0) {
      text = "";
    }
    const chunk = deltaChunk.slice(0, size - i * deltaChunk.length);
    const delta = mixed && i % perItem === 0 && item !== 0 ? "\n" + chunk : chunk;
    const previous = text;
    text += delta;
    if (mixed && item === 2 && i % perItem === 1) {
      text += "\nMEDIA:./plot.png\n";
      push("assistant", { itemId, text, delta: delta + "\nMEDIA:./plot.png\n", managedMediaUrls });
    } else if (mixed && item === 3) {
      push("assistant", { itemId, delta });
    } else {
      push("assistant", { itemId, occurrenceId: itemId, text, delta }, previous);
    }
  }
  if (mixed) {
    push("assistant", { itemId: "item-3", text: text.trimEnd() + "\nCorrected.", replace: true });
  }
  push("lifecycle", { phase: "end" });
  return events;
}

const originalNow = Date.now;
const inspector = new Session();
if (mode === "alloc") {
  inspector.connect();
}
for (const clientCount of clientList.split(",").map(Number)) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0, perMessageDeflate: false });
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  const clients = new GatewayClientRegistry();
  const subscribers = createSessionMessageSubscriberRegistry();
  const received: string[][] = [];
  const peers: WebSocket[] = [];
  let pendingFinal = 0;
  let finish: (() => void) | undefined;
  let capture = false;
  for (let index = 0; index < clientCount; index++) {
    const accepted = new Promise<[WebSocket, IncomingMessage]>((resolveConnection) => {
      server.once("connection", (socket, request) => resolveConnection([socket, request]));
    });
    const peer = new WebSocket(`ws://127.0.0.1:${address.port}`, { perMessageDeflate: false });
    peers.push(peer);
    const frames: string[] = [];
    received.push(frames);
    peer.on("message", (data) => {
      assert(Buffer.isBuffer(data));
      const frame = data.toString("utf8");
      if (frame.includes('"event":"chat"')) {
        if (capture) {
          frames.push(frame);
        }
        if (frame.includes('"state":"final"') && --pendingFinal === 0) {
          finish?.();
        }
      }
    });
    await once(peer, "open");
    const [socket, request] = await accepted;
    const connId = `client-${index}`;
    clients.add({
      connId,
      socket: createGatewayWebSocketTransport(
        socket,
        request.socket,
        installGatewayDeflateCodec(socket),
      ),
      usesSharedGatewayAuth: false,
      connect: {
        minProtocol: 3,
        maxProtocol: 3,
        client: { id: "openclaw-control-ui", version: "synthetic", platform: "node", mode: "ui" },
        role: "operator",
        scopes: ["operator.admin"],
        caps: [
          GATEWAY_CLIENT_CAPS.SESSION_SCOPED_EVENTS,
          GATEWAY_CLIENT_CAPS.CHAT_ONLY_ASSISTANT_TEXT,
        ],
      },
    });
    subscribers.subscribe(connId, sessionKey);
  }
  const state = createChatRunState();
  const handler = createAgentEventHandler({
    ...createGatewayBroadcaster({
      clients,
      sessionMessageSubscribers: subscribers,
      canReceiveSessionEvent: () => true,
    }),
    nodeSendToSession() {},
    nodeHasSessionSubscribers: () => false,
    agentRunSeq: new Map(),
    chatRunState: state,
    resolveSessionKeyForRun: () => undefined,
    clearAgentRunContext() {},
    toolEventRecipients: state.toolEventRecipients,
    sessionEventSubscribers: createSessionEventSubscriberRegistry(),
    sessionMessageSubscribers: subscribers,
  });
  async function replay(events: ReturnType<typeof buildStream>) {
    const done = new Promise<void>((resolveDone) => {
      finish = resolveDone;
    });
    pendingFinal = clientCount;
    let now = start;
    Date.now = () => now;
    let cpuUs = 0;
    try {
      state.registry.add(runId, { sessionKey, clientRunId: runId, agentId: "main" });
      for (let offset = 0; offset < events.length; offset += 20) {
        const cpu = process.threadCpuUsage();
        for (const event of events.slice(offset, offset + 20)) {
          now = event.ts;
          assert.equal(handler(event), undefined);
        }
        state.flushPendingText(runId);
        const spent = process.threadCpuUsage(cpu);
        cpuUs += spent.user + spent.system;
        await setImmediate();
      }
      await done;
    } finally {
      Date.now = originalNow;
    }
    return cpuUs;
  }
  for (const size of sizeList.split(",").map(Number)) {
    for (const mixed of [false, true]) {
      const events = buildStream(size, mixed);
      const deltas = events.filter(({ stream }) => stream === "assistant").length;
      const turns = Math.max(2, Math.ceil(3_000 / deltas));
      const name = `${clientCount}-${size}-${mixed ? "mixed" : "cumulative"}`;
      capture = true;
      await replay(events);
      capture = false;
      for (const frames of received) {
        assert(frames.some((frame) => frame.includes('"state":"delta"')));
        assert(frames.at(-1)?.includes('"state":"final"'));
      }
      const golden = JSON.stringify(received);
      writeFileSync(resolve(root, `${label}-${name}.frames.json`), golden);
      for (const frames of received) {
        frames.length = 0;
      }
      for (let warm = 0; warm < turns; warm++) {
        await replay(buildStream(size, mixed));
      }
      for (let sample = 0; sample < Number(count); sample++) {
        if (mode === "alloc") {
          await inspector.post("HeapProfiler.startSampling", {
            samplingInterval: 8_192,
            includeObjectsCollectedByMajorGC: true,
            includeObjectsCollectedByMinorGC: true,
          });
        }
        let cpuUs = 0;
        for (let turn = 0; turn < turns; turn++) {
          cpuUs += await replay(buildStream(size, mixed));
        }
        let bytes: number | undefined;
        let bufferBytes: number | undefined;
        if (mode === "alloc") {
          const { profile } = await inspector.post("HeapProfiler.stopSampling");
          bytes =
            sumSampledHeapBytes(profile.head) -
            allocatedUnder(profile.head, (frame) => frame.functionName === "buildStream");
          bufferBytes = allocatedUnder(profile.head, (frame) =>
            frame.url.endsWith("/src/gateway/server-chat-buffer.ts"),
          );
          writeFileSync(
            resolve(root, `${label}-${name}-${sample}.heapprofile`),
            JSON.stringify(profile),
          );
        }
        console.log(
          JSON.stringify({
            label,
            size,
            clientCount,
            mixed,
            sample,
            mode,
            turns,
            deltas,
            cpuUs,
            bytes,
            bufferBytes,
            load: loadavg(),
            hash: createHash("sha256").update(golden).digest("hex"),
          }),
        );
      }
    }
  }
  await handler.dispose();
  state.clear();
  for (const peer of peers) {
    peer.terminate();
  }
  await new Promise<void>((done) => {
    server.close(() => done());
  });
}
if (mode === "alloc") {
  inspector.disconnect();
}
