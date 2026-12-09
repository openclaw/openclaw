import { X509Certificate } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { rawDataToString } from "@openclaw/gateway-client/websocket-data";
import { expect, it, vi } from "vitest";
import {
  WebSocket,
  WebSocketServer,
} from "../../packages/gateway-client/src/websocket.test-support.js";
import { TEST_TLS_CERT_PEM, TEST_TLS_KEY_PEM } from "../../test/helpers/tls-fixture.js";
import { buildWorkerConnectParams } from "../worker/launch-descriptor.js";
import { resolveWorkerConnectionTarget } from "../worker/worker-connection-endpoint.js";
import { createWorkerConnection } from "../worker/worker-connection.js";
import {
  NodeWorkerGatewayUpstreams,
  openNodeWorkerGatewayProxy,
} from "./node-worker-gateway-proxy.js";
import { testWorkerDescriptor } from "./node-worker-supervisor.test-support.js";
import { listen } from "./node-worker-transfer-client.test-support.js";

it("preconnects before a worker arrives, preserves buffered frames, and closes unused upstreams", async () => {
  const gateway = http.createServer();
  const ws = new WebSocketServer({ server: gateway, perMessageDeflate: true });
  const url = (await listen(gateway)) + "/__openclaw__/worker";
  const cleanup: Array<() => void> = [];
  try {
    for (const adopt of [true, false]) {
      const connected = new Promise<WebSocket>((resolve) => {
        ws.once("connection", resolve);
      });
      const relay = await openNodeWorkerGatewayProxy({ kind: "websocket", url }, {});
      expect(relay).toBeDefined();
      if (!relay) {
        throw new Error("Worker did not receive a prepared route");
      }
      cleanup.push(relay.close);
      const remote = await connected;
      expect(remote.extensions).toBe("permessage-deflate");
      const closed = once(remote, "close");
      if (adopt) {
        remote.send("buffered before worker startup");
        remote.on("message", (data, binary) => remote.send(data, { binary }));
        const target = resolveWorkerConnectionTarget(relay.endpoint);
        const client = new WebSocket(target.url, target.options);
        const buffered = once(client, "message");
        await once(client, "open");
        expect(await buffered).toEqual([Buffer.from("buffered before worker startup"), false]);
        client.send(Buffer.from([0, 255]));
        expect(await once(client, "message")).toEqual([Buffer.from([0, 255]), true]);
      }
      relay.close();
      await closed;
    }
  } finally {
    cleanup.forEach((close) => close());
    ws.close();
    await gateway[Symbol.asyncDispose]();
  }
});

it("hands an open upstream to the proxy and bounds unused preparation", async () => {
  const gateway = http.createServer();
  const ws = new WebSocketServer({ server: gateway });
  const endpoint = {
    kind: "websocket" as const,
    url: (await listen(gateway)) + "/__openclaw__/worker",
  };
  const owner = new NodeWorkerGatewayUpstreams({});
  let relay: Awaited<ReturnType<typeof openNodeWorkerGatewayProxy>>;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const connected = once(ws, "connection");
    owner.prepare("fixture/session/1", endpoint);
    const [remote] = await connected;
    expect(owner.take("fixture/other/1", endpoint)).toBeUndefined();
    const upstream = owner.take("fixture/session/1", endpoint);
    expect(upstream).toBeDefined();
    if (!upstream) {
      throw new Error("Prepared upstream was lost");
    }
    await upstream.ready;
    relay = await openNodeWorkerGatewayProxy(endpoint, {}, upstream);
    if (!relay) {
      throw new Error("Worker proxy was not created");
    }
    expect(upstream.remote.readyState).toBe(WebSocket.OPEN);
    remote.send("before connect-start");
    const target = resolveWorkerConnectionTarget(relay.endpoint);
    const worker = new WebSocket(target.url, target.options);
    const message = once(worker, "message");
    await once(worker, "open");
    expect(String((await message)[0])).toBe("before connect-start");
    for (const dispose of ["expiry", "release", "close"]) {
      const nextConnection = once(ws, "connection");
      owner.prepare("fixture/unused/1", endpoint);
      const [unused] = await nextConnection;
      const closed = once(unused, "close");
      if (dispose === "expiry") {
        vi.advanceTimersByTime(5_000);
      } else if (dispose === "release") {
        owner.retain("fixture", new Set());
      } else {
        owner.close();
      }
      await closed;
      expect(owner.take("fixture/unused/1", endpoint)).toBeUndefined();
    }
    expect(worker.readyState).toBe(WebSocket.OPEN);
    worker.terminate();
  } finally {
    relay?.close();
    owner.close();
    vi.useRealTimers();
    ws.close();
    await gateway[Symbol.asyncDispose]();
  }
});

