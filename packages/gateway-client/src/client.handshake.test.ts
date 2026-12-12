import { X509Certificate } from "node:crypto";
import { once } from "node:events";
import { mkdtempDisposable } from "node:fs/promises";
import { createServer as createHttpServer, type IncomingHttpHeaders } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect, createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { checkServerIdentity } from "node:tls";
import type { ConnectParams } from "@openclaw/gateway-protocol/frame-guards";
import { MIN_NODE_PROTOCOL_VERSION } from "@openclaw/gateway-protocol/version";
import { installGlobalProxy, type ProxylineHandle } from "@openclaw/proxyline";
import { afterEach, beforeEach, describe, expect, it, test, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { TEST_TLS_CERT_PEM, TEST_TLS_KEY_PEM } from "../../../test/helpers/tls-fixture.js";
import { validatePreviousConnectParams } from "../../gateway-protocol/src/connect-compatibility.test-support.js";
import {
  GATEWAY_SERVER_CAPS,
  PROTOCOL_VERSION,
  validateConnectParams,
} from "../../gateway-protocol/src/index.js";
import type { GatewayClientCloseInfo } from "./client.js";
import {
  transportFixture,
  sendFrame,
  sendChallenge,
  sendResponse,
} from "./client.transport.test-support.js";
import { formatUnixGatewayUrl } from "./unix-target.js";
import { rawDataToString } from "./websocket-data.js";
import { resolveGatewayWebSocketTransport } from "./websocket-transport.js";
import { WebSocket } from "./websocket.test-support.js";

const fingerprint = new X509Certificate(TEST_TLS_CERT_PEM).fingerprint256;
const tlsServer = () => createHttpsServer({ key: TEST_TLS_KEY_PEM, cert: TEST_TLS_CERT_PEM });
const nodeManifest = {
  caps: ["system"],
  commands: ["system.run"],
  computerUse: { version: 1 },
  workerRuns: {
    bundleHash: "a".repeat(64),
    openclawVersion: "2026.8.12",
    protocolFeatures: ["worker-heartbeat-v1"],
  },
};
let proxy: ProxylineHandle | undefined;
const {
  client: createClient,
  startClient,
  websocketServer,
  startWebSocketServer,
  listen,
  trackSocket,
  waitForSocketDrain,
} = transportFixture(() => {
  proxy?.stop();
  proxy = undefined;
});

it("records node frame receipt bytes before delivering an invocation without logging its content", async () => {
  const { server, url } = await startWebSocketServer();
  const received = createDeferred();
  const logs: string[] = [];
  let receiptAtDelivery: string | undefined;
  const event = {
    type: "event",
    event: "node.invoke.request",
    payload: { paramsJSON: JSON.stringify({ prompt: "private frame content 🦞" }) },
  };
  server.on("connection", (socket) => {
    sendChallenge(socket, { nonce: "frame-receipt", ts: Date.now() });
    socket.once("message", (raw) => {
      const { id } = JSON.parse(rawDataToString(raw)) as { id: string };
      sendResponse(socket, id, { type: "hello-ok", protocol: PROTOCOL_VERSION });
      sendFrame(socket, event);
    });
  });
  startClient({
    url,
    role: "node",
    deviceIdentity: null,
    hostDeps: { logDebug: (line) => logs.push(line) },
    onEvent: () => {
      receiptAtDelivery = logs.at(-1);
      received.resolve();
    },
    onConnectError: received.reject,
  });
  await received.promise;
  const prefix = "gateway node socket message received: ";
  expect(receiptAtDelivery?.startsWith(prefix)).toBe(true);
  expect(JSON.parse(receiptAtDelivery?.slice(prefix.length) ?? "null")).toEqual({
    atMs: expect.any(Number),
    bytes: Buffer.byteLength(JSON.stringify(event)),
  });
  expect(logs.join("\n")).not.toContain("private frame content");
});

it("rejects oversized UTF-8 requests without disconnecting or losing a smaller retry", async () => {
  const { server, url } = await startWebSocketServer();
  server.options.maxPayload = 8_192;
  const connected = createDeferred();
  const onClose = vi.fn();
  const received: string[] = [];
  server.on("connection", (socket) => {
    socket.on("error", () => {}); // ws reports its payload rejection before closing with 1009.
    sendChallenge(socket, { nonce: "payload-limit", ts: Date.now() });
    socket.on("message", (raw) => {
      const frame = JSON.parse(rawDataToString(raw)) as { id: string; method: string };
      received.push(frame.method);
      sendResponse(
        socket,
        frame.id,
        frame.method === "connect"
          ? { type: "hello-ok", policy: { maxPayload: 8_192, tickIntervalMs: 30_000 } }
          : { ok: true },
      );
    });
  });
  const { client } = startClient({
    url,
    deviceIdentity: null,
    onHelloOk: () => connected.resolve(),
    onConnectError: connected.reject,
    onClose,
  });
  await connected.promise;
  await expect(client.request("chat.send", { message: "🦞".repeat(3_000) })).rejects.toThrow(
    /payload limit.*\(\d+ > 8192 bytes\)/,
  );
  await expect(client.request("health")).resolves.toEqual({ ok: true });
  expect(received).toEqual(["connect", "health"]);
  expect(onClose).not.toHaveBeenCalled();
});

async function startProxy(targetPort: number) {
  const server = createHttpServer();
  let tunnels = 0;
  server.on("connect", (_request, downstream, head) => {
    tunnels++;
    const upstream = connect(targetPort, "127.0.0.1", () => {
      downstream.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.write(head);
      downstream.pipe(upstream).pipe(downstream);
    });
    trackSocket(upstream);
    downstream.on("error", () => upstream.destroy());
    upstream.on("error", () => downstream.destroy());
    downstream.once("close", () => upstream.destroy());
    upstream.once("close", () => downstream.destroy());
  });
  const port = await listen(server);
  proxy = installGlobalProxy({ mode: "managed", proxyUrl: `http://127.0.0.1:${port}` });
  return () => tunnels;
}

it.skipIf(process.platform === "win32").each(["node files", "node#files"])(
  "reaches the literal Unix socket under %s with managed proxy routing",
  async (prefix) => {
    await using dir = await mkdtempDisposable(path.join(tmpdir(), prefix));
    const socketPath = path.join(dir.path, "gw.sock");
    await using listener = createHttpServer();
    await once(listener.listen(socketPath), "listening");
    websocketServer(listener).once("connection", (socket) => socket.close(1000, "local bridge"));
    proxy = installGlobalProxy({ mode: "managed", proxyUrl: "http://127.0.0.1:1" });
    const url = formatUnixGatewayUrl(socketPath);
    const { options } = resolveGatewayWebSocketTransport({ url, options: {} });
    const socket = new WebSocket(url, options);
    const [code, reason] = await once(socket, "close");
    expect([code, String(reason)]).toEqual([1000, "local bridge"]);
  },
);

it.each([
  { peer: "localhost", servername: "localhost", valid: true },
  { peer: "other.localhost", servername: "other.localhost", valid: false },
  { peer: "127.0.0.1", servername: "", valid: false },
])(
  "validates the original TLS peer $peer behind a translated endpoint",
  ({ peer, servername, valid }) => {
    const { options } = resolveGatewayWebSocketTransport({
      url: "wss://127.0.0.1:18789",
      tlsServerName: peer,
      options: {},
    });
    const certificate = new X509Certificate(TEST_TLS_CERT_PEM).toLegacyObject();
    const error = (options.checkServerIdentity ?? checkServerIdentity)("127.0.0.1", certificate);
    expect(error === undefined).toBe(valid);
    expect(options.servername).toBe(servername);
    expect(options.rejectUnauthorized).not.toBe(false);
  },
);

it.each([
  { name: "wrong pin with Expect and URL auth", pin: "ab".repeat(32), managed: false },
  { name: "wrong pin with Expect and URL auth", pin: "ab".repeat(32), managed: true },
  { name: "correct pin", pin: fingerprint, managed: false },
  { name: "CA validation without a pin", pin: undefined, managed: false },
])("validates $name before upgrade (managed proxy: $managed)", async ({ pin, managed }) => {
  const server = tlsServer();
  let httpBytes = 0;
  let upgrades = 0;
  let headers: IncomingHttpHeaders | undefined;
  server.on("secureConnection", (socket) => {
    socket.on("data", (chunk: Buffer) => {
      httpBytes += chunk.length;
    });
  });
  const wss = websocketServer(server);
  const outcome = createDeferred<Error | "open">();
  const closed = createDeferred<GatewayClientCloseInfo | undefined>();
  wss.on("connection", (_socket, request) => {
    upgrades++;
    headers = request.headers;
    if (pin === fingerprint) {
      outcome.resolve("open");
    }
  });
  const port = await listen(server);
  const tunnels = managed ? await startProxy(port) : undefined;
  const { client } = startClient({
    url: `wss://fixture:synthetic-password@127.0.0.1:${port}`,
    tlsFingerprint: pin,
    origin: "https://client.example",
    deviceIdentity: null,
    edgeAuthHeaders: { "X-Test-Edge-Auth": "synthetic-test-edge-token", eXpEcT: "100-continue" },
    onConnectError: outcome.resolve,
    onClose: (_code, _reason, info) => closed.resolve(info),
  });
  const result = await outcome.promise;
  await client.stopAndWait();
  await waitForSocketDrain();
  if (pin === fingerprint) {
    expect(result).toBe("open");
    expect(upgrades).toBe(1);
    expect(headers).toMatchObject({
      origin: "https://client.example",
      "x-test-edge-auth": "synthetic-test-edge-token",
      expect: "100-continue",
      authorization: `Basic ${Buffer.from("fixture:synthetic-password").toString("base64")}`,
    });
  } else {
    expect(result).toBeInstanceOf(Error);
    expect(String(result)).toMatch(pin ? /tls fingerprint mismatch/i : /certificate/i);
    expect({ httpBytes, upgrades }).toEqual({ httpBytes: 0, upgrades: 0 });
    expect(await closed.promise).toMatchObject({
      phase: "pre-hello",
      socketOpened: false,
      transportValidated: false,
      connectRequestSent: false,
    });
  }
  expect(tunnels?.() ?? 0).toBe(managed ? 1 : 0);
});

it.each(["timeout", "cancel"])("cleans up a stalled TLS handshake on %s", async (action) => {
  const accepted = createDeferred();
  const server = createTcpServer((socket) => {
    socket.on("data", () => accepted.resolve());
  });
  const port = await listen(server);
  const { client, failed } = startClient({
    url: `wss://127.0.0.1:${port}`,
    tlsFingerprint: fingerprint,
    deviceIdentity: null,
    preauthHandshakeTimeoutMs: 100,
  });
  await accepted.promise;
  if (action === "timeout") {
    await expect(failed).resolves.toMatchObject({
      message: "Opening handshake has timed out",
      code: "ETIMEDOUT",
    });
  }
  await client.stopAndWait();
  await waitForSocketDrain();
});

it("rejects non-empty edge auth headers before a plaintext WebSocket dial", async () => {
  const { client, failed } = startClient({
    url: "ws://127.0.0.1:18789",
    edgeAuthHeaders: { "X-Edge-Auth": "test-secret" },
  });

  await expect(failed).resolves.toMatchObject({
    message: "edge auth headers require a wss:// Gateway URL",
  });
  client.stop();
});

it("does not follow an edge redirect and redacts its Location URL", async () => {
  let redirected = false;
  const targetHttpsServer = tlsServer();
  const targetWebSocketServer = websocketServer(targetHttpsServer);
  targetWebSocketServer.on("connection", (socket) => {
    redirected = true;
    socket.close();
  });
  const targetPort = await listen(targetHttpsServer);

  const edgeHttpsServer = tlsServer();
  edgeHttpsServer.on("upgrade", (_request, socket) => {
    socket.end(
      `HTTP/1.1 302 Found\r\nLocation: wss://127.0.0.1:${targetPort}/?access_token=test-token&safe=1\r\nConnection: close\r\n\r\n<a href="/?access_token=test-token">Continue</a>`,
    );
  });
  const edgePort = await listen(edgeHttpsServer);
  const { client, failed } = startClient({
    url: `wss://127.0.0.1:${edgePort}`,
    edgeAuthHeaders: { "X-Edge-Auth": "test-secret" },
    tlsFingerprint: fingerprint,
  });

  await expect(failed).resolves.toMatchObject({
    message: expect.not.stringContaining("test-token"),
    details: {
      reason: "websocket-upgrade-rejected",
      httpStatus: 302,
      location: `wss://127.0.0.1:${targetPort}/?access_token=***&safe=1`,
    },
  });
  expect(redirected).toBe(false);
  await client.stopAndWait();
});

async function rejectedUpgrade(status: number, body: string, end = true) {
  const port = await listen(
    createHttpServer((_req, res) => {
      res.writeHead(status, { "Content-Type": end ? "application/json" : "text/plain" });
      if (end) {
        res.end(body);
      } else {
        res.write(body);
      }
    }),
  );
  return startClient({ url: `ws://127.0.0.1:${port}` }).failed;
}

it.each([
  { advertised: false, modelCatalog: { agentId: "alpha" } },
  { advertised: true, modelCatalog: { agentId: "alpha", sessionKey: "agent:alpha:saved" } },
])(
  "negotiates catalog input with a compatible Gateway: %j",
  async ({ advertised, modelCatalog }) => {
    const { server: wss, url } = await startWebSocketServer();
    const connected = createDeferred();
    const received = createDeferred<{ id: string; params: unknown }>();
    wss.on("connection", (socket) => {
      sendChallenge(socket, {
        nonce: "catalog-handshake",
        ts: Date.now(),
        ...(advertised ? { capabilities: [GATEWAY_SERVER_CAPS.MODEL_CATALOG_SNAPSHOT] } : {}),
      });
      socket.once("message", (raw) => {
        const frame = JSON.parse(rawDataToString(raw)) as { id: string; params: unknown };
        received.resolve(frame);
        const valid = advertised
          ? validateConnectParams(frame.params)
          : validatePreviousConnectParams(frame.params);
        sendFrame(socket, {
          type: "res",
          id: frame.id,
          ok: valid,
          ...(valid
            ? { payload: { type: "hello-ok", protocol: PROTOCOL_VERSION } }
            : { error: { code: "INVALID_REQUEST", message: "invalid connect params" } }),
        });
      });
    });
    startClient({
      url,
      deviceIdentity: null,
      modelCatalog,
      onHelloOk: () => connected.resolve(),
      onConnectError: connected.reject,
    });
    await connected.promise;
    const frame = await received.promise;
    if (advertised) {
      expect(frame.params).toMatchObject({ modelCatalog, caps: ["model-catalog-snapshot"] });
    } else {
      expect(frame.params).not.toHaveProperty("modelCatalog");
      expect(frame.params).toMatchObject({ caps: [] });
    }
  },
);

it.each([
  { advertised: true, expected: { pid: 4242, uid: 1000, tty: "/dev/pts/9" } },
  { advertised: false, expected: undefined },
])(
  "reports local process facts only to a Gateway that advertises them: %j",
  async ({ advertised, expected }) => {
    const { server: wss, url } = await startWebSocketServer();
    const connected = createDeferred();
    const received = createDeferred<{ id: string; params: unknown }>();
    wss.on("connection", (socket) => {
      sendChallenge(socket, {
        nonce: "process-handshake",
        ts: Date.now(),
        ...(advertised ? { capabilities: [GATEWAY_SERVER_CAPS.CLIENT_PROCESS_PROVENANCE] } : {}),
      });
      socket.once("message", (raw) => {
        const frame = JSON.parse(rawDataToString(raw)) as { id: string; params: unknown };
        received.resolve(frame);
        sendFrame(socket, {
          type: "res",
          id: frame.id,
          ok: true,
          payload: { type: "hello-ok", protocol: PROTOCOL_VERSION },
        });
      });
    });
    startClient({
      url,
      deviceIdentity: null,
      processProvenance: { pid: 4242, uid: 1000, tty: "/dev/pts/9" },
      onHelloOk: () => connected.resolve(),
      onConnectError: connected.reject,
    });
    await connected.promise;
    const frame = await received.promise;
    const client = (frame.params as { client: Record<string, unknown> }).client;
    expect(client.process).toEqual(expected);
    // Without the capability the frame still validates against the older closed contract,
    // so a mixed-version Gateway never rejects the connect over a field it cannot read.
    expect(validatePreviousConnectParams(frame.params)).toBe(!advertised);
  },
);

it("keeps a hello received during WebSocket closing in the pre-hello failure path", async () => {
  const { server: wss, url } = await startWebSocketServer();
  const onHelloOk = vi.fn();
  const onConnectError = vi.fn();
  const onClose = vi.fn();
  const onEvent = vi.fn();
  const closed = createDeferred();
  const lateFramesWritten = createDeferred();
  const { client } = startClient({
    url,
    deviceIdentity: null,
    onHelloOk,
    onConnectError,
    onClose: (...args) => {
      onClose(...args);
      closed.resolve();
    },
    onEvent,
  });
  wss.on("connection", (socket) => {
    sendChallenge(socket, { nonce: "synthetic-nonce", ts: Date.now() });
    socket.once("message", (raw) => {
      const frame = JSON.parse(rawDataToString(raw)) as { id: string };
      // Write both frames before admitting the peer's close reply, preserving
      // their wire order without waiting for retired application callbacks.
      socket.pause();
      client.updateNodeManifest(structuredClone(nodeManifest));
      sendResponse(socket, frame.id, { type: "hello-ok" });
      socket.send(JSON.stringify({ type: "event", event: "late-hello-marker" }), (error) => {
        socket.resume();
        if (error) {
          lateFramesWritten.reject(error);
        } else {
          lateFramesWritten.resolve();
        }
      });
    });
  });
  await Promise.all([lateFramesWritten.promise, closed.promise]);
  expect(client).toMatchObject({ opts: nodeManifest });
  expect(onEvent).not.toHaveBeenCalled();
  expect(onHelloOk).not.toHaveBeenCalled();
  expect(onConnectError).toHaveBeenCalledExactlyOnceWith(
    new Error("gateway closed (1012): node manifest changed"),
  );
  expect(onClose).toHaveBeenCalledExactlyOnceWith(
    1012,
    "node manifest changed",
    expect.objectContaining({ phase: "pre-hello", connectRequestSent: true }),
  );
});

it.each([true, false])("preserves upgrade rejection details (typed=%s)", async (typed) => {
  const gatewayErrorType = "proxy_attribution_required";
  const body = typed
    ? JSON.stringify({ error: { type: gatewayErrorType, message: "untrusted peer message" } })
    : "null";
  const error = await rejectedUpgrade(403, body);
  expect(error).toMatchObject({
    details: {
      reason: "websocket-upgrade-rejected",
      httpStatus: 403,
      ...(typed ? { gatewayErrorType } : {}),
    },
  });
  if (!typed) {
    expect(error).not.toMatchObject({ details: { gatewayErrorType: expect.anything() } });
  }
});

it("caps a rejected websocket upgrade body before the peer ends it", async () => {
  const body = JSON.stringify({ padding: "x".repeat(3_000), error: { type: "past-limit" } });
  const error = await rejectedUpgrade(503, body, false);
  expect(error).toMatchObject({ details: { httpStatus: 503 } });
  expect(error).not.toHaveProperty("details.gatewayErrorType");
});

test("decodes every ws raw-data shape", () => {
  expect(rawDataToString(Buffer.from("buffer"))).toBe("buffer");
  expect(rawDataToString(Uint8Array.from(Buffer.from("array-buffer")).buffer)).toBe("array-buffer");
  expect(rawDataToString([Buffer.from("frag"), Buffer.from("ments")])).toBe("fragments");
  expect(rawDataToString(Buffer.from([0xe9]), "latin1")).toBe("é");
});

describe("GatewayClient", () => {
  beforeEach(() => {
    vi.spyOn(Math, "random").mockReturnValue(0);
  });

  afterEach(() => {
    // Timer spies must restore their fake functions before the clock uninstalls them.
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  test("rejects an unbounded request, reconnects, and does not replay it", async () => {
    const { server, url } = await startWebSocketServer();

    const methodsByConnection: string[][] = [];
    server.on("connection", (socket) => {
      const methods: string[] = [];
      methodsByConnection.push(methods);
      sendChallenge(socket, {
        nonce: `nonce-${methodsByConnection.length}`,
        ts: 1_777_777_777_000,
      });
      socket.on("message", (data) => {
        const frame = JSON.parse(rawDataToString(data)) as { id: string; method: string };
        methods.push(frame.method);
        if (frame.method === "connect") {
          sendResponse(socket, frame.id, {
            type: "hello-ok",
            protocol: PROTOCOL_VERSION,
            policy: { tickIntervalMs: 20 },
          });
          return;
        }
        if (frame.method === "status") {
          sendResponse(socket, frame.id, { status: "ok" });
        }
      });
    });

    const firstHello = createDeferred();
    const secondHello = createDeferred();
    const closeEvents: Array<{ code: number; reason: string }> = [];
    let helloCount = 0;
    const client = createClient({
      url,
      tickWatchMinIntervalMs: 5,
      onHelloOk: () => {
        helloCount += 1;
        if (helloCount === 1) {
          // Keep the real reconnect lifecycle fast without changing production defaults.
          const { protocol } = client as unknown as {
            protocol: { reconnectSupervisor: { reset(delay: number): void } };
          };
          protocol.reconnectSupervisor.reset(10);
          firstHello.resolve();
          return;
        }
        secondHello.resolve();
      },
      onClose: (code, reason) => closeEvents.push({ code, reason }),
    });

    client.start();
    await firstHello.promise;
    const stalledRequest = client.request("chat.send", undefined, { expectFinal: true });
    const finiteRequest = client.request("finite", undefined, { timeoutMs: 10_000 });
    const settlements = Promise.allSettled([stalledRequest, finiteRequest]);
    await expect(stalledRequest).rejects.toThrow("gateway closed (4000): tick timeout");
    await expect(settlements).resolves.toEqual([
      expect.objectContaining({ status: "rejected" }),
      expect.objectContaining({ status: "rejected" }),
    ]);
    await secondHello.promise;
    await expect(client.request("status")).resolves.toEqual({ status: "ok" });
    expect(closeEvents[0]).toEqual({ code: 4000, reason: "tick timeout" });
    expect(methodsByConnection.slice(0, 2)).toEqual([
      ["connect", "chat.send", "finite"],
      ["connect", "status"],
    ]);
    expect(methodsByConnection.flat().filter((method) => method === "chat.send")).toHaveLength(1);
  }, 5000);
});

it.each([
  { platform: "macos", legacy: "darwin", family: "Mac", protocolBounds: {} },
  {
    platform: "windows",
    legacy: "win32",
    family: "Windows",
    protocolBounds: { maxProtocol: PROTOCOL_VERSION },
  },
])(
  "omits v4-only declarations from the signed $legacy fallback",
  async ({ platform, legacy, family, protocolBounds }) => {
    const { server, url } = await startWebSocketServer();
    const connected = createDeferred();
    const requests: ConnectParams[] = [];
    server.on("connection", (socket) => {
      sendChallenge(socket, { nonce: `nonce-${requests.length}`, ts: Date.now() });
      socket.once("message", (raw) => {
        const frame = JSON.parse(rawDataToString(raw)) as { id: string; params: ConnectParams };
        requests.push(frame.params);
        if (requests.length === 1) {
          sendFrame(socket, {
            type: "res",
            id: frame.id,
            ok: false,
            error: {
              code: "INVALID_REQUEST",
              message: "protocol mismatch",
              details: { code: "PROTOCOL_MISMATCH", expectedProtocol: MIN_NODE_PROTOCOL_VERSION },
            },
          });
        } else {
          sendResponse(socket, frame.id, { type: "hello-ok", protocol: MIN_NODE_PROTOCOL_VERSION });
        }
      });
    });
    const signDevicePayload = vi.fn((_key: string, _payload: string) => "synthetic-signature");
    const client = createClient({
      url,
      ...protocolBounds,
      role: "node",
      mode: "node",
      clientName: "node-host",
      preauthHandshakeTimeoutMs: 30_000,
      platform,
      deviceFamily: family,
      modelIdentifier: "TestMachine1,1",
      caps: ["old"],
      commands: ["old.command"],
      deviceIdentity: {
        deviceId: "synthetic-device",
        privateKeyPem: "synthetic-key",
        publicKeyPem: "synthetic-public",
      },
      hostDeps: { signDevicePayload, publicKeyRawBase64UrlFromPem: () => "synthetic-public" },
      onHelloOk: () => connected.resolve(),
    });
    client.updateNodeManifest(structuredClone(nodeManifest));
    expect(client.getConnectionMetadata()).toEqual({
      clientName: "node-host",
      hasDeviceIdentity: true,
      mode: "node",
      preauthHandshakeTimeoutMs: 30_000,
    });
    client.start();
    await connected.promise;
    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({
      minProtocol: PROTOCOL_VERSION,
      maxProtocol: PROTOCOL_VERSION,
      client: { platform, deviceFamily: family, modelIdentifier: "TestMachine1,1" },
      ...nodeManifest,
    });
    expect(signDevicePayload.mock.calls[0]?.[1].split("|").slice(9)).toEqual([
      platform,
      family.toLowerCase(),
    ]);
    expect(requests[1]).toMatchObject({
      minProtocol: MIN_NODE_PROTOCOL_VERSION,
      maxProtocol: MIN_NODE_PROTOCOL_VERSION,
      client: { platform: legacy },
      commands: ["system.run"],
    });
    for (const field of ["computerUse", "workerRuns"]) {
      expect(requests[1]).not.toHaveProperty(field);
    }
    expect(requests[1]?.client).not.toHaveProperty("deviceFamily");
    expect(requests[1]?.client).not.toHaveProperty("modelIdentifier");
    expect(signDevicePayload.mock.calls[1]?.[1].split("|").slice(9)).toEqual([legacy, ""]);
    expect(requests[0]?.device?.nonce).toBe("nonce-0");
    expect(requests[1]?.device?.nonce).toBe("nonce-1");
  },
);
