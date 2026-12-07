// node --import ./scripts/tsx.mjs scripts/perf/worker-upstream-measure.mts <output-root>
// Five interleaved samples per arm after priming; identical TLS WebSocket traffic.
// Inject 35 ms DNS, 170 ms initial dial and 85 ms per direction (170 ms RTT).
// Bind precedes connect-start by 1,000 ms; proxy creation precedes it by 286 ms.
// Accept lower median/p95 connect wait and exactly one upstream per worker.
import assert from "node:assert/strict";
import { X509Certificate } from "node:crypto";
import dns from "node:dns";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import https from "node:https";
import net from "node:net";
import { loadavg } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { TLSSocket } from "node:tls";
import { WebSocket, WebSocketServer } from "../../packages/gateway-client/src/websocket.js";
import { flushLogger, setLoggerOverride } from "../../src/logging/logger.js";
import {
  NodeWorkerGatewayUpstreams,
  openNodeWorkerGatewayProxy,
} from "../../src/node-host/node-worker-gateway-proxy.js";
import { resolveWorkerConnectionTarget } from "../../src/worker/worker-connection-endpoint.js";
import { TEST_TLS_CERT_PEM, TEST_TLS_KEY_PEM } from "../../test/helpers/tls-fixture.js";

const output = path.resolve(process.argv[2]!);
assert(process.argv[2], "Pass an output directory");
await mkdir(output, { recursive: true });
setLoggerOverride({
  level: "debug",
  consoleLevel: "silent",
  file: path.join(output, "phases.log"),
});
const gateway = https.createServer({ cert: TEST_TLS_CERT_PEM, key: TEST_TLS_KEY_PEM });
const wss = new WebSocketServer({ server: gateway });
let connections = 0;
let reused = false;
wss.on("connection", (peer, req) => {
  connections++;
  reused = req.socket instanceof TLSSocket && req.socket.isSessionReused();
  peer.send("fixture challenge");
});
await once(gateway.listen(0, "127.0.0.1"), "listening");
const address = gateway.address();
assert(address && typeof address === "object");
const peers = new Set<net.Socket>();
const hop = net.createServer((client) => {
  peers.add(client);
  client.pause();
  void delay(170).then(() => {
    if (client.destroyed) {
      return;
    }
    const upstream = net.connect(address.port, "127.0.0.1");
    peers.add(upstream);
    for (const [from, to] of [
      [client, upstream],
      [upstream, client],
    ] as const) {
      from.on("data", (chunk: Buffer) => {
        from.pause();
        void delay(85).then(() => {
          if (!to.destroyed) {
            to.write(chunk);
          }
          from.resume();
        });
      });
      from.on("end", () => {
        void delay(85).then(() => to.end());
      });
      from.on("error", () => to.destroy());
      from.on("close", () => {
        peers.delete(from);
        to.destroy();
      });
    }
    upstream.once("connect", () => client.resume());
  });
});
await once(hop.listen(0, "127.0.0.1"), "listening");
const hopAddress = hop.address();
assert(hopAddress && typeof hopAddress === "object");
const endpoint = {
  kind: "websocket" as const,
  url: `wss://localhost:${hopAddress.port}/__openclaw__/worker`,
  tlsFingerprint: new X509Certificate(TEST_TLS_CERT_PEM).fingerprint256,
};
const previousAgent = https.globalAgent;
https.globalAgent = new https.Agent({
  keepAlive: true,
  family: 4,
  lookup(hostname, options, callback) {
    void delay(35).then(() => dns.lookup(hostname, options, callback));
  },
});
type Measurement = {
  warm: boolean;
  connectWaitMs: number;
  upstreams: number;
  tlsSessionReused: boolean;
};
const rows: Measurement[] = [];
try {
  for (let sample = -1; sample < 5; sample++) {
    for (const warm of sample % 2 === 0 ? [true, false] : [false, true]) {
      const owner = new NodeWorkerGatewayUpstreams({});
      const before = connections;
      const started = performance.now();
      if (warm) {
        owner.prepare("fixture/environment/session/1", endpoint);
      }
      await delay(Math.max(0, 714 - (performance.now() - started)));
      const relay = await openNodeWorkerGatewayProxy(
        endpoint,
        {},
        owner.take("fixture/environment/session/1", endpoint),
      );
      assert(relay);
      try {
        await delay(Math.max(0, 1_000 - (performance.now() - started)));
        const target = resolveWorkerConnectionTarget(relay.endpoint);
        const connectStart = performance.now();
        const worker = new WebSocket(target.url, target.options);
        const challenge = once(worker, "message");
        await once(worker, "open");
        const connectWaitMs = performance.now() - connectStart;
        assert.equal(String((await challenge)[0]), "fixture challenge");
        worker.terminate();
        const row: Measurement = {
          warm,
          connectWaitMs,
          upstreams: connections - before,
          tlsSessionReused: reused,
        };
        assert.equal(row.upstreams, 1);
        if (sample >= 0) {
          rows.push(row);
        }
      } finally {
        relay.close();
        owner.close();
      }
    }
  }
  const summary = [false, true].map((warm) => {
    const values = rows
      .filter((row) => row.warm === warm)
      .map((row) => row.connectWaitMs)
      .toSorted((a, b) => a - b);
    return {
      warm,
      samples: values.length,
      medianMs: values[2],
      p95Ms: values.at(-1),
      minMs: values[0],
    };
  });
  const result = { loadavg: loadavg(), summary, rows };
  await writeFile(path.join(output, "timings.json"), JSON.stringify(result, null, 2) + "\n");
  console.log(JSON.stringify(result, null, 2));
} finally {
  for (const peer of peers) {
    peer.destroy();
  }
  wss.close();
  https.globalAgent.destroy();
  https.globalAgent = previousAgent;
  await Promise.all([
    gateway[Symbol.asyncDispose](),
    new Promise<void>((resolve) => {
      hop.close(() => resolve());
    }),
  ]);
  await flushLogger();
  setLoggerOverride(null);
}
