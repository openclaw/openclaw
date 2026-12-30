import fs from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import type { Duplex } from "node:stream";
import tls from "node:tls";
import { inspect } from "node:util";
import type { WAMessage } from "baileys";
import { DEFAULT_CONNECTION_CONFIG } from "baileys/lib/Defaults/index.js";
import { getWAUploadToServer } from "baileys/lib/Utils/messages-media.js";
import { generateWAMessage } from "baileys/lib/Utils/messages.js";
import {
  acquireTestPortBlock,
  PROXY_FIXTURE_CERTIFICATE,
  PROXY_FIXTURE_KEY,
  useAutoCleanupTempDirTracker,
} from "openclaw/plugin-sdk/test-env";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createMockBaileys } from "../../../test/mocks/baileys.js";
import { createWebSendApi } from "./inbound/send-api.js";
import { createWaSocket } from "./session.js";
import * as baileys from "./session.runtime.js";

vi.mock("./session.runtime.js", () => createMockBaileys().mod);

const proxyCertificate = `-----BEGIN CERTIFICATE-----
MIIBjzCCATagAwIBAgIUKxluVZ59XWOYKMJjWHTyIb5BuWUwCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJMTI3LjAuMC4xMCAXDTI2MDkyNzE4NDgzOFoYDzIxMjYwOTAz
MTg0ODM4WjAUMRIwEAYDVQQDDAkxMjcuMC4wLjEwWTATBgcqhkjOPQIBBggqhkjO
PQMBBwNCAAR3Gq4w66O4uoei8K86L+rKXx1+qiGnJpXo7VbUJEtrv25TRC/HDefe
6k0RuxRFpw/newYpnqvF9CsFOvmqvABQo2QwYjAdBgNVHQ4EFgQUsg1k4SrypK4D
gDeHBSLmmJygEnowHwYDVR0jBBgwFoAUsg1k4SrypK4DgDeHBSLmmJygEnowDwYD
VR0TAQH/BAUwAwEB/zAPBgNVHREECDAGhwR/AAABMAoGCCqGSM49BAMCA0cAMEQC
IEy2BTSiIVTojtVYf3orClZyIO76muqzwEU+9XFtoyiGAiAetVyPuNkcVLpu/4LV
ecBva5X3bQd+EErWLdOmkH2xaQ==
-----END CERTIFICATE-----`;
const privateKeyLabel = "PRIVATE KEY";
const proxyKey = `-----BEGIN ${privateKeyLabel}-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgzk20LvFo1771C4dQ
g3jJFhhV9i6pH+3gQ6cRDnXzQuqhRANCAAR3Gq4w66O4uoei8K86L+rKXx1+qiGn
JpXo7VbUJEtrv25TRC/HDefe6k0RuxRFpw/newYpnqvF9CsFOvmqvABQ
-----END ${privateKeyLabel}-----`;

const AGENT_IDLE_TIMEOUT_MS = 200;
const SLOW_UPLOAD_RESPONSE_MS = 600;
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const suiteTempDirs = useAutoCleanupTempDirTracker(afterAll);
const mediaBytes = Buffer.from("WhatsApp upload boundary fixture\n");
const receipt = {
  url: "https://media.example.test/uploaded",
  direct_path: "/uploaded/fixture",
};
const proxyEnvKeys = [
  "http_proxy",
  "HTTP_PROXY",
  "https_proxy",
  "HTTPS_PROXY",
  "all_proxy",
  "ALL_PROXY",
  "no_proxy",
  "NO_PROXY",
  "OPENCLAW_PROXY_ACTIVE",
  "OPENCLAW_PROXY_CA_FILE",
];

type SocketOptions = Parameters<typeof baileys.makeWASocket>[0];
type PortClaim = Awaited<ReturnType<typeof acquireTestPortBlock>>;

