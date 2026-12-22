import { randomBytes } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { setImmediate as yieldImmediate } from "node:timers/promises";
import { promisify } from "node:util";
import { constants, createDeflateRaw, deflateRawSync } from "node:zlib";
import { rawDataToString } from "@openclaw/gateway-client/websocket-data";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ClientOptions } from "ws";
import * as Ws from "../../../packages/gateway-client/src/websocket.test-support.js";
import {
  onInternalDiagnosticEvent,
  setDiagnosticsEnabledForProcess,
  waitForDiagnosticEventsDrained,
  type DiagnosticEventPayload,
} from "../../infra/diagnostic-events.js";
import { sendNodeWebSocketEvent } from "../node-event-send.js";
import {
  SerializedGatewayFrame,
  SerializedJsonArray,
  SerializedJsonPayload,
  serializeGatewayFrame,
} from "../serialized-json.js";
import { createGatewayBroadcaster } from "../server-broadcast.js";
import { GatewayClientRegistry } from "./client-registry.js";
import { createWorkerFrameWriteObserver } from "./worker-frame-write.js";
import {
  GATEWAY_PER_MESSAGE_DEFLATE,
  installGatewayDeflateCodec,
  registerDeflatedSegment,
} from "./ws-compression.js";
import { createGatewayWebSocketTransport } from "./ws-transport.js";

const { Z_SYNC_FLUSH: finishFlush } = constants;

