import { fork } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import {
  CONNECTION_CLOSE,
  STREAM_RESET,
  syntheticPeerAddress,
  type IrohEndpointKey,
} from "../../../../packages/openclaw-id-protocol/src/index.js";
import { resolveRuntimeProcessEntrypointUrl } from "../../../infra/runtime-process-url.js";
import { resolveRuntimeWorkerArgv } from "../../../infra/runtime-worker-url.js";
import {
  parseTunnelToGatewayMessage,
  TUNNEL_EXIT_UNAVAILABLE,
  type TunnelReadyMessage,
} from "../tunnel-ipc.js";
import { tunnelTransportProblem } from "../tunnel-runtime.js";
import { createTunnelSupervisor, type TunnelSupervisor } from "../tunnel-supervisor.js";
import { loadIrohBinding, type IrohBinding } from "./addon.js";
import { FrameReader, writeFrame } from "./frames.js";
import { ed25519PublicKeyHex, loadOrCreateEndpointKey, stagedKeyPath } from "./keyfile.js";
import { BROWSER_CHANNEL_ALPN_BYTES } from "./server.js";
import { createTunnelTestClient } from "./tunnel-client.test-support.js";

let binding: IrohBinding | undefined;
try {
  binding = loadIrohBinding();
} catch {
  binding = undefined;
}

const PROXY_TOKEN = "per-boot-token-for-tests-0123456789abcdef";
const seen: http.IncomingMessage[] = [];
let inFlight = 0;
let maxInFlight = 0;
let dir: string;
let upstream: http.Server;
let supervisor: TunnelSupervisor;
let ready: TunnelReadyMessage;

beforeAll(async () => {
  if (!binding) {
    return;
  }
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-id-child-"));
  const socketPath = path.join(dir, "ingress.sock");
  upstream = http.createServer((req, res) => {
    seen.push(req);
    if (req.url === "/gzip") {
      res.writeHead(200, { "content-encoding": "gzip", "content-type": "text/plain" });
      res.end(gzipSync(Buffer.from("compressed hello")));
      return;
    }
    if (req.url === "/slow") {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      setTimeout(() => {
        inFlight -= 1;
        res.end("slow");
      }, 300);
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.end(Buffer.concat(chunks));
    });
  });
  const wss = new WebSocketServer({ server: upstream });
  wss.on("connection", (socket) => {
    socket.on("message", (data, isBinary) => socket.send(data, { binary: isBinary }));
  });
  await new Promise<void>((resolve) => {
    upstream.listen(socketPath, resolve);
  });
  const entry = resolveRuntimeProcessEntrypointUrl("openclawIdTunnel");
  const onReady = vi.fn();
  supervisor = createTunnelSupervisor({
    launch: { entry, execArgv: resolveRuntimeWorkerArgv(entry).slice(0, -1) },
    startMessage: () => ({
      type: "start",
      relayUrl: "http://127.0.0.1:9/",
      keyPath: path.join(dir, "iroh", "endpoint.key"),
      bindAddr: "127.0.0.1:0",
      ingress: { socketPath, proxyToken: PROXY_TOKEN },
      forwardedProto: "https",
    }),
    log: { info: () => {}, warn: () => {} },
    onReady,
  });
  supervisor.start();
  await vi.waitFor(() => expect(onReady).toHaveBeenCalled(), { timeout: 20_000 });
  ready = onReady.mock.calls[0]![0] as TunnelReadyMessage;
}, 30_000);