describe("WhatsApp session media upload", () => {
  const listeners: Array<{ server: net.Server; claim: PortClaim }> = [];
  const sockets = new Set<Duplex>();
  const received: Array<{ host: string | undefined; body: Buffer }> = [];
  const proxyRequests: string[] = [];
  const agents = new Set<NonNullable<SocketOptions["agent"]>>();
  let originalCas: string[];
  let originPort: number;
  let slowOriginPort: number;
  let plainOriginPort: number;
  let redirectUrl: string | undefined;
  let httpProxyUrl: string;
  let httpsProxyUrl: string;
  let proxyCaFile: string;
  let wrongProxyCaFile: string;

  function trackSocket(socket: Duplex) {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    return socket;
  }

  async function listen(server: net.Server) {
    const claim = await acquireTestPortBlock({ offsets: [0] });
    listeners.push({ server, claim });
    server.on("connection", trackSocket);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(claim.port, "127.0.0.1", resolve);
    });
    return claim.port;
  }

  function connectProxy(request: http.IncomingMessage, client: Duplex, head: Buffer) {
    const authority = request.url ?? "";
    if (authority !== `127.0.0.1:${originPort}` && authority !== `files.proxy.test:${originPort}`) {
      client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    proxyRequests.push(authority);
    const upstream = trackSocket(net.connect(originPort, "127.0.0.1"));
    trackSocket(client);
    upstream.once("connect", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.write(head);
      client.pipe(upstream);
      upstream.pipe(client);
    });
    upstream.on("error", () => client.destroy());
    client.on("error", () => upstream.destroy());
    client.once("close", () => upstream.destroy());
    upstream.once("close", () => client.destroy());
  }

  function receiveUpload(
    request: http.IncomingMessage,
    response: http.ServerResponse,
    location?: string,
  ) {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      received.push({ host: request.headers.host, body: Buffer.concat(chunks) });
      if (location) {
        response.writeHead(307, { location, connection: "close" });
        response.end();
      } else {
        response.writeHead(200, { "content-type": "application/json", connection: "close" });
        response.end(JSON.stringify(receipt));
      }
    });
  }

  function forwardProxy(request: http.IncomingMessage, response: http.ServerResponse) {
    const target = new URL(request.url ?? "/", "http://invalid.test");
    if (target.hostname !== "files.proxy.test" || target.port !== String(plainOriginPort)) {
      response.writeHead(403).end();
      return;
    }
    proxyRequests.push(target.href);
    const upstream = http.request(
      {
        hostname: "127.0.0.1",
        port: plainOriginPort,
        path: target.pathname + target.search,
        method: request.method,
        headers: request.headers,
        agent: false,
      },
      (reply) => {
        response.writeHead(reply.statusCode ?? 502, reply.headers);
        reply.pipe(response);
      },
    );
    upstream.on("socket", trackSocket);
    upstream.on("error", (error) => response.destroy(error));
    request.pipe(upstream);
  }

  beforeAll(async () => {
    originalCas = tls.getCACertificates("default");
    tls.setDefaultCACertificates([...originalCas, PROXY_FIXTURE_CERTIFICATE]);
    const fixtureDir = suiteTempDirs.make("openclaw-whatsapp-upload-ca-");
    proxyCaFile = path.join(fixtureDir, "proxy-ca.pem");
    wrongProxyCaFile = path.join(fixtureDir, "wrong-ca.pem");
    await fs.writeFile(proxyCaFile, proxyCertificate);
    await fs.writeFile(wrongProxyCaFile, PROXY_FIXTURE_CERTIFICATE);

    originPort = await listen(
      https.createServer(
        { key: PROXY_FIXTURE_KEY, cert: PROXY_FIXTURE_CERTIFICATE },
        (request, response) => receiveUpload(request, response, redirectUrl),
      ),
    );
    // WhatsApp answers only after the whole body arrives; on a slow uplink that can be many
    // seconds after the client has written its last byte into the socket buffer.
    slowOriginPort = await listen(
      https.createServer(
        { key: PROXY_FIXTURE_KEY, cert: PROXY_FIXTURE_CERTIFICATE },
        (req, res) => {
          req.resume();
          req.on("end", () => {
            setTimeout(() => {
              res.writeHead(200, { "content-type": "application/json", connection: "close" });
              res.end(JSON.stringify(receipt));
            }, SLOW_UPLOAD_RESPONSE_MS);
          });
        },
      ),
    );
    plainOriginPort = await listen(
      http.createServer((request, response) => receiveUpload(request, response)),
    );
    const proxyPort = await listen(http.createServer(forwardProxy).on("connect", connectProxy));
    httpProxyUrl = `http://127.0.0.1:${proxyPort}`;
    const secureProxyPort = await listen(
      https.createServer({ key: proxyKey, cert: proxyCertificate }).on("connect", connectProxy),
    );
    httpsProxyUrl = `https://127.0.0.1:${secureProxyPort}`;
  });

  beforeEach(() => {
    vi.clearAllMocks();
    received.length = 0;
    proxyRequests.length = 0;
    redirectUrl = undefined;
    for (const key of proxyEnvKeys) {
      vi.stubEnv(key, undefined);
    }
  });

  afterEach(() => {
    for (const agent of agents) {
      agent.destroy();
    }
    agents.clear();
    for (const socket of sockets) {
      socket.destroy();
    }
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    tls.setDefaultCACertificates(originalCas);
    await Promise.all(
      listeners.map(async ({ server, claim }) => {
        await new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        });
        await claim.release();
      }),
    );
  });

  async function createUploadSession() {
    const authDir = tempDirs.make("openclaw-whatsapp-upload-auth-");
    await createWaSocket(false, false, { authDir });
    const options = vi.mocked(baileys.makeWASocket).mock.calls.at(-1)?.[0];
    if (!options) {
      throw new Error("WhatsApp session did not create its Baileys socket");
    }
    if (options.agent) {
      agents.add(options.agent);
    }
    if (options.fetchAgent) {
      agents.add(options.fetchAgent);
    }
    const filePath = path.join(authDir, "media.enc");
    await fs.writeFile(filePath, mediaBytes);
    return { options, filePath };
  }

  function createUploader(
    session: Awaited<ReturnType<typeof createUploadSession>>,
    host: string,
    port: number,
    warnings: unknown[][],
  ) {
    return getWAUploadToServer(
      {
        ...DEFAULT_CONNECTION_CONFIG,
        ...session.options,
        logger: {
          ...DEFAULT_CONNECTION_CONFIG.logger,
          warn: (...args: unknown[]) => warnings.push(args),
        },
      },
      async () => ({
        auth: "fixture-auth",
        ttl: 60,
        fetchDate: new Date(0),
        hosts: [{ hostname: `${host}:${port}`, maxContentLengthBytes: 1024 }],
      }),
    );
  }

  async function upload(
    session: Awaited<ReturnType<typeof createUploadSession>>,
    host: string,
    { port = originPort }: { port?: number } = {},
  ) {
    const warnings: unknown[][] = [];
    const uploadMedia = createUploader(session, host, port, warnings);
    try {
      const result = await uploadMedia(session.filePath, {
        mediaType: "image",
        fileEncSha256B64: "fixture-sha256",
      });
      expect(result).toMatchObject({ mediaUrl: receipt.url, directPath: receipt.direct_path });
    } catch (cause) {
      throw new Error(`Baileys upload diagnostics: ${inspect(warnings)}`, { cause });
    }
  }

  it.each([
    { name: "without a proxy", proxy: "none" },
    { name: "through the lowercase proxy in preference to uppercase", proxy: "http" },
    { name: "through a managed HTTPS proxy", proxy: "https" },
    { name: "through HTTPS despite an unused unsupported HTTP proxy", proxy: "https-unused-http" },
  ])("uploads the complete media and receives its receipt $name", async ({ proxy }) => {
    if (proxy === "http") {
      vi.stubEnv("https_proxy", httpProxyUrl);
      vi.stubEnv("HTTPS_PROXY", "http://127.0.0.1:1");
    }
    if (proxy === "https") {
      vi.stubEnv("HTTPS_PROXY", httpsProxyUrl);
      vi.stubEnv("OPENCLAW_PROXY_ACTIVE", "1");
      vi.stubEnv("OPENCLAW_PROXY_CA_FILE", wrongProxyCaFile);
      const untrustedProxySession = await createUploadSession();
      await expect(upload(untrustedProxySession, "127.0.0.1")).rejects.toThrow(/certificate/i);
      expect(proxyRequests).toEqual([]);
      expect(received).toEqual([]);
      vi.stubEnv("OPENCLAW_PROXY_CA_FILE", proxyCaFile);
    }
    if (proxy === "https-unused-http") {
      vi.stubEnv("HTTPS_PROXY", httpsProxyUrl);
      vi.stubEnv("HTTP_PROXY", "socks5://127.0.0.1:1");
      vi.stubEnv("OPENCLAW_PROXY_ACTIVE", "1");
      vi.stubEnv("OPENCLAW_PROXY_CA_FILE", proxyCaFile);
    }
    const session = await createUploadSession();
    await upload(session, "127.0.0.1");
    expect(received).toEqual([{ host: `127.0.0.1:${originPort}`, body: mediaBytes }]);
    expect(proxyRequests).toEqual(proxy === "none" ? [] : [`127.0.0.1:${originPort}`]);
    if (proxy === "https-unused-http") {
      redirectUrl = `http://127.0.0.1:${plainOriginPort}/invalid-proxy`;
      await expect(upload(session, "127.0.0.1")).rejects.toThrow("Unsupported proxy protocol");
      expect(received).toEqual([
        { host: `127.0.0.1:${originPort}`, body: mediaBytes },
        { host: `127.0.0.1:${originPort}`, body: mediaBytes },
      ]);
      expect(proxyRequests).toEqual([`127.0.0.1:${originPort}`, `127.0.0.1:${originPort}`]);
    }
  });

  it("sends media over a slow uplink past Node's default agent idle timeout", async () => {
    // Without a proxy, Baileys uploads through https.globalAgent, whose sockets time out after
    // 5s idle (Node >= 19). Shorten that idle timeout so the slow-uplink case runs quickly.
    const nodeIdleTimeout = https.globalAgent.options.timeout;
    https.globalAgent.options.timeout = AGENT_IDLE_TIMEOUT_MS;
    try {
      const session = await createUploadSession();
      expect(session.options.fetchAgent).toBeUndefined();
      // Without an upload timeout, the idle socket is aborted before the slow origin answers.
      await expect(upload(session, "127.0.0.1", { port: slowOriginPort })).rejects.toThrow(
        /Upload timeout/,
      );
      const warnings: unknown[][] = [];
      const uploadMedia = createUploader(session, "127.0.0.1", slowOriginPort, warnings);
      const sent: WAMessage[] = [];
      const api = createWebSendApi({
        defaultAccountId: "default",
        sock: {
          // Same option merge as Baileys' socket sendMessage: send options over its uploader.
          sendMessage: async (jid, content, options) => {
            const message = await generateWAMessage(jid, content, {
              logger: DEFAULT_CONNECTION_CONFIG.logger,
              userJid: "15550000000@s.whatsapp.net",
              upload: uploadMedia,
              messageId: "fixture-message",
              ...options,
            });
            sent.push(message);
            return message;
          },
          sendPresenceUpdate: async () => undefined,
        },
      });
      try {
        await api.sendMessage("+15551234567", "report", mediaBytes, "application/pdf");
      } catch (cause) {
        throw new Error(`Baileys upload diagnostics: ${inspect(warnings)}`, { cause });
      }
      expect(sent[0]?.message?.documentMessage).toMatchObject({
        url: receipt.url,
        directPath: receipt.direct_path,
        caption: "report",
      });
    } finally {
      https.globalAgent.options.timeout = nodeIdleTimeout;
    }
  });

  it.each([true, false])(
    "replays the media after an HTTPS-to-HTTP redirect (redirect host bypass: %s)",
    async (bypassRedirect) => {
      vi.stubEnv("HTTPS_PROXY", httpsProxyUrl);
      vi.stubEnv("HTTP_PROXY", httpProxyUrl);
      vi.stubEnv("OPENCLAW_PROXY_ACTIVE", "1");
      vi.stubEnv("OPENCLAW_PROXY_CA_FILE", proxyCaFile);
      vi.stubEnv("NO_PROXY", bypassRedirect ? "127.0.0.0/8" : "");
      const redirectHost = bypassRedirect ? "127.0.0.1" : "files.proxy.test";
      redirectUrl = `http://${redirectHost}:${plainOriginPort}/redirected`;
      const session = await createUploadSession();
      await upload(session, "files.proxy.test");
      expect(received).toEqual([
        { host: `files.proxy.test:${originPort}`, body: mediaBytes },
        { host: `${redirectHost}:${plainOriginPort}`, body: mediaBytes },
      ]);
      expect(proxyRequests).toEqual([
        `files.proxy.test:${originPort}`,
        ...(bypassRedirect ? [] : [redirectUrl]),
      ]);
    },
  );

  it("keeps the upload failure message when the agent rejects without a stack", async () => {
    const session = await createUploadSession();
    const agent = new https.Agent();
    agents.add(agent);
    const failure = new Error("Upload route unavailable");
    delete failure.stack;
    agent.createConnection = () => {
      throw failure;
    };
    session.options.fetchAgent = agent;

    await expect(upload(session, "127.0.0.1")).rejects.toThrow(failure.message);
    expect(received).toEqual([]);
  });

  it.each([false, true])(
    "rejects invalid proxy routes except bypassed hosts (bypass: %s)",
    async (bypass) => {
      vi.stubEnv("HTTPS_PROXY", "socks5://127.0.0.1:1");
      if (bypass) {
        vi.stubEnv("HTTP_PROXY", "socks5://127.0.0.1:1");
        vi.stubEnv("NO_PROXY", "127.0.0.0/8");
        redirectUrl = `http://127.0.0.1:${plainOriginPort}/bypassed`;
      }
      const session = await createUploadSession();
      const expectedUploads = bypass
        ? [
            { host: `127.0.0.1:${originPort}`, body: mediaBytes },
            { host: `127.0.0.1:${plainOriginPort}`, body: mediaBytes },
          ]
        : [];
      if (bypass) {
        await upload(session, "127.0.0.1");
        expect(received).toEqual(expectedUploads);
      }
      await expect(upload(session, bypass ? "files.proxy.test" : "127.0.0.1")).rejects.toThrow(
        "Unsupported proxy protocol",
      );
      expect(received).toEqual(expectedUploads);
      expect(proxyRequests).toEqual([]);
    },
  );

  it.each([true, false])(
    "selects each upload host independently (WebSocket bypass: %s)",
    async (bypassWebSocket) => {
      vi.stubEnv("HTTPS_PROXY", httpProxyUrl);
      vi.stubEnv("NO_PROXY", bypassWebSocket ? "mmg.whatsapp.net,127.0.0.0/8" : "127.0.0.0/8");
      const session = await createUploadSession();
      expect(Boolean(session.options.agent)).toBe(!bypassWebSocket);
      await upload(session, "127.0.0.1");
      await upload(session, "files.proxy.test");
      expect(received).toEqual([
        { host: `127.0.0.1:${originPort}`, body: mediaBytes },
        { host: `files.proxy.test:${originPort}`, body: mediaBytes },
      ]);
      expect(proxyRequests).toEqual([`files.proxy.test:${originPort}`]);
    },
  );
});
