import { X509Certificate } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { expect, it } from "vitest";
import {
  WebSocket,
  WebSocketServer,
} from "../../packages/gateway-client/src/websocket.test-support.js";
import { TEST_TLS_CERT_PEM, TEST_TLS_KEY_PEM } from "../../test/helpers/tls-fixture.js";
import { resolveWorkerConnectionTarget } from "../worker/worker-connection-endpoint.js";
import { NodeWorkerGatewayProxy } from "./node-worker-gateway-proxy.js";
import { listen } from "./node-worker-transfer-client.test-support.js";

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
      if (!binary && data.toString() === "stop") {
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
  const routes = new NodeWorkerGatewayProxy(proxyEnv);
  const endpoint = {
    kind: "websocket" as const,
    url: "wss://" + host + route,
    tlsFingerprint: new X509Certificate(TEST_TLS_CERT_PEM).fingerprint256,
    cloudflareAccess: { clientId: "edge-id", clientSecret: "edge-fixture" },
  };
  const dial = async (target = endpoint, suffix = "") => {
    const routed = await routes.route(target);
    expect(routed).toEqual({ kind: "unix", socketPath: expect.any(String) });
    const { url, options } = resolveWorkerConnectionTarget(routed);
    return new WebSocket(url + suffix, options);
  };
  const previousAgent = https.globalAgent;
  try {
    // Merely setting HTTPS_PROXY must not activate a proxy the host isn't using.
    https.globalAgent = new https.Agent();
    await expect(once(await dial(), "open")).rejects.toThrow("502");
    https.globalAgent.destroy();
    https.globalAgent = new https.Agent({ proxyEnv });
    const bypass = await dial({ ...endpoint, url: "wss://127.0.0.1:" + gatewayPort + route });
    await once(bypass, "open");
    bypass.close();
    expect(connects).toBe(0);
    await expect(once(await dial(endpoint, "admin"), "open")).rejects.toThrow("404");
    await expect(
      once(await dial({ ...endpoint, tlsFingerprint: "ab".repeat(32) }), "open"),
    ).rejects.toThrow("502");
    expect(upgrades).toHaveLength(1);
    const client = await dial();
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
    ]);
  } finally {
    await routes.close();
    https.globalAgent.destroy();
    https.globalAgent = previousAgent;
    ws.close();
    await Promise.all([gateway[Symbol.asyncDispose](), proxy[Symbol.asyncDispose]()]);
  }
});