afterAll(async () => {
  await supervisor?.stop();
  upstream?.close();
  if (dir) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function admittedClient() {
  const client = await createTunnelTestClient(binding!);
  supervisor.pushMembership(1, [client.peerKey]);
  await sleep(50);
  return { client, session: await client.connect(ready.endpointKey, ready.directAddrs) };
}

describe.skipIf(!binding)("tunnel child", () => {
  it("creates a private endpoint key and reports K_srv", () => {
    expect(ready.endpointKey).toMatch(/^iroh:[0-9a-f]{64}$/);
    expect(ready.keyCreated).toBe(true);
    const stat = fs.statSync(path.join(dir, "iroh", "endpoint.key"));
    expect(stat.mode & 0o077).toBe(0);
  });

  it("refuses a peer that is not admitted before any stream", async () => {
    const client = await createTunnelTestClient(binding!);
    try {
      const { conn } = await client.connect(ready.endpointKey, ready.directAddrs);
      const closed = await conn.closed();
      expect(closed.code).toBe(CONNECTION_CLOSE.not_a_member);
    } finally {
      await client.close();
    }
  });

  it("proxies HTTP with ingress facts and strips client identity headers", async () => {
    const { client, session } = await admittedClient();
    try {
      const body = Buffer.from("request body");
      const response = await session.http(
        "POST",
        "/echo?x=1",
        [
          ["host", "claw.example.test"],
          ["origin", "https://claw.example.test"],
          ["x-forwarded-user", "mallory"],
          ["x-openclaw-id-peer-key", "iroh:" + "00".repeat(32)],
          ["x-openclaw-id-proxy-token", "forged"],
          ["x-forwarded-for", "127.0.0.1"],
          ["forwarded", "for=127.0.0.1"],
        ],
        body,
      );
      expect(response.head.status).toBe(200);
      expect(response.body).toEqual(body);
      const req = seen.at(-1)!;
      expect(req.headers["x-openclaw-id-peer-key"]).toBe(client.peerKey);
      expect(req.headers["x-openclaw-id-proxy-token"]).toBe(PROXY_TOKEN);
      expect(req.headers["x-forwarded-for"]).toBe(
        await syntheticPeerAddress(client.peerKey as IrohEndpointKey),
      );
      expect(req.headers["x-forwarded-proto"]).toBe("https");
      expect(req.headers["x-forwarded-host"]).toBe("claw.example.test");
      expect(req.headers.host).toBe("claw.example.test");
      expect(req.headers.origin).toBe("https://claw.example.test");
      expect(req.headers["x-forwarded-user"]).toBeUndefined();
      expect(req.headers.forwarded).toBeUndefined();
    } finally {
      await client.close();
    }
  });

  it("passes gzip responses through byte for byte", async () => {
    const { client, session } = await admittedClient();
    try {
      const response = await session.http("GET", "/gzip", [["accept-encoding", "gzip"]]);
      expect(response.head.headers).toContainEqual(["content-encoding", "gzip"]);
      expect(response.body).toEqual(gzipSync(Buffer.from("compressed hello")));
    } finally {
      await client.close();
    }
  });

  it("proxies WebSocket messages both ways", async () => {
    const { client, session } = await admittedClient();
    try {
      const ws = await session.ws("/ws", [["origin", "https://claw.example.test"]]);
      expect(ws.head?.status).toBe(101);
      await ws.send({ op: "text", data: new TextEncoder().encode("ping") });
      const reply = await ws.next();
      expect(reply?.op).toBe("text");
      expect(reply && reply.op !== "close" && Buffer.from(reply.data).toString()).toBe("ping");
      await ws.send({ op: "close", code: 1000, reason: "bye" });
      expect(await ws.next()).toMatchObject({ op: "close", code: 1000 });
    } finally {
      await client.close();
    }
  });

  it("serves at most 64 streams at once and queues the rest", async () => {
    const { client, session } = await admittedClient();
    try {
      maxInFlight = 0;
      const responses = await Promise.all(
        Array.from({ length: 70 }, () => session.http("GET", "/slow", [])),
      );
      expect(responses.every((response) => response.head.status === 200)).toBe(true);
      expect(maxInFlight).toBe(64);
    } finally {
      await client.close();
    }
  }, 20_000);

  it("resets a stream with a malformed HEAD", async () => {
    const { client, session } = await admittedClient();
    try {
      const recv = await session.raw(Buffer.from([0, 0, 0, 2, 0x7b, 0x7d]));
      await expect(recv.read(1024)).rejects.toThrow(String(STREAM_RESET.bad_request));
    } finally {
      await client.close();
    }
  });

  it("closes a live connection with revoked when membership drops the key", async () => {
    const { client, session } = await admittedClient();
    try {
      expect((await session.http("GET", "/echo", [])).head.status).toBe(200);
      supervisor.pushMembership(2, []);
      const closed = await session.conn.closed();
      expect(closed.code).toBe(CONNECTION_CLOSE.revoked);
    } finally {
      await client.close();
    }
  });

  it.each(["disconnect", "SIGTERM"] as const)(
    "exits 0 by itself after %s",
    async (how) => {
      const child = forkChild();
      const exited = once(child, "exit");
      const started = new Promise((resolve) => {
        child.on("message", (message: { type?: string }) => {
          if (message.type === "ready") {
            resolve(message);
          }
        });
      });
      child.send({
        type: "start",
        relayUrl: "http://127.0.0.1:9/",
        keyPath: path.join(dir, `exit-${how}`, "endpoint.key"),
        bindAddr: "127.0.0.1:0",
        ingress: { socketPath: path.join(dir, "ingress.sock"), proxyToken: PROXY_TOKEN },
        forwardedProto: "https",
      });
      await started;
      if (how === "disconnect") {
        child.disconnect();
      } else {
        child.kill("SIGTERM");
      }
      const outcome = await Promise.race([exited, sleep(15_000, "still running")]);
      if (outcome === "still running") {
        child.kill("SIGKILL");
      }
      expect(outcome).toEqual([0, null]);
    },
    30_000,
  );
});

describe.skipIf(!binding)("tunnel child for a linked claw", () => {
  const supervisors: TunnelSupervisor[] = [];
  afterAll(async () => {
    await Promise.all(supervisors.map((started) => started.stop()));
  });

  async function startBound(keyPath: string, expected: string) {
    const entry = resolveRuntimeProcessEntrypointUrl("openclawIdTunnel");
    const bound = createTunnelSupervisor({
      launch: { entry, execArgv: resolveRuntimeWorkerArgv(entry).slice(0, -1) },
      startMessage: () => ({
        type: "start",
        relayUrl: "http://127.0.0.1:9/",
        keyPath,
        expectedEndpointKey: expected,
        bindAddr: "127.0.0.1:0",
        ingress: { socketPath: path.join(dir, "ingress.sock"), proxyToken: PROXY_TOKEN },
        forwardedProto: "https",
      }),
      log: { info: () => {}, warn: () => {} },
    });
    supervisors.push(bound);
    bound.start();
    await vi.waitFor(() => expect(["running", "key_refused"]).toContain(bound.status().state), {
      timeout: 20_000,
    });
    return bound.status();
  }

  it("serves on the key file that holds the bound K_srv", async () => {
    const keyPath = path.join(dir, "bound", "endpoint.key");
    const expected = `iroh:${ed25519PublicKeyHex((await loadOrCreateEndpointKey(keyPath)).key)}`;
    expect(await startBound(keyPath, expected)).toMatchObject({
      state: "running",
      endpointKey: expected,
    });
  }, 30_000);

  it("promotes a staged K_srv that the binding names", async () => {
    const keyPath = path.join(dir, "staged", "endpoint.key");
    await loadOrCreateEndpointKey(keyPath);
    const { key: next } = await loadOrCreateEndpointKey(stagedKeyPath(keyPath));
    const expected = `iroh:${ed25519PublicKeyHex(next)}`;
    expect(await startBound(keyPath, expected)).toMatchObject({
      state: "running",
      endpointKey: expected,
    });
    expect(fs.readFileSync(keyPath)).toEqual(next);
    expect(fs.existsSync(stagedKeyPath(keyPath))).toBe(false);
  }, 30_000);

  it("stays off without creating a key when the bound K_srv is gone", async () => {
    const keyPath = path.join(dir, "lost", "endpoint.key");
    const expected = `iroh:${ed25519PublicKeyHex((await loadOrCreateEndpointKey(keyPath)).key)}`;
    fs.rmSync(keyPath);
    expect(await startBound(keyPath, expected)).toEqual({
      state: "key_refused",
      reason: "keys_missing",
    });
    expect(fs.readdirSync(path.dirname(keyPath))).toEqual([]);
  }, 30_000);
});

it.skipIf(!binding)(
  "keeps the parent channel ID until the admitted browser disconnects",
  async () => {
    const child = forkChild();
    const endpoint = await loadIrohBinding().bind({
      secretKey: crypto.getRandomValues(new Uint8Array(32)),
      ipTransports: false,
      bindAddr: "127.0.0.1:0",
    });
    const started = Promise.withResolvers<TunnelReadyMessage>();
    const released = Promise.withResolvers<number>();
    const requests: string[] = [];
    child.on("message", (raw) => {
      const message = parseTunnelToGatewayMessage(raw);
      if (message?.type === "ready") {
        started.resolve(message);
      } else if (message?.type === "channel-hello") {
        requests.push(`${message.type}:${message.id}`);
        child.send({ type: "channel-challenge", id: message.id, challenge: new Uint8Array(4659) });
      } else if (message?.type === "channel-response") {
        requests.push(`${message.type}:${message.id}`);
        child.send({ type: "channel-accepted", id: message.id, receipt: new Uint8Array(4627) });
      } else if (message?.type === "channel-cancel") {
        released.resolve(message.id);
      }
    });
    try {
      child.send({
        type: "start",
        browserChannel: true,
        relayUrl: "http://127.0.0.1:9/",
        keyPath: path.join(dir, "channel", "endpoint.key"),
        bindAddr: "127.0.0.1:0",
        ingress: { socketPath: path.join(dir, "ingress.sock"), proxyToken: PROXY_TOKEN },
        forwardedProto: "https",
      });
      child.send({ type: "membership", seq: 1, admitted: [`iroh:${endpoint.id()}`] });
      const info = await started.promise;
      const conn = await endpoint.connect(info.endpointKey.slice(5), BROWSER_CHANNEL_ALPN_BYTES, {
        directAddrs: info.directAddrs.filter((a) => a.startsWith("127.0.0.1:")),
      });
      const { send, recv } = await conn.openBi();
      const reader = new FrameReader(recv);
      await writeFrame(send, new Uint8Array(32));
      expect((await reader.next())?.length).toBe(4659);
      await writeFrame(send, new Uint8Array(4691));
      await send.finish();
      expect((await reader.next())?.length).toBe(4627);
      expect(await reader.next()).toBeNull();
      expect(requests).toEqual(["channel-hello:1", "channel-response:1"]);
      conn.close(0, "done");
      expect(await released.promise).toBe(1);
    } finally {
      await endpoint.close();
      if (child.connected) {
        const exited = once(child, "exit");
        child.disconnect();
        await exited;
      }
    }
  },
);

function forkChild() {
  const entry = resolveRuntimeProcessEntrypointUrl("openclawIdTunnel");
  return fork(fileURLToPath(entry), [], {
    execArgv: resolveRuntimeWorkerArgv(entry).slice(0, -1),
    serialization: "advanced",
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
}

it("checks whether the transport loads without starting a tunnel", async () => {
  const warn = vi.fn();
  const problem = await tunnelTransportProblem(warn);
  if (binding) {
    expect(problem).toBeUndefined();
  } else {
    expect(problem).toContain("This OpenClaw build can't run remote access yet");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("pnpm build:iroh"));
  }
  vi.stubEnv("NODE_OPTIONS", "--require=/missing-openclaw-id-preload.cjs");
  try {
    expect(await tunnelTransportProblem(warn)).toContain("didn't start");
    expect(warn).toHaveBeenLastCalledWith(
      expect.stringContaining("missing-openclaw-id-preload.cjs"),
    );
  } finally {
    vi.unstubAllEnvs();
  }
}, 30_000);

describe.skipIf(binding)("tunnel child without the iroh binding", () => {
  it("exits by itself as transport unavailable", async () => {
    const child = forkChild();
    const [code, signal] = await once(child, "exit");
    expect({ code, signal }).toEqual({ code: TUNNEL_EXIT_UNAVAILABLE, signal: null });
  }, 30_000);
});
