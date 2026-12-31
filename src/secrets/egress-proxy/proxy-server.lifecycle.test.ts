import { execFileSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import * as http from "node:http";
import { request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import * as https from "node:https";
import { createServer as createHttpsServer, type Server } from "node:https";
import net, { type Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { runNodeScript } from "../../../test/helpers/run-node-script.js";
import { createTempDirTracker } from "../../../test/helpers/temp-dir.js";
import * as proxyCa from "../../proxy-capture/ca.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { mintSecretSentinel } from "../sentinel.js";
import {
  startSecretEgressProxyServer,
  type SecretEgressProcessGrant,
  type SecretEgressProxyHandle,
} from "./proxy-server.js";

vi.mock("node:https", { spy: true });
vi.mock("node:http", async (importOriginal) => ({ ...(await importOriginal<typeof http>()) }));

const value = "synthetic-lifecycle-credential";
const seedDirs = createTempDirTracker();
let seedDir: string;
let originLeaf: Awaited<ReturnType<typeof proxyCa.generateLocalProxyLeaf>>;
let caDir: string;
let proxy: SecretEgressProxyHandle;
let origin: Server;
let originPort: number;
let sentinel: string;
let grant: SecretEgressProcessGrant;
let observed: Array<{ authorization: string | undefined; body: string }>;
let auditEvents: Array<{ kind: string; reason?: string }>;
let incoming: Map<string, IncomingMessage>;
let responses: Map<string, ServerResponse>;
let bodyReceived: Set<string>;
const sockets = new Set<Socket>();

function trackSocket<T extends Socket>(socket: T): T {
  sockets.add(socket);
  socket.once("close", () => sockets.delete(socket));
  socket.on("error", () => {});
  return socket;
}

function connectTunnel(env = grant.env): Promise<{ status: number; socket?: Socket }> {
  const url = new URL(env.HTTPS_PROXY!);
  return new Promise((resolve) => {
    const request = httpRequest({
      hostname: url.hostname,
      port: url.port,
      method: "CONNECT",
      agent: false,
      path: `localhost:${originPort}`,
      headers: {
        "Proxy-Authorization": `Basic ${Buffer.from(`openclaw:${url.password}`).toString("base64")}`,
      },
    });
    request.once("socket", trackSocket);
    request.once("connect", (response, socket) => {
      resolve({ status: response.statusCode ?? 0, socket: trackSocket(socket) });
    });
    request.once("error", () => resolve({ status: 0 }));
    request.end();
  });
}

async function openTlsTunnel(env = grant.env): Promise<tls.TLSSocket> {
  const connected = await connectTunnel(env);
  expect(connected.status).toBe(200);
  const socket = trackSocket(
    tls.connect({
      socket: connected.socket,
      servername: "localhost",
      ca: fs.readFileSync(proxy.caCertPath),
    }),
  );
  await once(socket, "secureConnect");
  socket.resume();
  return socket;
}

function onClose(socket: Socket | IncomingMessage | ServerResponse): Promise<void> {
  return new Promise((resolve) => {
    socket.once("close", () => resolve());
  });
}

async function sendCredential(socket: tls.TLSSocket, body?: string): Promise<void> {
  const closed = onClose(socket);
  socket.write(
    `${body === undefined ? "GET" : "POST"} / HTTP/1.1\r\nHost: localhost:${originPort}\r\nConnection: close\r\nAuthorization: Bearer ${sentinel}\r\n${body === undefined ? "" : `Content-Length: ${Buffer.byteLength(body)}\r\n`}\r\n${body ?? ""}`,
  );
  await closed;
}

function writeUpload(
  socket: tls.TLSSocket,
  length: number,
  headers: Record<string, string> = {},
  body = "",
): void {
  const lines = Object.entries({
    Host: `localhost:${originPort}`,
    ...headers,
    "Content-Length": String(length),
  })
    .map(([name, headerValue]) => `${name}: ${headerValue}\r\n`)
    .join("");
  socket.write(`POST / HTTP/1.1\r\n${lines}\r\n${body}`);
}

function register(): SecretEgressProcessGrant {
  return proxy.registerProcess([
    { name: "SERVICE_API_KEY", sentinel, allowedHosts: ["localhost"] },
  ]);
}

beforeAll(async () => {
  seedDir = seedDirs.make("openclaw-egress-lifecycle-seed-");
  const ca = await proxyCa.ensureSecretEgressProxyCa(seedDir);
  originLeaf = await proxyCa.generateLocalProxyLeaf({
    certDir: seedDir,
    ca,
    hostname: "localhost",
  });
});

afterAll(() => seedDirs.cleanup());

beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubEnv("OPENCLAW_SECRET_SENTINELS", undefined);
  observed = [];
  auditEvents = [];
  incoming = new Map();
  responses = new Map();
  bodyReceived = new Set();
  const { createServer } = await vi.importActual<typeof http>("node:http");
  vi.spyOn(http, "createServer").mockImplementation((options, listener) =>
    createServer(options, listener).on("request", (request, response) => {
      const proof = request.headers["x-upload-proof"];
      if (typeof proof === "string" && !incoming.has(proof)) {
        incoming.set(proof, request);
        responses.set(proof, response);
        request.once("data", () => bodyReceived.add(proof));
      }
    }),
  );
  caDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-egress-lifecycle-"));
  for (const file of ["root-ca.pem", "root-ca-key.pem", "leaf-key.pem"]) {
    fs.copyFileSync(path.join(seedDir, file), path.join(caDir, file));
  }
  proxy = await startSecretEgressProxyServer({
    caDir,
    onAudit: (event) => auditEvents.push(event),
  });
  const leaf = { cert: Buffer.from(originLeaf.cert), key: Buffer.from(originLeaf.key) };
  origin = createHttpsServer(leaf, (request, response) => {
    const record = { authorization: request.headers.authorization, body: "" };
    observed.push(record);
    request.on("error", () => {});
    request.on("data", (chunk: Buffer) => {
      record.body += chunk.toString();
    });
    request.once("end", () => {
      response.writeHead(200, { Connection: "close", "Content-Length": 2 });
      response.end("ok");
    });
  });
  origin.on("connection", trackSocket);
  origin.listen(0, "127.0.0.1");
  await once(origin, "listening");
  const address = origin.address();
  if (!address || typeof address === "string") {
    throw new Error("Origin did not bind");
  }
  originPort = address.port;
  sentinel = mintSecretSentinel(value, { label: "egress-lifecycle" });
  grant = register();
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const socket of sockets) {
    socket.destroy();
  }
  sockets.clear();
  await proxy?.stop();
  if (origin) {
    await promisify(origin.close.bind(origin))();
  }
  fs.rmSync(caDir, { recursive: true, force: true });
});

