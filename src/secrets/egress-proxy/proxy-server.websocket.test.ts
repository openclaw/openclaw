import { once } from "node:events";
import fs from "node:fs";
import { request as httpRequest } from "node:http";
import { createServer as createHttpsServer, type Server } from "node:https";
import net, { type Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "../../../packages/gateway-client/src/websocket.test-support.js";
import { createTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { ensureSecretEgressProxyCa, generateLocalProxyLeaf } from "../../proxy-capture/ca.js";
import { sealSecretSentinel } from "../sentinel.js";
import {
  startSecretEgressProxyServer,
  type SecretEgressProcessGrant,
  type SecretEgressProxyHandle,
} from "./proxy-server.js";

type AuditEvent = Parameters<Parameters<typeof startSecretEgressProxyServer>[0]["onAudit"]>[0];

const value = "synthetic-websocket-credential";
const seedDirs = createTempDirTracker();
const sockets = new Set<Socket>();
let seedDir: string;
let leaf: Awaited<ReturnType<typeof generateLocalProxyLeaf>>;
let caDir: string;
let proxy: SecretEgressProxyHandle;
let origin: Server;
let wss: WebSocketServer;
let port: number;
let sentinel: string;
let proxyEnv: Record<string, string>;
let grant: SecretEgressProcessGrant;
let auditEvents: AuditEvent[];
let observed: Array<{
  authorization: string | undefined;
  url: string;
  proxyAuth: string | undefined;
}>;

function track<T extends Socket>(socket: T): T {
  sockets.add(socket);
  socket.once("close", () => sockets.delete(socket));
  socket.on("error", () => {});
  return socket;
}

function connectTunnel() {
  const auth = new URL(proxyEnv.HTTPS_PROXY!).password;
  const proxyUrl = new URL(proxy.proxyOrigin);
  return new Promise<{ status: number; socket: Socket }>((resolve, reject) => {
    const request = httpRequest({
      hostname: proxyUrl.hostname,
      port: proxyUrl.port,
      method: "CONNECT",
      // CONNECT targets this test proxy, never Node's environment proxy.
      agent: false,
      path: `localhost:${port}`,
      headers: {
        "Proxy-Authorization": `Basic ${Buffer.from(`openclaw:${auth}`).toString("base64")}`,
      },
    });
    request.once("socket", track);
    request.once("connect", (response, socket) =>
      resolve({ status: response.statusCode ?? 0, socket: track(socket) }),
    );
    request.once("error", reject);
    request.end();
  });
}

async function connectTls(): Promise<tls.TLSSocket> {
  const connected = await connectTunnel();
  expect(connected.status).toBe(200);
  const socket = track(
    tls.connect({
      socket: connected.socket,
      servername: "localhost",
      ca: fs.readFileSync(proxy.caCertPath),
    }),
  );
  await once(socket, "secureConnect");
  expect(socket.authorized).toBe(true);
  return socket;
}

async function rawUpgrade(
  params: {
    credential?: string;
    authField?: string;
    pathname?: string;
    head?: Buffer;
    upgrade?: string;
    forward?: boolean;
    auth?: string;
  } = {},
) {
  const socket = params.forward
    ? await new Promise<Socket>((resolve, reject) => {
        const endpoint = new URL(proxy.proxyOrigin);
        const connected = track(net.connect(Number(endpoint.port), endpoint.hostname));
        connected.once("connect", () => resolve(connected));
        connected.once("error", reject);
      })
    : await connectTls();
  const received: Buffer[] = [];
  socket.on("data", (chunk: Buffer) => received.push(chunk));
  const closed = new Promise<void>((resolve) => {
    socket.once("close", () => resolve());
  });
  const auth = params.auth ?? new URL(proxyEnv.HTTPS_PROXY!).password;
  const proxyAuth =
    params.forward && auth
      ? `Proxy-Authorization: Basic ${Buffer.from(`openclaw:${auth}`).toString("base64")}\r\n`
      : "";
  const target = params.forward
    ? new URL(params.pathname ?? "/", `https://localhost:${port}`).href
    : (params.pathname ?? "/");
  const authHeader =
    params.authField === undefined
      ? `Authorization: Bearer ${params.credential ?? sentinel}\r\n`
      : `OpenClaw-WebSocket-Auth: ${params.authField}\r\nSec-WebSocket-Extensions: permessage-deflate\r\n`;
  socket.write(
    Buffer.concat([
      Buffer.from(
        `GET ${target} HTTP/1.1\r\nHost: localhost:${port}\r\n${proxyAuth}Connection: Upgrade\r\nUpgrade: ${params.upgrade ?? "websocket"}\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n${authHeader}\r\n`,
      ),
      params.head ?? Buffer.alloc(0),
    ]),
  );
  return { socket, received, closed };
}

async function receiveBytes(request: Awaited<ReturnType<typeof rawUpgrade>>, expected: Buffer) {
  while (!Buffer.concat(request.received).includes(expected)) {
    await once(request.socket, "data");
  }
  return Buffer.concat(request.received);
}

async function receive(request: Awaited<ReturnType<typeof rawUpgrade>>, text: string) {
  return (await receiveBytes(request, Buffer.from(text))).toString();
}

function clientFrame(
  payload: string | Buffer,
  options: { fin?: boolean; opcode?: number } = {},
): Buffer {
  const bytes = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const header = Buffer.alloc(bytes.length > 125 ? 4 : 2);
  header[0] = (options.fin === false ? 0 : 0x80) | (options.opcode ?? 1);
  header[1] = 0x80 | Math.min(126, bytes.length);
  if (header.length === 4) {
    header.writeUInt16BE(bytes.length, 2);
  }
  const mask = Buffer.from([1, 2, 3, 4]);
  const encoded = Buffer.from(bytes.map((byte, index) => byte ^ mask[index % mask.length]!));
  return Buffer.concat([header, mask, encoded]);
}

beforeAll(async () => {
  seedDir = seedDirs.make("openclaw-egress-websocket-seed-");
  const ca = await ensureSecretEgressProxyCa(seedDir);
  leaf = await generateLocalProxyLeaf({ certDir: seedDir, ca, hostname: "localhost" });
});
afterAll(() => seedDirs.cleanup());

beforeEach(async () => {
  caDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-egress-websocket-"));
  for (const file of ["root-ca.pem", "root-ca-key.pem", "leaf-key.pem"]) {
    fs.copyFileSync(path.join(seedDir, file), path.join(caDir, file));
  }
  auditEvents = [];
  proxy = await startSecretEgressProxyServer({
    caDir,
    onAudit: (event) => auditEvents.push(event),
  });
  observed = [];
  origin = createHttpsServer(leaf, (_request, response) => response.end("ordinary-https"));
  wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  wss.on("connection", (socket, request) => {
    socket.on("error", () => {});
    socket.send("ready");
    socket.on("message", (data, binary) => {
      if (request.url === "/api/websocket") {
        socket.send("auth-received");
      } else {
        socket.send(data, { binary });
      }
    });
  });
  origin.on("connection", track);
  origin.on("upgrade", (request, socket, head) => {
    observed.push({
      authorization: request.headers.authorization,
      url: request.url ?? "",
      proxyAuth: request.headers["proxy-authorization"],
    });
    if (request.url === "/reject") {
      socket.end(
        "HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 6\r\n\r\ndenied",
      );
      return;
    }
    if (request.url === "/reset") {
      socket.destroy();
      return;
    }
    if (request.url === "/unsolicited-extension" || request.url === "/bad-accept") {
      const headers =
        request.url === "/bad-accept"
          ? "Sec-WebSocket-Accept: invalid"
          : "Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\nSec-WebSocket-Extensions: permessage-deflate";
      socket.end(
        `HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n${headers}\r\n\r\n`,
      );
      return;
    }
    if (request.url === "/invalid-upgrade") {
      socket.end(
        "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: other\r\n\r\n",
      );
      return;
    }
    if (request.url === "/pending") {
      if (process.versions.bun) {
        // oxlint-disable-next-line no-warning-comments -- remove after the upstream Bun fix ships.
        // TODO(bun): Remove after https://github.com/oven-sh/bun/pull/42855.
        socket.once("end", () => socket.destroy());
      }
      socket.resume();
      return;
    }
    socket.cork();
    wss.handleUpgrade(request, socket, head, (client) => wss.emit("connection", client, request));
    socket.uncork();
  });
  origin.listen(0, "127.0.0.1");
  await once(origin, "listening");
  const address = origin.address();
  if (!address || typeof address === "string") {
    throw new Error("Origin did not bind");
  }
  port = address.port;
  sentinel = sealSecretSentinel(value, { label: "websocket-test" });
  grant = proxy.registerProcess([{ name: "SERVICE_KEY", sentinel, allowedHosts: ["localhost"] }]);
  proxyEnv = grant.env;
});

afterEach(async () => {
  for (const client of wss.clients) {
    client.terminate();
  }
  for (const socket of sockets) {
    socket.destroy();
  }
  sockets.clear();
  await proxy.stop();
  await promisify(wss.close.bind(wss))();
  await promisify(origin.close.bind(origin))();
  fs.rmSync(caDir, { recursive: true, force: true });
});

describe("secret egress WebSocket forwarding", () => {
  it("closes a pipelined upgrade while a previous HTTP response owns the socket", async () => {
    const endpoint = new URL(proxy.proxyOrigin);
    const socket = track(net.connect(Number(endpoint.port), endpoint.hostname));
    socket.resume();
    await once(socket, "connect");
    const closed = once(socket, "close");
    // No proxy credentials: neither request may reach the origin. Both arrive
    // before the first response finishes, while Node still owns its socket.
    socket.write(
      `GET https://localhost:${port}/ HTTP/1.1\r\nHost: localhost:${port}\r\n\r\n` +
        `GET https://localhost:${port}/socket HTTP/1.1\r\nHost: localhost:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`,
    );
    await closed;
    expect(observed).toEqual([]);
  });

  it("substitutes handshake credentials and preserves bidirectional framed data", async () => {
    const client = await rawUpgrade({ pathname: `/socket?key=${sentinel}` });
    expect(await receive(client, "ready")).toMatch(/^HTTP\/1\.1 101 /);
    expect(observed).toEqual([
      { authorization: `Bearer ${value}`, url: `/socket?key=${value}`, proxyAuth: undefined },
    ]);
    // Frames are opaque, not HTTP bodies: masked/fragmented payloads must not be rewritten.
    const payload = `opaque:${sentinel}`;
    client.socket.write(clientFrame(payload.slice(0, 10), { fin: false }));
    client.socket.write(clientFrame(payload.slice(10), { opcode: 0 }));
    await receiveBytes(client, Buffer.from(payload));
    const binary = Buffer.from([0, 255, 128, 1]);
    client.socket.write(clientFrame(binary, { opcode: 2 }));
    await receiveBytes(client, binary);
    const closePayload = Buffer.alloc(2 + Buffer.byteLength("done"));
    closePayload.writeUInt16BE(1000);
    closePayload.write("done", 2);
    client.socket.write(clientFrame(closePayload, { opcode: 8 }));
    await client.closed;
    expect(Buffer.concat(client.received).includes(closePayload)).toBe(true);
    expect(auditEvents).toEqual([{ kind: "forwarded", host: "localhost", substituted: true }]);
  });

  it("substitutes the first auth message across upgrade head, fragments and ping", async () => {
    const auth = JSON.stringify({ type: "auth", access_token: sentinel });
    const upgrade = once(origin, "upgrade");
    const client = await rawUpgrade({
      pathname: "/api/websocket",
      authField: "access_token",
      head: clientFrame(auth.slice(0, 40), { fin: false }),
    });
    const [request] = await upgrade;
    await receive(client, "ready");
    const peer = [...wss.clients][0]!;
    const messages: string[] = [];
    peer.on("message", (data) => messages.push(data.toString()));
    client.socket.write(clientFrame("ping", { opcode: 9 }));
    await receive(client, "ping");
    const tail = clientFrame(auth.slice(40), { opcode: 0 });
    client.socket.write(tail.subarray(0, 1));
    client.socket.write(Buffer.concat([tail.subarray(1), clientFrame(auth)]));
    await expect.poll(() => messages.length).toBe(2);
    expect(messages).toEqual([JSON.stringify({ type: "auth", access_token: value }), auth]);
    expect(request.headers["openclaw-websocket-auth"]).toBeUndefined();
    expect(request.headers["sec-websocket-extensions"]).toBeUndefined();
    expect(request.headers.authorization).toBeUndefined();
    expect(Buffer.concat(client.received).includes(value)).toBe(false);
    expect(auditEvents).toEqual([
      { kind: "forwarded", host: "localhost", substituted: false },
      { kind: "forwarded", host: "localhost", substituted: true },
    ]);
  });

  it("escapes JSON credentials, remasks an extended-length frame and leaves other fields alone", async () => {
    const secret = 'a"\n\\' + "x".repeat(128);
    const token = sealSecretSentinel(secret, { label: "escaped" });
    proxyEnv = proxy.registerProcess([
      { name: "TOKEN", sentinel: token, allowedHosts: ["localhost"] },
    ]).env;
    const client = await rawUpgrade({
      authField: "token",
      pathname: "/api/websocket",
      forward: true,
    });
    await receive(client, "ready");
    const message = once([...wss.clients][0]!, "message");
    const frame = clientFrame(JSON.stringify({ type: "auth", token, other: token }));
    client.socket.write(frame.subarray(0, 3));
    client.socket.write(frame.subarray(3));
    const [data] = await message;
    expect(JSON.parse(data.toString())).toEqual({ type: "auth", token: secret, other: token });
    expect(JSON.stringify(auditEvents)).not.toContain(token);
  });

  it.each(["unknown", "wrong-host", "revoked"])(
    "does not deliver an auth message for a %s grant",
    async (kind) => {
      if (kind === "unknown") {
        proxyEnv = proxy.registerProcess().env;
      } else if (kind === "wrong-host") {
        proxyEnv = proxy.registerProcess([
          { name: "KEY", sentinel, allowedHosts: ["other.example"] },
        ]).env;
      }
      const client = await rawUpgrade({ authField: "token" });
      await receive(client, "ready");
      const peer = [...wss.clients][0]!;
      const closed = once(peer, "close");
      const messages: unknown[] = [];
      peer.on("message", (data) => messages.push(data));
      client.socket.write(clientFrame('{"token":"', { fin: false }));
      client.socket.write(clientFrame("seen", { opcode: 9 }));
      await receive(client, "seen");
      if (kind === "revoked") {
        grant.revoke();
      } else {
        client.socket.write(clientFrame(sentinel + '"}', { opcode: 0 }));
      }
      await Promise.all([closed, client.closed]);
      expect(messages).toEqual([]);
      if (kind !== "revoked") {
        expect(auditEvents.at(-1)).toEqual({
          kind: "refused",
          host: "localhost",
          substituted: false,
          reason: kind === "unknown" ? "unresolved-sentinel" : "destination-not-allowed",
        });
      }
    },
  );

  it.each([
    ["binary", clientFrame("x", { opcode: 2 })],
    ["continuation", clientFrame("x", { opcode: 0 })],
    ["compressed", Buffer.from([0xc1, 0x80])],
    ["unmasked", Buffer.from([0x81, 0])],
    ["oversize", Buffer.from([0x81, 0xfe, 0x40, 0])],
    ["nonminimal length", Buffer.from([0x81, 0xfe, 0, 1])],
    ["invalid UTF-8", clientFrame(Buffer.from([0xff]))],
    ["invalid JSON", clientFrame("{")],
    ["missing field", clientFrame("{}")],
    ["literal token", clientFrame('{"token":"plain"}')],
    [
      "too many fragments",
      Buffer.concat([
        clientFrame("", { fin: false }),
        ...Array.from({ length: 64 }, () => clientFrame("", { fin: false, opcode: 0 })),
      ]),
    ],
  ] as const)("closes an opted-in connection on %s", async (_name, head) => {
    const client = await rawUpgrade({ authField: "token", head });
    await client.closed;
    expect(auditEvents.at(-1)).toEqual({
      kind: "refused",
      host: "localhost",
      substituted: false,
      reason: "invalid-websocket-auth",
    });
  });

  it("rejects ambiguous field selection before contacting the origin", async () => {
    const client = await rawUpgrade({ authField: "a, b" });
    await client.closed;
    expect(Buffer.concat(client.received).toString()).toMatch(/^HTTP\/1\.1 400 /);
    expect(observed).toEqual([]);
  });

  it.each(["/unsolicited-extension", "/bad-accept"])(
    "rejects %s before releasing buffered credentials",
    async (pathname) => {
      const client = await rawUpgrade({
        authField: "token",
        pathname,
        head: clientFrame(JSON.stringify({ token: sentinel })),
      });
      await client.closed;
      expect(Buffer.concat(client.received).toString()).toMatch(/^HTTP\/1\.1 502 /);
      expect(auditEvents.at(-1)?.kind).toBe("refused");
    },
  );

  it("allows close before authentication without forwarding a queued credential", async () => {
    const client = await rawUpgrade({ authField: "token" });
    await receive(client, "ready");
    const peer = [...wss.clients][0]!;
    const closed = once(peer, "close");
    const messages: unknown[] = [];
    peer.on("message", (data) => messages.push(data));
    client.socket.write(
      Buffer.concat([
        clientFrame(Buffer.from([3, 232]), { opcode: 8 }),
        clientFrame(JSON.stringify({ token: sentinel })),
      ]),
    );
    const [code] = await closed;
    expect(code).toBe(1000);
    expect(messages).toEqual([]);
    expect(auditEvents).toEqual([{ kind: "forwarded", host: "localhost", substituted: false }]);
  });

  it("refuses an unauthenticated forwarded upgrade before WSS origin access", async () => {
    const forwarded = await rawUpgrade({ forward: true, auth: "" });
    await forwarded.closed;
    expect(Buffer.concat(forwarded.received).toString()).toMatch(/^HTTP\/1\.1 407 /);
    expect(observed).toEqual([]);
  });

  it("authenticates and substitutes an absolute-HTTPS forwarded upgrade", async () => {
    const request = await rawUpgrade({ forward: true });
    expect(await receive(request, "ready")).toMatch(/^HTTP\/1\.1 101 /);
    expect(observed).toEqual([
      { authorization: `Bearer ${value}`, url: "/", proxyAuth: undefined },
    ]);
  });

  it.each(["unknown", "wrong-host"])(
    "refuses a %s handshake sentinel without contacting the origin",
    async (kind) => {
      if (kind !== "unknown") {
        proxyEnv = proxy.registerProcess([
          {
            name: "SERVICE_KEY",
            sentinel,
            allowedHosts: ["other.example"],
          },
        ]).env;
      }
      const credential =
        kind === "unknown"
          ? sealSecretSentinel("other-secret", { label: "unregistered" })
          : sentinel;
      const request = await rawUpgrade({ credential });
      await request.closed;
      expect(Buffer.concat(request.received).toString()).toMatch(/^HTTP\/1\.1 502 /);
      expect(observed).toEqual([]);
    },
  );

  it("preserves an upstream non-upgrade HTTP rejection", async () => {
    const request = await rawUpgrade({ pathname: "/reject" });
    await request.closed;
    expect(Buffer.concat(request.received).toString()).toMatch(/^HTTP\/1\.1 401 [\s\S]*denied$/);
    expect(observed).toEqual([
      { authorization: `Bearer ${value}`, url: "/reject", proxyAuth: undefined },
    ]);
    expect(auditEvents).toEqual([{ kind: "forwarded", host: "localhost", substituted: true }]);
  });

  it("audits a forwarded handshake and refusal when the upstream returns an invalid upgrade", async () => {
    const request = await rawUpgrade({ pathname: "/invalid-upgrade" });
    await request.closed;
    expect(Buffer.concat(request.received).toString()).toMatch(/^HTTP\/1\.1 502 /);
    expect(observed).toEqual([
      { authorization: `Bearer ${value}`, url: "/invalid-upgrade", proxyAuth: undefined },
    ]);
    expect(auditEvents).toEqual([
      { kind: "forwarded", host: "localhost", substituted: true },
      { kind: "refused", host: "localhost", substituted: true, reason: "upstream-error" },
    ]);
  });

  it("returns a bounded HTTP failure when the upstream resets during upgrade", async () => {
    const request = await rawUpgrade({ pathname: "/reset" });
    await request.closed;
    expect(Buffer.concat(request.received).toString()).toMatch(/^HTTP\/1\.1 502 /);
  });

  it("rejects an upgrade target outside the configured traffic allowlist", async () => {
    await proxy.stop();
    proxy = await startSecretEgressProxyServer({
      caDir,
      allowedHosts: ["localhost"],
      onAudit: () => {},
    });
    proxyEnv = proxy.registerProcess().env;
    const request = await rawUpgrade({
      pathname: "https://other.example/socket",
      forward: true,
    });
    await request.closed;
    expect(Buffer.concat(request.received).toString()).toMatch(/^HTTP\/1\.1 403 /);
    expect(observed).toEqual([]);
  });

  it("does not open an opaque tunnel for a non-WebSocket upgrade", async () => {
    const request = await rawUpgrade({ upgrade: "another-protocol" });
    await request.closed;
    expect(Buffer.concat(request.received).toString()).toMatch(/^HTTP\/1\.1 400 /);
    expect(observed).toEqual([]);
  });

  it.each(["revocation", "client disconnect"])("aborts a pending upgrade on %s", async (action) => {
    const arrived = once(origin, "upgrade");
    const request = await rawUpgrade({ pathname: "/pending" });
    const [, originSocket] = await arrived;
    const originClosed = new Promise<void>((resolve) => {
      originSocket.once("close", resolve);
    });
    if (action === "revocation") {
      grant.revoke();
    } else {
      request.socket.write(clientFrame("early-frame"));
      request.socket.end();
    }
    await Promise.all([request.closed, originClosed]);
    expect(Buffer.concat(request.received)).toHaveLength(0);
  });

  it("forwards both head buffers without dropping the first WebSocket frames", async () => {
    const request = await rawUpgrade({ head: clientFrame("first-frame") });
    expect(await receive(request, "first-frame")).toMatch(/^HTTP\/1\.1 101 [\s\S]*ready/);
  });

  it("closes both ends of an established WebSocket when its process grant is revoked", async () => {
    const client = await rawUpgrade();
    await receive(client, "ready");
    const originClient = [...wss.clients][0]!;
    const originClosed = once(originClient, "close");
    grant.revoke();
    await Promise.all([originClosed, client.closed]);
    expect((await connectTunnel()).status).toBe(407);
  });
});