let server: Ws.WebSocketServer;
const connections = new Set<Ws.WebSocket>();
beforeEach(async () => {
  server = new Ws.WebSocketServer({
    host: "127.0.0.1",
    port: 0,
    perMessageDeflate: GATEWAY_PER_MESSAGE_DEFLATE,
  });
  await once(server, "listening");
});
async function connect(perMessageDeflate: ClientOptions["perMessageDeflate"] = false) {
  const accepted = once(server, "connection");
  const peer = new Ws.WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}`, {
    perMessageDeflate,
  });
  connections.add(peer);
  const opened = once(peer, "open");
  const [socket, request] = (await accepted) as [Ws.WebSocket, import("node:http").IncomingMessage];
  connections.add(socket);
  await opened;
  return { peer, socket, request };
}
async function connectTransport(perMessageDeflate: ClientOptions["perMessageDeflate"] = false) {
  const { peer, socket, request } = await connect(perMessageDeflate);
  const codec = installGatewayDeflateCodec(socket)!;
  const transport = createGatewayWebSocketTransport(socket, request.socket, codec);
  return { peer, socket, request, codec, transport };
}

it("observes the node send callback with physical compressed bytes after encoding", async () => {
  const { peer, request, transport } = await connectTransport({});
  const frame = JSON.stringify({
    type: "event",
    event: "node.invoke.request",
    payload: "synthetic".repeat(48_000),
  });
  const received = once(peer, "message");
  const log = { debug: vi.fn(), isEnabled: () => true };
  const observe = createWorkerFrameWriteObserver(transport, log, "Worker launch phase", {})!;
  const before = request.socket.bytesWritten;
  let finish!: () => void;
  const completed = new Promise<void>((resolve) => {
    finish = resolve;
  });
  expect(
    sendNodeWebSocketEvent(
      transport,
      "node.invoke.request",
      () => frame,
      (bytes) => {
        expect(bytes).toBe(Buffer.byteLength(frame));
        const written = observe(bytes);
        return (error) => {
          written(error);
          finish();
        };
      },
    ),
  ).toBe(true);
  expect(log.debug).not.toHaveBeenCalled();
  const [[data]] = await Promise.all([received, completed]);
  expect(rawDataToString(data)).toBe(frame);
  const wireBytes = request.socket.bytesWritten - before;
  expect(wireBytes).toBeLessThan(Buffer.byteLength(frame) / 10);
  expect(log.debug).toHaveBeenCalledWith(
    "Worker launch phase",
    expect.objectContaining({
      phase: "frame-written",
      frameBytes: Buffer.byteLength(frame),
      socketBytesWritten: wireBytes,
      bufferedAmountAtSend: 0,
      outcome: "written",
    }),
  );
});
function send(
  transport: ReturnType<typeof createGatewayWebSocketTransport>,
  frame: Buffer | SerializedGatewayFrame,
) {
  return new Promise<void>((resolve, reject) => {
    transport.send(frame, { binary: false }, (error) => (error ? reject(error) : resolve()));
  });
}
afterEach(async () => {
  for (const socket of connections) {
    socket.terminate();
  }
  connections.clear();
  await promisify(server.close.bind(server))();
});

it.skipIf(process.versions.bun)(
  "reuses native batch completions across socket bursts",
  async () => {
    const transports = [await connectTransport(), await connectTransport()];
    const completions = new Set<unknown>();
    using nextTick = vi.spyOn(process, "nextTick");
    for (let burst = 0; burst < 2; burst++) {
      for (const { transport, request } of transports) {
        nextTick.mockClear();
        transport.batchWrites?.();
        transport.batchWrites?.();
        expect(nextTick).toHaveBeenCalledTimes(1);
        completions.add(nextTick.mock.calls[0]?.[0]);
        expect(request.socket.writableCorked).toBe(1);
      }
      await yieldImmediate();
      for (const { request } of transports) {
        expect(request.socket.writableCorked).toBe(0);
      }
    }
    expect(completions.size).toBeLessThanOrEqual(transports.length);
  },
);

it.each([false, {}, { serverMaxWindowBits: 10 }] as const)(
  "counts raw frame sizes and actual payload bytes for node and direct events with compression %j",
  async (perMessageDeflate) => {
    const observations: DiagnosticEventPayload[] = [];
    setDiagnosticsEnabledForProcess(true);
    const unsubscribe = onInternalDiagnosticEvent((event) => observations.push(event), {
      include: ["gateway.ws.event"],
    });
    const { peer, socket, request, transport } = await connectTransport(perMessageDeflate);
    try {
      const threshold = GATEWAY_PER_MESSAGE_DEFLATE.threshold;
      const envelope = { type: "event", event: "chat", payload: "" };
      const envelopeLength = JSON.stringify(envelope).length;
      const frames = [threshold + 2, threshold - 1, threshold + 1].map((bytes) =>
        Buffer.from(JSON.stringify({ ...envelope, payload: "x".repeat(bytes - envelopeLength) })),
      );
      const before = request.socket.bytesWritten;
      const received: string[] = [];
      peer.on("message", (data, binary) => {
        expect(binary).toBe(false);
        received.push(rawDataToString(data));
      });
      const ping = once(peer, "ping");
      transport.batchWrites?.();
      expect(sendNodeWebSocketEvent(transport, "chat", () => frames[0]!.toString())).toBe(true);
      const sent = Promise.all(
        frames.slice(1).map(
          (frame) =>
            new Promise<void>((resolve, reject) => {
              const wireBytes = transport.send(frame, { binary: false }, (error) =>
                error ? reject(error) : resolve(),
              );
              transport.recordEventSent?.("chat", frame, undefined, undefined, wireBytes);
            }),
        ),
      );
      socket.ping("after-data");
      const closed = once(peer, "close");
      socket.close();
      await sent;
      expect((await ping)[0].toString()).toBe("after-data");
      await closed;
      expect(received).toEqual(frames.map((frame) => frame.toString()));
      await yieldImmediate();
      await waitForDiagnosticEventsDrained();
      const events = observations.filter((event) => event.type === "gateway.ws.event");
      const sum = (value: (event: (typeof events)[number]) => number) =>
        events.reduce((total, event) => total + value(event), 0);
      const rawBytes = frames.reduce((total, frame) => total + frame.byteLength, 0);
      const wireBytes = sum((event) => event.wireBytes ?? 0);
      const headers = (perMessageDeflate === false ? 12 : 8) + 2 + 12;
      expect(wireBytes).toBe(request.socket.bytesWritten - before - headers);
      expect(sum((event) => event.count)).toBe(3);
      expect(sum((event) => event.bytes)).toBe(rawBytes);
      expect(sum((event) => event.frameBytes?.["+Inf"] ?? 0)).toBe(3);
      expect(sum((event) => event.frameBytes?.[String(threshold)] ?? 0)).toBe(1);
      if (perMessageDeflate === false) {
        expect(wireBytes).toBe(rawBytes);
      } else {
        expect(wireBytes).toBeLessThan(rawBytes / 2);
      }
    } finally {
      unsubscribe();
      setDiagnosticsEnabledForProcess(false);
    }
  },
);

it("delivers owned shared JSON at every uncompressed frame length boundary", async () => {
  const { peer, socket, request } = await connect();
  const writes = vi.spyOn(request.socket, "write");
  const transport = createGatewayWebSocketTransport(
    socket,
    request.socket,
    installGatewayDeflateCodec(socket),
  );
  for (const length of [125, 126, 65535, 65536]) {
    const response = { type: "res", id: "history", ok: true, payload: { messages: [""] } };
    response.payload.messages[0] = "x".repeat(length - JSON.stringify(response).length);
    const bytes = Buffer.from(JSON.stringify(response));
    const source = Buffer.from(JSON.stringify(response.payload.messages));
    const payload = new SerializedJsonPayload({ messages: new SerializedJsonArray(source) });
    source.fill(0);
    const frame = serializeGatewayFrame({ ...response, payload });
    const ordinary = once(peer, "message");
    writes.mockClear();
    socket.send(bytes, { binary: false });
    await ordinary;
    const expected = Buffer.concat(writes.mock.calls.map(([chunk]) => Buffer.from(chunk)));
    writes.mockClear();
    using materialize = vi.spyOn(SerializedGatewayFrame.prototype, "toBuffer");
    const received = once(peer, "message");
    const sent = send(transport, typeof frame === "string" ? Buffer.from(frame) : frame);
    const [[data, binary]] = await Promise.all([received, sent]);
    expect(binary).toBe(false);
    expect(data).toEqual(bytes);
    expect(materialize).not.toHaveBeenCalled();
    expect(Buffer.concat(writes.mock.calls.map(([chunk]) => Buffer.from(chunk)))).toEqual(expected);
  }
  writes.mockRestore();
});

it.each(["page", "registered", "small", "large"])("owns %s segments per window", async (size) => {
  const text =
    size === "large"
      ? randomBytes(64 * 1024).toString("base64")
      : "shared history é🦞 ".repeat(size === "small" ? 1024 : 80);
  const encoded = Buffer.from(JSON.stringify([{ text }]));
  const storage = new Uint8Array(encoded.length + 16).fill(0xff);
  storage.set(encoded, 8);
  const bytes = storage.subarray(8, -8);
  const messages = new SerializedJsonArray(bytes);
  const activity = new SerializedJsonArray(Buffer.from('[{"messageId":"tool","items":[]}]'));
  const sharedStart = Buffer.from("{");
  const retained = new Map<number, readonly Uint8Array[]>();
  for (const windowBits of [15, 10]) {
    const {
      peer: client,
      codec,
      transport,
    } = await connectTransport({ serverMaxWindowBits: windowBits });
    expect(codec).toMatchObject({ acceptsDeflatedSegments: windowBits === 15 });
    const compressed = deflateRawSync(bytes, { level: 1, windowBits, finishFlush });
    expect(compressed.byteLength < Buffer.poolSize >>> 1).toBe(size !== "large");
    if (size === "registered" && windowBits === 15) {
      const backing = Buffer.alloc(compressed.byteLength + 16);
      backing.set(compressed, 8);
      registerDeflatedSegment(bytes, backing.subarray(8, -8));
    }
    for (let sequence = 0; sequence < 2; sequence++) {
      const serialized = serializeGatewayFrame({
        type: "res",
        id: `${windowBits}-${sequence}`,
        ok: true,
        payload: { messages, activity },
      });
      if (!(serialized instanceof SerializedGatewayFrame)) {
        throw new Error("expected segmented response");
      }
      const [prefix, ...rest] = serialized.segments;
      const frame = new SerializedGatewayFrame([sharedStart, prefix!.subarray(1), ...rest]);
      using materialize = vi.spyOn(SerializedGatewayFrame.prototype, "toBuffer");
      using compress = vi.spyOn(codec, "compress");
      using ownedCopies = vi.spyOn(Buffer, "allocUnsafeSlow");
      using concatenations = vi.spyOn(Buffer, "concat");
      const received = once(client, "message");
      transport.batchWrites?.();
      const sent = send(transport, frame);
      const retainedBytes =
        ownedCopies.mock.calls.reduce((sum, [allocated]) => sum + allocated, 0) +
        concatenations.mock.results.reduce(
          (sum, result) => sum + (result.type === "return" ? result.value.length : 0),
          0,
        );
      expect(materialize).not.toHaveBeenCalled();
      const payload = compress.mock.results[0]?.value;
      expect(payload).toBeInstanceOf(SerializedGatewayFrame);
      const output = payload instanceof SerializedGatewayFrame ? payload.segments : [];
      const from = Buffer.concat(output).indexOf(compressed);
      expect(from).toBeGreaterThanOrEqual(0);
      let offset = 0;
      const segments = output.filter((chunk) => {
        const start = offset;
        offset += chunk.byteLength;
        return start >= from && offset <= from + compressed.length;
      });
      expect(Buffer.concat(segments)).toEqual(compressed);
      codec.compress(randomBytes(encoded.length));
      const [[data, binary]] = await Promise.all([received, sent]);
      for (const segment of segments) {
        expect(segment.buffer.byteLength).toBe(segment.byteLength);
      }
      if (!process.versions.bun) {
        expect(retainedBytes).toBeLessThanOrEqual(compressed.length + 4096);
      }
      expect([binary, data.toString()]).toEqual([false, frame.toString()]);
      if (sequence === 0) {
        retained.set(windowBits, segments);
      } else {
        expect(segments.length).toBe(retained.get(windowBits)?.length);
        segments.forEach((segment, index) =>
          expect(segment).toBe(retained.get(windowBits)?.[index]),
        );
      }
    }
  }
  expect(retained.get(10)?.[0]).not.toBe(retained.get(15)?.[0]);
});

it.each([512, 2048])(
  "reuses complete %i-byte-segment frames across negotiated peers",
  async (size) => {
    const text = "shared é🦞 ".repeat(size);
    const bytes = Buffer.from(JSON.stringify({ text }));
    const segments = Array.from({ length: Math.ceil(bytes.length / size) }, (_, index) =>
      bytes.subarray(index * size, (index + 1) * size),
    );
    const frame = new SerializedGatewayFrame(segments);
    const retained = new Map<number, Buffer | SerializedGatewayFrame>();
    const headers = new Map<number, unknown>();
    for (const windowBits of [15, 10, 15, 10]) {
      const { peer, request, codec, transport } = await connectTransport({
        serverMaxWindowBits: windowBits,
      });
      using writes = vi.spyOn(request.socket, "write");
      using compress = vi.spyOn(codec, "compress");
      const received = once(peer, "message");
      transport.batchWrites?.();
      await send(transport, frame);
      const [data, binary] = await received;
      expect(binary).toBe(false);
      expect(data).toEqual(bytes);
      const payload = compress.mock.results[0]?.value;
      expect(payload).toBeDefined();
      if (retained.has(windowBits)) {
        expect(payload).toBe(retained.get(windowBits));
        expect(writes.mock.calls[0]?.[0]).toBe(headers.get(windowBits));
      } else {
        retained.set(windowBits, payload!);
        headers.set(windowBits, writes.mock.calls[0]?.[0]);
      }
    }
    expect(retained.get(10)).not.toBe(retained.get(15));
  },
);

it("preserves a direct JSON frame across a deflate output chunk boundary", async () => {
  const text = randomBytes(96 * 1024).toString("base64");
  const inputFor = (length: number) => Buffer.from(JSON.stringify({ text: text.slice(0, length) }));
  const compress = (input: Buffer) => deflateRawSync(input, { level: 1, finishFlush });
  let low = 0;
  let high = text.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (compress(inputFor(middle)).length <= 64 * 1024) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  const input = inputFor(low);
  const compressed = compress(input).subarray(0, -4);
  const { peer, request, transport } = await connectTransport({});
  using writes = vi.spyOn(request.socket, "write");
  const received = once(peer, "message");
  await send(transport, input);
  expect((await received)[0]).toEqual(input);
  const wire = Buffer.concat(writes.mock.calls.map(([chunk]) => Buffer.from(chunk)));
  expect(wire.subarray(compressed.length < 65536 ? 4 : 10)).toEqual(compressed);
});

it("shares broadcast compression by audience and window and packs small outputs", async () => {
  const clients = new GatewayClientRegistry();
  const deliveries: string[][] = [];
  for (let index = 0; index < 20; index++) {
    const { peer, transport } = await connectTransport({
      serverMaxWindowBits: index % 2 === 0 ? 15 : 10,
    });
    const received: string[] = [];
    deliveries.push(received);
    peer.on("message", (data) => received.push(rawDataToString(data)));
    clients.add({
      connId: String(index),
      preparedRecipientProfileId: index < 17 ? "shared" : index === 17 ? "one" : "two",
      socket: transport,
      usesSharedGatewayAuth: false,
      connect: {
        minProtocol: 3,
        maxProtocol: 3,
        client: { id: "openclaw-control-ui", version: "test", platform: "web", mode: "ui" },
        role: "operator",
        scopes: ["operator.admin"],
      },
    });
  }
  const { broadcastToConnIds } = createGatewayBroadcaster({ clients });
  const connIds = new Set(Array.from(clients, (client) => client.connId));
  const payloads = [
    { text: "warm é🦞 ".repeat(2048) },
    { text: "first é🦞 ".repeat(96) },
    { text: "second é🦞 ".repeat(96) },
    { text: "large é🦞 ".repeat(2048) },
  ];
  const publish = (payload: (typeof payloads)[number]) =>
    broadcastToConnIds("tick", payload, connIds);
  publish(payloads[0]!);
  await vi.waitFor(() => expect(deliveries.every((received) => received.length === 1)).toBe(true));
  const probe = createDeflateRaw();
  const handle = Object.getPrototypeOf(Reflect.get(probe, "_handle")) as {
    writeSync: (...args: unknown[]) => void;
  };
  probe.close();
  using deflates = vi.spyOn(handle, "writeSync");
  using buffers = vi.spyOn(Buffer, "allocUnsafe");
  using owned = vi.spyOn(Buffer, "allocUnsafeSlow");
  publish(payloads[1]!);
  publish(payloads[2]!);
  expect(deflates).toHaveBeenCalledTimes(18);
  expect(owned.mock.calls.length).toBeLessThanOrEqual(5);
  publish(payloads[3]!);
  expect(deflates).toHaveBeenCalledTimes(27);
  expect(buffers.mock.calls.filter(([size]) => size >= 16 * 1024)).toHaveLength(0);
  await vi.waitFor(() => expect(deliveries.every((received) => received.length === 4)).toBe(true));
  for (const [index, received] of deliveries.entries()) {
    expect(received).toEqual(
      payloads.map((payload, update) =>
        JSON.stringify({
          type: "event",
          event: "tick",
          payload,
          seq: update + 1,
          recipientProfileId: index < 17 ? "shared" : index === 17 ? "one" : "two",
        }),
      ),
    );
  }
});

it("deflates the shared prefix once per window across clients when all segments are under threshold", async () => {
  const peers: Array<Awaited<ReturnType<typeof connectTransport>>> = [];
  for (let index = 0; index < 8; index++) {
    peers.push(await connectTransport({ serverMaxWindowBits: index % 2 === 0 ? 15 : 10 }));
  }
  const prefix = Buffer.from('{"type":"event","event":"sessions.changed"');
  const envelope = Buffer.from(
    `,"payload":{"reason":"activity-summary","note":"${"a".repeat(620)}",`,
  );
  const session = Buffer.from(
    `"session":{"key":"agent:main:global","label":"${"b".repeat(620)}"}}`,
  );
  expect(prefix.byteLength).toBeLessThan(GATEWAY_PER_MESSAGE_DEFLATE.threshold);
  expect(envelope.byteLength).toBeLessThan(GATEWAY_PER_MESSAGE_DEFLATE.threshold);
  expect(session.byteLength).toBeLessThan(GATEWAY_PER_MESSAGE_DEFLATE.threshold);
  const frames = peers.map(
    (_, index) =>
      new SerializedGatewayFrame(
        [
          prefix,
          envelope,
          session,
          Buffer.from(`,"seq":${index + 1},"recipientProfileId":"user-${index}"}`),
        ],
        true,
      ),
  );
  expect(frames[0]!.byteLength).toBeGreaterThanOrEqual(GATEWAY_PER_MESSAGE_DEFLATE.threshold);
  expect(frames[0]!.byteLength).toBeLessThan(2048);

  const probe = createDeflateRaw();
  const handle = Object.getPrototypeOf(Reflect.get(probe, "_handle")) as {
    writeSync: (...args: unknown[]) => void;
  };
  probe.close();
  using deflates = vi.spyOn(handle, "writeSync");
  const compressedPrefixes = new Map<number, Uint8Array>();

  const received = await Promise.all(
    peers.map(async ({ peer, codec, transport }, index) => {
      using compressSpy = vi.spyOn(codec, "compress");
      const message = once(peer, "message");
      await send(transport, frames[index]!);
      const [data, binary] = await message;
      expect(binary).toBe(false);
      const encoded = compressSpy.mock.results[0]?.value;
      expect(encoded).toBeInstanceOf(SerializedGatewayFrame);
      const windowBits = index % 2 === 0 ? 15 : 10;
      const firstSegment = (encoded as SerializedGatewayFrame).segments[0]!;
      if (compressedPrefixes.has(windowBits)) {
        expect(firstSegment).toBe(compressedPrefixes.get(windowBits));
      } else {
        compressedPrefixes.set(windowBits, firstSegment);
      }
      return rawDataToString(data);
    }),
  );

  for (const [index, text] of received.entries()) {
    expect(text).toBe(frames[index]!.toString());
  }
  const largeDeflateCalls = deflates.mock.calls.filter(
    (call) => typeof call[3] === "number" && call[3] >= GATEWAY_PER_MESSAGE_DEFLATE.threshold,
  );
  expect(largeDeflateCalls).toHaveLength(2);
});

it("keeps single-call whole-frame deflate for non-shared RPC responses and single-recipient broadcasts", async () => {
  const { peer, transport } = await connectTransport({ serverMaxWindowBits: 15 });
  const probe = createDeflateRaw();
  const handle = Object.getPrototypeOf(Reflect.get(probe, "_handle")) as {
    writeSync: (...args: unknown[]) => void;
  };
  probe.close();
  using deflates = vi.spyOn(handle, "writeSync");

  // 1. Serialized RPC response with <1024B payload segment + envelope totaling >=1024B
  const rpcPayload = new SerializedJsonPayload({ value: "x".repeat(980) });
  const rpcFrame = serializeGatewayFrame({
    type: "res",
    id: "req-1234567890-padding-to-cross-1024-bytes",
    ok: true,
    payload: rpcPayload,
  });
  expect(rpcFrame).toBeInstanceOf(SerializedGatewayFrame);
  expect((rpcFrame as SerializedGatewayFrame).byteLength).toBeGreaterThanOrEqual(
    GATEWAY_PER_MESSAGE_DEFLATE.threshold,
  );
  expect(
    (rpcFrame as SerializedGatewayFrame).segments.every(
      (segment) => segment.byteLength < GATEWAY_PER_MESSAGE_DEFLATE.threshold,
    ),
  ).toBe(true);
  const rpcReceived = once(peer, "message");
  await send(transport, rpcFrame as SerializedGatewayFrame);
  expect(rawDataToString((await rpcReceived)[0])).toBe(rpcFrame.toString());
  expect(deflates).toHaveBeenCalledTimes(1);

  // 2. Single-recipient broadcast with <1024B payload segment totaling >=1024B
  deflates.mockClear();
  const clients = new GatewayClientRegistry([
    {
      connId: "solo",
      preparedRecipientProfileId: "solo-user-profile-id-padding",
      socket: transport,
      usesSharedGatewayAuth: false,
      connect: {
        minProtocol: 3,
        maxProtocol: 3,
        client: { id: "openclaw-control-ui", version: "test", platform: "web", mode: "ui" },
        role: "operator",
        scopes: ["operator.admin"],
      },
    },
  ]);
  const { broadcastToConnIds } = createGatewayBroadcaster({ clients });
  const soloReceived = once(peer, "message");
  broadcastToConnIds("tick", { note: "y".repeat(980) }, new Set(["solo"]));
  const [soloData] = await soloReceived;
  expect(JSON.parse(rawDataToString(soloData))).toMatchObject({
    type: "event",
    event: "tick",
    payload: { note: "y".repeat(980) },
    seq: 1,
  });
  expect(deflates).toHaveBeenCalledTimes(1);
});