describe("secret egress registration lifecycle", () => {
  it.each([false, true])(
    "exports public trust with --use-openssl-ca (extra CA: %s)",
    async (extraCa) => {
      const leafPath = path.join(caDir, "inherited-leaf.pem");
      fs.writeFileSync(leafPath, originLeaf.cert);
      const workerUrl = new URL("./proxy-server.ts", import.meta.url);
      const result = await runNodeScript(
        (workerArgv) => [
          "--use-openssl-ca",
          ...workerArgv(workerUrl).slice(0, -1),
          "--input-type=module",
          "--eval",
          String.raw`
          import assert from "node:assert/strict";
          import { execFileSync } from "node:child_process";
          import { X509Certificate } from "node:crypto";
          import fs from "node:fs";
          import path from "node:path";
          import { getCACertificates, rootCertificates, setDefaultCACertificates } from "node:tls";
          import { startSecretEgressProxyServer } from ${JSON.stringify(workerUrl.href)};
          const publicRoot = rootCertificates.find((pem) =>
            new X509Certificate(pem).subject.includes("CN=ISRG Root X1"));
          assert.ok(publicRoot);
          const rewrapped = [
            "-----BEGIN CERTIFICATE-----",
            new X509Certificate(publicRoot).raw.toString("base64").match(/.{1,72}/gu).join("\n"),
            "-----END CERTIFICATE-----",
            "",
          ].join("\n");
          assert.notEqual(rewrapped, publicRoot);
          setDefaultCACertificates([...getCACertificates("default"), rewrapped]);
          const caDir = fs.mkdtempSync(${JSON.stringify(path.join(caDir, "startup-"))});
          const proxy = await startSecretEgressProxyServer({ caDir, onAudit() {} });
          try {
            const grant = proxy.registerProcess();
            const bundle = fs.readFileSync(grant.env.SSL_CERT_FILE, "utf8");
            const fingerprints = bundle.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/gu)
              .map((pem) => new X509Certificate(pem).fingerprint256);
            assert.equal(new Set(fingerprints).size, fingerprints.length);
            assert.ok(fingerprints.includes(new X509Certificate(publicRoot).fingerprint256));
            assert.equal(fingerprints[0], new X509Certificate(fs.readFileSync(proxy.caCertPath)).fingerprint256);
            assert.ok(!fingerprints.includes("86:A1:EC:BA:08:9C:4A:8D:3B:BE:27:34:C6:12:BA:34:1D:81:3E:04:3C:F9:E8:A8:62:CD:5C:57:A3:6B:BE:6B"));
            const publicRootPath = path.join(caDir, "public-root.pem");
            fs.writeFileSync(publicRootPath, publicRoot);
            for (const certificate of [
              publicRootPath,
              ...(process.env.NODE_EXTRA_CA_CERTS ? [${JSON.stringify(leafPath)}] : []),
            ]) {
              execFileSync("openssl", ["verify", "-trusted", grant.env.SSL_CERT_FILE, certificate]);
            }
          } finally {
            await proxy.stop();
            fs.rmSync(caDir, { recursive: true, force: true });
          }
        `,
        ],
        {
          ...process.env,
          NODE_OPTIONS: undefined,
          NODE_USE_SYSTEM_CA: undefined,
          NODE_EXTRA_CA_CERTS: extraCa ? proxy.caCertPath : undefined,
        },
        undefined,
      );
      expect(result.error, result.stderr).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
    },
  );

  it("retains effective CA trust when forwarding through another protected proxy", async () => {
    const parentProxy = proxy;
    const defaultCAs = tls.getCACertificates("default");
    const nestedCaDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-nested-egress-"));
    tls.setDefaultCACertificates([...defaultCAs, fs.readFileSync(proxy.caCertPath, "utf8")]);
    try {
      vi.stubEnv("HTTPS_PROXY", grant.env.HTTPS_PROXY);
      vi.stubEnv("NO_PROXY", undefined);
      vi.stubEnv("no_proxy", undefined);
      proxy = await startSecretEgressProxyServer({
        caDir: nestedCaDir,
        onAudit: (event) => auditEvents.push(event),
      });
      grant = register();
      await sendCredential(await openTlsTunnel());
      expect(observed).toEqual([{ authorization: `Bearer ${value}`, body: "" }]);

      const denied = proxy.registerProcess([
        { name: "SERVICE_API_KEY", sentinel, allowedHosts: ["other.example"] },
      ]);
      await sendCredential(await openTlsTunnel(denied.env));
      expect(observed).toHaveLength(1);
      expect(auditEvents).toContainEqual(
        expect.objectContaining({ kind: "refused", reason: "destination-not-allowed" }),
      );
    } finally {
      if (proxy !== parentProxy) {
        await proxy.stop();
      }
      proxy = parentProxy;
      tls.setDefaultCACertificates(defaultCAs);
      fs.rmSync(nestedCaDir, { recursive: true, force: true });
    }
  });

  it("forwards successive credential requests through one keep-alive CONNECT tunnel", async () => {
    origin.removeAllListeners("request");
    origin.on("request", (request, response) => {
      observed.push({ authorization: request.headers.authorization, body: "" });
      request.resume();
      request.once("end", () => response.end("ok"));
    });
    const socket = await openTlsTunnel();
    const closed = onClose(socket);
    for (const connection of ["keep-alive", "close"]) {
      const replied = createDeferredCore();
      let reply = "";
      const readReply = (chunk: Buffer) => {
        reply += chunk.toString();
        if (reply.endsWith("\r\n\r\nok")) {
          replied.resolve();
        }
      };
      socket.on("data", readReply);
      socket.write(
        `GET / HTTP/1.1\r\nHost: localhost:${originPort}\r\nConnection: ${connection}\r\nAuthorization: Bearer ${sentinel}\r\n\r\n`,
      );
      await replied.promise;
      socket.off("data", readReply);
      expect(reply).toContain("HTTP/1.1 200 OK\r\n");
    }
    await closed;
    expect(observed).toEqual([
      { authorization: `Bearer ${value}`, body: "" },
      { authorization: `Bearer ${value}`, body: "" },
    ]);
  });

  it.each(["keep-alive", "close"])(
    "rejects queued credentials after shared revocation before socket assignment (%s)",
    async (connection) => {
      const authority = new Int32Array(new SharedArrayBuffer(4));
      grant = proxy.registerProcess(
        [{ name: "SERVICE_API_KEY", sentinel, allowedHosts: ["localhost"] }],
        () => Atomics.load(authority, 0) === 0,
      );
      const queued = createDeferredCore<{ request: http.ClientRequest; agent: https.Agent }>();
      const { request: requestUpstream } = await vi.importActual<typeof https>("node:https");
      vi.mocked(https.request).mockImplementation((...args) => {
        const agent = (args[0] as https.RequestOptions).agent;
        if (!(agent instanceof https.Agent)) {
          throw new Error("Expected the grant's HTTPS agent");
        }
        agent.maxSockets = 1;
        agent.maxTotalSockets = 1;
        const request = requestUpstream(...args);
        if (request.path === "/queued") {
          queued.resolve({ request, agent });
        }
        return request;
      });
      const held = createDeferredCore<ServerResponse>();
      const paths: string[] = [];
      origin.removeAllListeners("request");
      origin.on("request", (request, response) => {
        paths.push(request.url!);
        expect(request.headers.authorization).toBe(`Bearer ${value}`);
        request.resume();
        request.once("end", () => {
          if (request.url === "/held") {
            held.resolve(response);
          } else {
            response.end("ok");
          }
        });
      });
      const first = await openTlsTunnel();
      first.write(
        `GET /held HTTP/1.1\r\nHost: localhost:${originPort}\r\nConnection: ${connection}\r\nAuthorization: Bearer ${sentinel}\r\nContent-Length: 0\r\n\r\n`,
      );
      const heldResponse = await held.promise;
      const second = await openTlsTunnel();
      second.write(
        `GET /queued HTTP/1.1\r\nHost: localhost:${originPort}\r\nAuthorization: Bearer ${sentinel}\r\nContent-Length: 0\r\n\r\n`,
      );
      const { request: pending, agent } = await queued.promise;
      expect(pending.socket).toBeNull();
      expect(pending.writableEnded).toBe(true);
      const pendingClosed = new Promise<void>((resolve) => {
        pending.once("close", resolve);
      });
      const secondClosed = onClose(second);
      expect(Object.values(agent.requests).flat()).toContain(pending);
      agent.prependOnceListener("free", () => Atomics.store(authority, 0, 1));
      heldResponse.end("ok");
      await pendingClosed;
      expect(paths).toEqual(["/held"]);
      await secondClosed;
      await sendCredential(await openTlsTunnel(register().env));
      expect(paths).toEqual(["/held", "/"]);
    },
  );

  it("reuses upstream TLS only within a live grant and releases idle connections on revocation", async () => {
    const peers: Socket[] = [];
    origin.removeAllListeners("request");
    origin.on("request", (request, response) => {
      peers.push(request.socket);
      expect(request.headers.authorization).toBe(`Bearer ${value}`);
      expect(request.headers["proxy-authorization"]).toBeUndefined();
      request.resume();
      response.writeHead(200, { "Content-Length": 2 });
      response.end("ok");
    });
    const send = async (processGrant: SecretEgressProcessGrant, connection = "keep-alive") => {
      const url = new URL(processGrant.env.HTTPS_PROXY!);
      return new Promise<void>((resolve, reject) => {
        const request = httpRequest(
          {
            hostname: url.hostname,
            port: url.port,
            path: `https://localhost:${originPort}/`,
            agent: false,
            headers: {
              Connection: connection,
              Authorization: `Bearer ${sentinel}`,
              "Proxy-Authorization": `Basic ${Buffer.from(`openclaw:${url.password}`).toString("base64")}`,
            },
          },
          (response) => {
            let body = "";
            response.on("data", (chunk: Buffer) => (body += chunk.toString()));
            response.once("end", () => {
              expect(response.statusCode).toBe(200);
              expect(body).toBe("ok");
              resolve();
            });
          },
        );
        request.once("error", reject);
        request.end();
      });
    };
    const connect = vi.spyOn(tls, "connect");
    const sibling = register();
    await send(grant);
    await send(grant);
    await send(sibling);
    expect(peers[1]).toBe(peers[0]);
    expect(peers[2]).not.toBe(peers[0]);
    const revokedPeerClosed = onClose(peers[0]!);
    grant.revoke();
    await revokedPeerClosed;
    await send(sibling);
    expect(peers[3]).toBe(peers[2]);
    const siblingPeerClosed = onClose(peers[2]!);
    await send(sibling, "close");
    await siblingPeerClosed;
    await send(sibling);
    expect(peers[5]).not.toBe(peers[2]);
    const tlsOptions = connect.mock.calls.map(([options]) => options as tls.ConnectionOptions);
    expect(tlsOptions).toHaveLength(3);
    expect(tlsOptions[0]?.secureContext).toBeDefined();
    for (const option of tlsOptions) {
      expect(option.secureContext).toBe(tlsOptions[0]?.secureContext);
      expect(option.ca).toBeUndefined();
      expect(option.key).toBeUndefined();
      expect(option.cert).toBeUndefined();
    }
    for (const [options] of vi.mocked(https.request).mock.calls) {
      const agent = (options as https.RequestOptions).agent;
      expect(agent).toBeInstanceOf(https.Agent);
      if (agent instanceof https.Agent) {
        expect(JSON.stringify(agent.options)).not.toContain(value);
        expect(agent.options).not.toHaveProperty("headers");
      }
    }
    const stoppedPeerClosed = onClose(peers[5]!);
    await proxy.stop();
    await stoppedPeerClosed;
  });

  it("keeps an in-flight URL credential bound to its process snapshot", async () => {
    const allowedHosts = ["localhost"];
    const bindings = [{ name: "SERVICE_API_KEY", sentinel, allowedHosts }];
    grant = proxy.registerProcess(bindings);
    const socket = await openTlsTunnel();
    const received: Buffer[] = [];
    socket.on("data", (chunk: Buffer) => received.push(chunk));
    const closed = onClose(socket);
    socket.write(
      `POST /?token=${sentinel} HTTP/1.1\r\nHost: localhost:${originPort}\r\nConnection: close\r\nX-Upload-Proof: snapshot\r\nContent-Length: 7\r\n\r\nprefix`,
    );
    await vi.waitFor(() => expect(bodyReceived.has("snapshot")).toBe(true));
    allowedHosts.length = 0;
    bindings.length = 0;
    const sibling = proxy.registerProcess();
    socket.write("!");
    await closed;
    expect(observed).toEqual([
      {
        authorization: undefined,
        body: "prefix!",
      },
    ]);
    expect(Buffer.concat(received).toString()).toContain("200");
    await sendCredential(await openTlsTunnel(sibling.env));
    expect(observed).toHaveLength(1);
    expect(auditEvents.at(-1)).toMatchObject({
      kind: "refused",
      reason: "unresolved-sentinel",
    });
  });

  it("hardening: bounds aggregate reservations without blocking mixed small uploads", async () => {
    const held = await openTlsTunnel();
    writeUpload(held, 104857600, { "X-Upload-Proof": "large" }, "x");
    await vi.waitFor(() => expect(bodyReceived.has("large")).toBe(true));
    const rejected = await openTlsTunnel(register().env);
    const received: Buffer[] = [];
    rejected.on("data", (chunk: Buffer) => received.push(chunk));
    writeUpload(rejected, 41943040, {}, "x");
    await vi.waitFor(() => expect(Buffer.concat(received).toString()).toContain("503"));
    const small = await Promise.all(Array.from({ length: 8 }, () => openTlsTunnel()));
    await Promise.all(small.map((socket) => sendCredential(socket, "ok")));
    expect(observed).toHaveLength(8);
    const closed = onClose(held);
    held.destroy();
    await closed;
  });

  it("hardening: expires an incomplete CONNECT upload even without a listening TLS server", async () => {
    const socket = await openTlsTunnel();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const closed = onClose(socket);
    writeUpload(socket, 104857600, { "X-Upload-Proof": "deadline" }, "x");
    await vi.waitFor(() => expect(bodyReceived.has("deadline")).toBe(true));
    await vi.advanceTimersByTimeAsync(300_000);
    vi.useRealTimers();
    await vi.waitFor(() => expect(socket.destroyed).toBe(true));
    await closed;
    expect(observed).toEqual([]);
    expect(auditEvents.some((event) => event.kind === "forwarded")).toBe(false);
    await sendCredential(await openTlsTunnel());
    expect(observed).toHaveLength(1);
  });

  it("keeps sentinel-bound traffic policy local to each process under lockdown", async () => {
    await proxy.stop();
    proxy = await startSecretEgressProxyServer({
      caDir,
      allowedHosts: [],
      onAudit: (event) => auditEvents.push(event),
    });
    grant = register();
    const socket = await openTlsTunnel();
    const closed = onClose(socket);
    const received: Buffer[] = [];
    socket.on("data", (chunk: Buffer) => received.push(chunk));
    writeUpload(socket, 2, { Connection: "close", "X-Upload-Proof": "policy" }, "a");
    await vi.waitFor(() => expect(bodyReceived.has("policy")).toBe(true));
    const sibling = proxy.registerProcess();
    socket.write("b");
    await closed;
    expect(Buffer.concat(received).toString()).toContain("200");
    expect(observed).toHaveLength(1);
    const siblingConnection = await connectTunnel(sibling.env);
    expect(siblingConnection.status).toBe(403);
    siblingConnection.socket?.destroy();
  });

  it("hardening: bounds tiny-request count and releases all aborted reservations", async () => {
    const held = await Promise.all(Array.from({ length: 65 }, () => openTlsTunnel()));
    for (const [index, socket] of held.entries()) {
      writeUpload(socket, 2, { "X-Upload-Proof": `count-${index}` }, "x");
    }
    await vi.waitFor(() => expect(bodyReceived.size).toBe(65));
    expect([...responses.values()].filter((response) => response.statusCode === 503)).toHaveLength(
      1,
    );
    expect([...responses.values()].filter((response) => !response.headersSent)).toHaveLength(64);
    const closed = held.filter((socket) => !socket.destroyed).map((socket) => onClose(socket));
    for (const socket of held) {
      socket.destroy();
    }
    await Promise.all(closed);
    await vi.waitFor(() =>
      expect([...incoming.values()].every((request) => request.destroyed)).toBe(true),
    );
    const next = await openTlsTunnel();
    writeUpload(next, 104857600, { "X-Upload-Proof": "count-reused" }, "x");
    await vi.waitFor(() => expect(bodyReceived.has("count-reused")).toBe(true));
    expect(responses.get("count-reused")?.headersSent).toBe(false);
  });

  it("hardening: waits for actual upstream send and expires a stalled TLS handshake", async () => {
    const peers = new Set<Socket>();
    const stalled = net.createServer((socket) => {
      trackSocket(socket);
      peers.add(socket);
      socket.once("close", () => peers.delete(socket));
    });
    stalled.listen(0, "127.0.0.1");
    await once(stalled, "listening");
    const address = stalled.address();
    if (!address || typeof address === "string") {
      throw new Error("No stalled origin port");
    }
    const previousPort = originPort;
    originPort = address.port;
    try {
      const socket = await openTlsTunnel();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const connected = once(stalled, "connection");
      const received: Buffer[] = [];
      socket.on("data", (chunk: Buffer) => received.push(chunk));
      writeUpload(socket, 5, { Connection: "close" }, "hello");
      const [peer] = await connected;
      expect(auditEvents).toEqual([]);
      await vi.advanceTimersByTimeAsync(300_000);
      vi.useRealTimers();
      await vi.waitFor(() => expect(socket.destroyed).toBe(true));
      expect(Buffer.concat(received).toString()).toContain("504");
      expect(auditEvents).toEqual([
        { kind: "refused", host: "localhost", substituted: false, reason: "request-timeout" },
      ]);
      peer.destroy();
    } finally {
      vi.useRealTimers();
      originPort = previousPort;
      for (const peer of peers) {
        peer.destroy();
      }
      await promisify(stalled.close.bind(stalled))();
    }
    await sendCredential(await openTlsTunnel());
    expect(observed).toHaveLength(1);
  });

  it("hardening: forwards the exact 100 MiB cap under backpressure with byte identity", async () => {
    origin.removeAllListeners("request");
    const expectedHash = createHash("sha256");
    const arrived = createDeferredCore<{
      bytes: number;
      hash: string;
      contentLength?: string;
      encoding?: string;
    }>();
    origin.on("request", (request, response) => {
      const hash = createHash("sha256");
      let bytes = 0;
      request.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        hash.update(chunk);
      });
      request.once("end", () => {
        arrived.resolve({
          bytes,
          hash: hash.digest("hex"),
          contentLength: request.headers["content-length"],
          encoding: request.headers["transfer-encoding"],
        });
        response.writeHead(200, { Connection: "close", "Content-Length": 2 });
        response.end("ok");
      });
    });
    const socket = await openTlsTunnel();
    const closed = onClose(socket);
    writeUpload(socket, 104857600, { Connection: "close" });
    const chunk = Buffer.alloc(64 * 1024, 165);
    for (let i = 0; i < 1600; i++) {
      expectedHash.update(chunk);
      if (!socket.write(chunk)) {
        await once(socket, "drain");
      }
    }
    await closed;
    expect(await arrived.promise).toEqual({
      bytes: 104857600,
      hash: expectedHash.digest("hex"),
      contentLength: "104857600",
      encoding: undefined,
    });
    const next = await openTlsTunnel();
    writeUpload(next, 104857600, { "X-Upload-Proof": "cap-reused" }, "x");
    await vi.waitFor(() => expect(bodyReceived.has("cap-reused")).toBe(true));
    expect(responses.get("cap-reused")?.headersSent).toBe(false);
  });

  it("keeps the process CA trusted beyond the first day", () => {
    const cert = new X509Certificate(fs.readFileSync(proxy.caCertPath));
    const afterOneDay = Math.floor(cert.validFromDate.getTime() / 1000) + 25 * 60 * 60;
    expect(() =>
      execFileSync(
        "openssl",
        ["verify", "-CAfile", proxy.caCertPath, "-attime", String(afterOneDay), proxy.caCertPath],
        { stdio: "pipe" },
      ),
    ).not.toThrow();
  });

  it("renews cached leaves without replacing client trust or established connections", async () => {
    const issued: X509Certificate[] = [];
    const issueLeaf = proxyCa.generateLocalProxyLeaf;
    vi.spyOn(proxyCa, "generateLocalProxyLeaf").mockImplementation(async (params) => {
      const leaf = await issueLeaf(params);
      issued.push(new X509Certificate(leaf.cert));
      return leaf;
    });
    const existing = await openTlsTunnel();
    const previous = issued[0]!;
    const trustedCa = fs.readFileSync(proxy.caCertPath);
    vi.spyOn(Date, "now").mockReturnValue(previous.validToDate.getTime() - 30 * 60_000);
    const renewed = await Promise.all([openTlsTunnel(), openTlsTunnel(register().env)]);
    for (const socket of renewed) {
      await sendCredential(socket);
    }
    expect(fs.readFileSync(proxy.caCertPath)).toEqual(trustedCa);
    await sendCredential(existing);
    expect(observed).toHaveLength(3);
    expect(issued.length).toBe(2);
    expect(issued[1]!.fingerprint256).not.toBe(previous.fingerprint256);
    expect(issued[1]!.checkIssued(new X509Certificate(trustedCa))).toBe(true);
  });
  it("recovers failed certificate renewal on the next request", async () => {
    const existing = await openTlsTunnel();
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 23.5 * 60 * 60_000);
    vi.spyOn(proxyCa, "generateLocalProxyLeaf").mockRejectedValueOnce(
      new Error("synthetic-private-openssl-output"),
    );
    expect((await connectTunnel()).status).toBe(502);
    const failed = proxy.getCertificateStatus();
    expect(failed.state).toBe("degraded");
    expect(failed.failedCertificates).toBe(1);
    expect(failed.message).toContain("retry the request");
    expect(JSON.stringify(failed)).not.toContain("synthetic-private-openssl-output");
    await sendCredential(existing);
    await sendCredential(await openTlsTunnel());
    expect(proxy.getCertificateStatus().state).toBe("ready");
    expect(proxy.getCertificateStatus().failedCertificates).toBe(0);
    expect(observed.length).toBe(2);
  });

  it("reports root expiry without minting leaves or replacing the trust bundle", async () => {
    const trust = fs.readFileSync(grant.env.NODE_EXTRA_CA_CERTS!);
    const validity = new X509Certificate(fs.readFileSync(proxy.caCertPath));
    const clock = vi.spyOn(Date, "now");
    clock.mockReturnValue(validity.validToDate.getTime() - 60_000);
    expect(proxy.getCertificateStatus().message).toContain("expires within seven days");
    clock.mockReturnValue(validity.validToDate.getTime());
    const generateLeaf = vi.spyOn(proxyCa, "generateLocalProxyLeaf");
    expect((await connectTunnel()).status).toBe(502);
    expect(proxy.getCertificateStatus().message).toContain("restart the Gateway");
    expect(generateLeaf).not.toHaveBeenCalled();
    expect(fs.readFileSync(grant.env.NODE_EXTRA_CA_CERTS!)).toEqual(trust);
    clock.mockRestore();
    await sendCredential(await openTlsTunnel());
    expect(proxy.getCertificateStatus().state).toBe("ready");
  });

  it.each(["new process", "stop"] as const)(
    "%s closes established TLS before its first credential request",
    async (action) => {
      const oldConnection = await openTlsTunnel();
      const siblingEnv = register().env;
      const siblingConnection = await openTlsTunnel(siblingEnv);
      let stopped: Promise<void> | undefined;
      if (action === "stop") {
        stopped = proxy.stop();
      } else {
        grant.revoke();
      }
      if (action === "new process") {
        grant = register();
      }
      await sendCredential(oldConnection);
      expect(observed).toEqual([]);
      if (stopped) {
        await stopped;
        expect(() => register()).toThrow();
        return;
      }
      await sendCredential(siblingConnection);
      expect(observed).toEqual([{ authorization: `Bearer ${value}`, body: "" }]);
      if (action === "new process") {
        await sendCredential(await openTlsTunnel());
        expect(observed).toHaveLength(2);
      }
    },
  );

  it("streams oversized declared lengths without buffering and revokes between chunks", async () => {
    const socket = await openTlsTunnel();
    const firstChunk = createDeferredCore<IncomingMessage>();
    origin.once("request", (request) => request.once("data", () => firstChunk.resolve(request)));
    writeUpload(socket, Number.MAX_SAFE_INTEGER, { Connection: "close" });
    const prefix = "safe-prefix".repeat(100);
    const split = Math.floor(sentinel.length / 2);
    socket.write(prefix + sentinel.slice(0, split));
    const upstreamRequest = await firstChunk.promise;
    expect(upstreamRequest.headers["content-length"]).toBeUndefined();
    expect(upstreamRequest.headers["transfer-encoding"]).toBe("chunked");
    const upstreamClosed = onClose(upstreamRequest);
    const clientClosed = onClose(socket);
    grant.revoke();
    socket.write(sentinel.slice(split));
    await Promise.all([upstreamClosed, clientClosed]);
    expect(observed).toEqual([{ authorization: undefined, body: prefix }]);
    await sendCredential(await openTlsTunnel(register().env));
    expect(observed.at(-1)?.authorization).toBe(`Bearer ${value}`);
  });

  it.each(["new process", "stop", "disconnect", "short body"] as const)(
    "%s discards an incomplete fixed-length upload and releases its reservation",
    async (action) => {
      const socket = await openTlsTunnel();
      const clientClosed = onClose(socket);
      const upstream = vi.spyOn(https, "request").mockClear();
      const prefix = "safe-prefix".repeat(100) + sentinel.slice(0, Math.floor(sentinel.length / 2));
      writeUpload(socket, 104857600, { Connection: "close", "X-Upload-Proof": "cleanup" }, prefix);
      await vi.waitFor(() => expect(bodyReceived.has("cleanup")).toBe(true));
      expect(upstream).not.toHaveBeenCalled();
      expect(auditEvents).toEqual([]);
      expect(responses.get("cleanup")?.headersSent).toBe(false);
      const serverClosed = onClose(responses.get("cleanup")!);
      let stopped: Promise<void> | undefined;
      if (action === "disconnect") {
        socket.destroy();
      } else if (action === "short body") {
        socket.end();
      } else if (action === "stop") {
        stopped = proxy.stop();
      } else {
        grant.revoke();
        if (action === "new process") {
          grant = register();
        }
      }
      await Promise.all([clientClosed, serverClosed, stopped]);
      expect(observed).toEqual([]);
      if (action !== "stop") {
        const next = await openTlsTunnel(register().env);
        writeUpload(next, 104857600, { "X-Upload-Proof": "reused" }, "x");
        await vi.waitFor(() => expect(bodyReceived.has("reused")).toBe(true));
        expect(responses.get("reused")?.headersSent).toBe(false);
        next.destroy();
        await sendCredential(await openTlsTunnel(register().env));
        expect(observed).toHaveLength(1);
      }
    },
  );

  it.each(["stop", "new process"] as const)(
    "%s fences CONNECT while certificate renewal is pending",
    async (action) => {
      await sendCredential(await openTlsTunnel());
      observed = [];
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 23.5 * 60 * 60_000);
      const entered = createDeferredCore();
      const release = createDeferredCore();
      const settled = createDeferredCore();
      let leafPrepared = false;
      const generateLeaf = proxyCa.generateLocalProxyLeaf;
      vi.spyOn(proxyCa, "generateLocalProxyLeaf").mockImplementationOnce(async (params) => {
        entered.resolve();
        try {
          await release.promise;
          const leaf = await generateLeaf(params);
          leafPrepared = true;
          return leaf;
        } finally {
          settled.resolve();
        }
      });
      const connecting = connectTunnel();
      try {
        await entered.promise;
        const stopping = action === "stop" ? proxy.stop() : undefined;
        if (action !== "stop") {
          grant.revoke();
          grant = register();
        }
        release.resolve();
        expect((await connecting).status).not.toBe(200);
        await stopping;
        if (stopping) {
          expect(leafPrepared).toBe(true);
        }
        expect(observed).toEqual([]);
        if (action !== "stop") {
          await sendCredential(await openTlsTunnel(register().env));
          expect(observed.at(-1)?.authorization).toBe(`Bearer ${value}`);
        }
      } finally {
        release.resolve();
        await connecting;
        await settled.promise;
      }
    },
  );

  it("releases both ends of a bypass CONNECT on revocation", async () => {
    await proxy.stop();
    proxy = await startSecretEgressProxyServer({
      caDir,
      bypassHosts: ["localhost"],
      onAudit: () => {},
    });
    grant = register();
    const connected = once(origin, "secureConnection");
    const socket = await openTlsTunnel();
    const [upstreamSocket] = await connected;
    const upstreamClosed = onClose(upstreamSocket);
    grant.revoke();
    await sendCredential(socket);
    await upstreamClosed;
    expect(observed).toEqual([]);
    await sendCredential(await openTlsTunnel(register().env));
    expect(observed.at(-1)?.authorization).toBe(`Bearer ${sentinel}`);
  });
});