it("connects a sealed worker through the host's route without exporting proxy or edge credentials", async () => {
  const host = "worker-gateway.invalid";
  const route = "/team/__openclaw__/worker";
  const gateway = https.createServer({ cert: TEST_TLS_CERT_PEM, key: TEST_TLS_KEY_PEM });
  const ws = new WebSocketServer({ server: gateway });
  const upgrades: Array<Array<string | string[] | undefined>> = [];
  ws.on("connection", (peer, req) => {
    upgrades.push([
      req.url,
      req.headers["cf-access-client-secret"],
      req.headers["proxy-authorization"],
    ]);
    peer.on("message", (data, binary) => {
      if (!binary && rawDataToString(data) === "stop") {
        peer.close(1008, "gateway-shutdown");
      } else {
        peer.send(data, { binary });
      }
    });
  });
  const gatewayPort = new URL(await listen(gateway)).port;
  const proxy = http.createServer();
  let connects = 0;
  proxy.on("connect", (req, client, head) => {
    if (
      req.url !== host + ":443" ||
      req.headers["proxy-authorization"] !==
        "Basic " + Buffer.from("test:proxy-fixture").toString("base64")
    ) {
      client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    connects++;
    const remote = net.connect(Number(gatewayPort), "127.0.0.1", () => {
      client.write("HTTP/1.1 200 Connection established\r\n\r\n");
      remote.write(head);
      client.pipe(remote).pipe(client);
    });
    client.once("close", () => remote.destroy());
    remote.once("close", () => client.destroy());
    client.on("error", () => remote.destroy());
    remote.on("error", () => client.destroy());
  });
  const proxyEnv = {
    HTTPS_PROXY: (await listen(proxy)).replace("ws://", "http://test:proxy-fixture@"),
    NO_PROXY: "127.0.0.1",
  };
  const cleanup: Array<() => void> = [];
  const endpoint = {
    kind: "websocket" as const,
    url: "wss://" + host + route,
    tlsFingerprint: new X509Certificate(TEST_TLS_CERT_PEM).fingerprint256,
    cloudflareAccess: { clientId: "edge-id", clientSecret: "edge-fixture" },
  };
  const routeTo = async (target = endpoint) => {
    const relay = await openNodeWorkerGatewayProxy(target, proxyEnv);
    if (!relay) {
      throw new Error("Worker did not receive a local route");
    }
    cleanup.push(relay.close);
    return relay;
  };
  const dial = (relay: Awaited<ReturnType<typeof routeTo>>, suffix = "") => {
    const { url, options } = resolveWorkerConnectionTarget(relay.endpoint);
    return new WebSocket(url + suffix, options);
  };
  const previousAgent = https.globalAgent;
  try {
    // Merely setting HTTPS_PROXY must not activate a proxy the host isn't using.
    https.globalAgent = new https.Agent();
    const routed = await routeTo();
    await expect(once(dial(routed), "open")).rejects.toThrow("502");
    https.globalAgent.destroy();
    https.globalAgent = new https.Agent({ proxyEnv });
    // Repeated pinned dials must still receive a certificate to validate.
    for (let attempt = 0; attempt < 2; attempt++) {
      const bypass = dial(
        await routeTo({ ...endpoint, url: "wss://127.0.0.1:" + gatewayPort + route }),
      );
      await once(bypass, "open");
      bypass.close();
    }
    expect(connects).toBe(0);
    await expect(once(dial(routed, "admin"), "open")).rejects.toThrow("404");
    const wrongPin = await routeTo({ ...endpoint, tlsFingerprint: "ab".repeat(32) });
    const worker = createWorkerConnection({
      endpoint: wrongPin.endpoint,
      connectParams: buildWorkerConnectParams(testWorkerDescriptor("/workspace")),
    });
    await expect(worker.start()).rejects.toMatchObject({
      reason: "invalid-handshake",
      retryable: false,
    });
    expect(wrongPin.pinError?.message).toBe("gateway tls fingerprint mismatch");
    expect(upgrades).toHaveLength(2);
    const client = dial(routed);
    await once(client, "open");
    for (const payload of ["worker hello", Buffer.from([0, 255])]) {
      client.send(payload);
      expect(await once(client, "message")).toEqual([
        Buffer.from(payload),
        Buffer.isBuffer(payload),
      ]);
    }
    client.send("stop");
    expect(await once(client, "close")).toEqual([1008, Buffer.from("gateway-shutdown")]);
    expect(connects).toBe(2);
    expect(upgrades).toEqual([
      [route, "edge-fixture", undefined],
      [route, "edge-fixture", undefined],
      [route, "edge-fixture", undefined],
    ]);
  } finally {
    for (const close of cleanup) {
      close();
    }
    https.globalAgent.destroy();
    https.globalAgent = previousAgent;
    ws.close();
    await Promise.all([gateway[Symbol.asyncDispose](), proxy[Symbol.asyncDispose]()]);
  }
});
