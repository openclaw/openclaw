import { createServer } from "node:http";
import type { Socket } from "node:net";
import { captureEnv } from "openclaw/plugin-sdk/test-env";
import { expect, it, onTestFinished, vi } from "vitest";
import { listenOnLoopback } from "../../../test-support/hanging-loopback-server.js";
import { fetchCdpChecked, fetchJson, fetchOk } from "./cdp.helpers.js";

const credentials = "openclaw:browser-cdp-transport-test";
const EXPECTED_AUTHORIZATION = `Basic ${Buffer.from(credentials).toString("base64")}`;

async function startServer(status = 200, streaming = true) {
  const sockets = new Set<Socket>();
  const server = createServer((request, response) => {
    if (request.headers.authorization !== EXPECTED_AUTHORIZATION) {
      response.writeHead(401).end();
      return;
    }

    response.writeHead(status, {
      "content-type": "application/json",
      ...(status === 429 ? { "Retry-After": "8" } : {}),
    });
    if (streaming) {
      response.write('{"Browser":');
    } else {
      response.end(JSON.stringify({ Browser: "OpenClaw transport fixture" }));
    }
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });

  const port = await listenOnLoopback(server);

  onTestFinished(
    () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        sockets.forEach((socket) => socket.destroy());
      }),
  );
  return {
    url: `http://${credentials}@127.0.0.1:${port}/json/version`,
    sockets,
  };
}

const waitFor = (assertion: () => void) => vi.waitFor(assertion, { timeout: 1_250, interval: 20 });

async function expectReleased(server: Awaited<ReturnType<typeof startServer>>) {
  await waitFor(() => expect(server.sockets.size).toBe(0));
}

it("closes every unread streaming response after concurrent status probes", async () => {
  const server = await startServer();
  await Promise.all(Array.from({ length: 8 }, () => fetchOk(server.url, 1_000)));

  await expectReleased(server);
});

it("releases an unread streaming response even when a caller clones it", async () => {
  const server = await startServer();
  const { response, release } = await fetchCdpChecked(server.url, 1_000);
  const clone = response.clone();
  expect(clone.bodyUsed).toBe(false);
  await release();
  await expectReleased(server);
});

it("closes a partially consumed response while its stream reader remains locked", async () => {
  const server = await startServer();
  const { response, release } = await fetchCdpChecked(server.url, 1_000);
  const reader = response.body?.getReader();
  if (!reader) {
    throw new Error("expected the authenticated CDP response to expose a readable stream");
  }
  const readerClosed = reader.closed.catch(() => {});
  const { done, value } = await reader.read();
  expect(done).toBe(false);
  expect(value?.byteLength).toBeGreaterThan(0);
  expect(response.bodyUsed).toBe(true);
  await release();

  await expectReleased(server);
  await readerClosed;
});

it.each([
  { status: 503, error: /HTTP 503/ },
  {
    status: 429,
    error:
      /^Browser service rate limit reached\. Wait at least 8 seconds before another browser request\.$/,
  },
])("closes unread streaming HTTP $status responses", async ({ status, error }) => {
  const server = await startServer(status);
  await expect(fetchCdpChecked(server.url, 1_000)).rejects.toThrow(error);
  await expectReleased(server);
});

it("preserves authenticated CDP JSON responses with tuple headers", async () => {
  const headers: HeadersInit = [["Authorization", EXPECTED_AUTHORIZATION]];
  const server = await startServer(200, false);
  const url = new URL(server.url);
  url.password = "wrong-url-credential";
  await expect(fetchJson(url.toString(), 1_000, { headers })).resolves.toEqual({
    Browser: "OpenClaw transport fixture",
  });
});

const ambientProxyKeys = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "NO_PROXY",
  "no_proxy",
] as const;

async function expectDirectCdpFetchWithoutEnvMutation(
  upper: string | undefined,
  lower: string | undefined,
) {
  const env = captureEnv([...ambientProxyKeys]);
  onTestFinished(() => env.restore());
  let proxyHits = 0;
  const proxy = createServer((_req, res) => {
    proxyHits += 1;
    res.writeHead(502).end("unexpected-proxy");
  });
  const proxyPort = await listenOnLoopback(proxy);
  onTestFinished(
    () =>
      new Promise<void>((resolve, reject) => {
        proxy.close((error) => (error ? reject(error) : resolve()));
      }),
  );
  let observedInFlight: [string | undefined, string | undefined] | undefined;
  const cdp = createServer((_req, res) => {
    observedInFlight = [process.env.NO_PROXY, process.env.no_proxy];
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ Browser: "direct-cdp" }));
  });
  const cdpPort = await listenOnLoopback(cdp);
  onTestFinished(
    () =>
      new Promise<void>((resolve, reject) => {
        cdp.close((error) => (error ? reject(error) : resolve()));
      }),
  );
  for (const key of ambientProxyKeys) {
    delete process.env[key];
  }
  process.env.HTTP_PROXY = `http://127.0.0.1:${proxyPort}`;
  process.env.HTTPS_PROXY = `http://127.0.0.1:${proxyPort}`;
  if (upper !== undefined) {
    process.env.NO_PROXY = upper;
  }
  if (lower !== undefined) {
    process.env.no_proxy = lower;
  }
  await expect(fetchJson(`http://127.0.0.1:${cdpPort}/json/version`, 1_000)).resolves.toEqual({
    Browser: "direct-cdp",
  });
  expect(proxyHits).toBe(0);
  expect(observedInFlight).toEqual([upper, lower]);
  expect([process.env.NO_PROXY, process.env.no_proxy]).toEqual([upper, lower]);
}

it.each([
  ["unset", undefined, undefined],
  ["wildcard on both casings", "*", "*"],
] as const)(
  "connects directly to loopback CDP without mutating ambient NO_PROXY (%s)",
  async (_label, upper, lower) => {
    await expectDirectCdpFetchWithoutEnvMutation(upper, lower);
  },
);

it.skipIf(process.platform === "win32").each([
  ["uppercase wildcard only", "*", undefined],
  ["uppercase wildcard with empty lowercase", "*", ""],
  ["lowercase wildcard with empty uppercase", "", "*"],
] as const)(
  "preserves distinct-casing ambient NO_PROXY during loopback CDP HTTP discovery (%s)",
  async (_label, upper, lower) => {
    await expectDirectCdpFetchWithoutEnvMutation(upper, lower);
  },
);
