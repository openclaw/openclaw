import { once } from "node:events";
import {
  request as httpRequest,
  createServer as createHttpServer,
  IncomingMessage,
  ServerResponse,
  type Server,
} from "node:http";
import net, { Socket, type AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { createDeferredCore } from "../shared/deferred.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db-cache.js";
import { resolveDebugProxySettings } from "./env.js";
import { startDebugProxyServer } from "./proxy-server.js";
import { createDebugProxyCaptureReaderAsync } from "./store-readonly.async.js";

vi.mock("./ca.js", () => ({
  ensureDebugProxyCa: async () => ({ certPath: "test", keyPath: "test" }),
}));

const cleanup: Array<() => void | Promise<void>> = [];

function originalMethod<Owner, Key extends keyof Owner>(owner: Owner, key: Key) {
  return owner[key];
}

async function startProxy(host?: string) {
  const testRoot = tempDirs.make("openclaw-debug-proxy-server-");
  vi.stubEnv("OPENCLAW_STATE_DIR", testRoot);
  const settings = {
    ...resolveDebugProxySettings({ OPENCLAW_STATE_DIR: testRoot }),
    enabled: true,
    sessionId: "debug-proxy-server-test",
    sourceProcess: "test",
  };
  const proxy = await startDebugProxyServer({ settings, host });
  cleanup.push(proxy.stop);
  const events = () =>
    createDebugProxyCaptureReaderAsync({ env: process.env }).getSessionEvents(
      settings.sessionId,
      20,
    );
  const captured = async () => {
    await proxy.stop();
    return events();
  };
  return { proxy, events, captured };
}

async function listenOrigin(server: Server, path = "") {
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  const stop = () =>
    new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  cleanup.push(stop);
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`,
  };
}

async function startOrigin(responseBody = "ok", responseHeaders?: Record<string, string>) {
  let receivedBody = "";
  let requests = 0;
  const server = createHttpServer((req, res) => {
    requests++;
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      receivedBody += chunk;
    });
    req.on("end", () => respond(res, responseBody, responseHeaders));
  });
  return {
    ...(await listenOrigin(server, "/capture")),
    receivedRequestBody: () => receivedBody,
    requestCount: () => requests,
    responseBody,
  };
}

function respond(res: ServerResponse, body: string, headers?: Record<string, string>) {
  res.writeHead(200, {
    "content-length": Buffer.byteLength(body),
    "content-type": "text/plain; charset=utf-8",
    ...headers,
  });
  res.end(body);
}

async function startResponseErrorOrigin() {
  const server = createHttpServer((req, res) => {
    if (req.url === "/before-headers") {
      res.socket?.destroy();
      return;
    }
    if (req.url === "/after-headers") {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.flushHeaders();
      res.write("partial");
      setTimeout(() => res.socket?.destroy(), 50);
      return;
    }
    respond(res, "ok");
  });
  return listenOrigin(server);
}

type ProxyClientOptions = {
  headers?: Record<string, string>;
  abortAfterBytes?: number;
  abortWithReset?: boolean;
  signal?: AbortSignal;
  streaming?: boolean;
};

async function getThroughProxy(
  proxyUrl: string,
  targetUrl: string,
  requestBody?: string,
  options: ProxyClientOptions = {},
) {
  const req = httpRequest(proxyUrl, {
    path: targetUrl,
    method: requestBody === undefined ? "GET" : "POST",
    headers: {
      connection: "close",
      ...(requestBody === undefined
        ? {}
        : {
            "content-length": Buffer.byteLength(requestBody),
            "content-type": "text/plain; charset=utf-8",
          }),
      ...options.headers,
    },
  });
  const chunks: Buffer[] = [];
  let response: IncomingMessage | undefined;
  let aborted = false,
    bodyBytes = 0,
    failure: Error | undefined;
  req.on("error", (error) => {
    failure ??= error;
  });
  const abort = () => {
    aborted = true;
    if (options.abortWithReset && response?.socket) {
      response.socket.resetAndDestroy();
    } else {
      req.destroy();
    }
  };
  const timeout = options.streaming
    ? setTimeout(() => {
        failure = new Error("slow proxy client timed out");
        req.destroy(failure);
      }, 15000)
    : undefined;
  options.signal?.addEventListener("abort", abort, { once: true });
  try {
    const received = once(req, "response");
    if (options.signal?.aborted) {
      abort();
    }
    req.end(requestBody);
    [response] = await received;
    for await (const chunk of response!) {
      bodyBytes += chunk.length;
      if (!options.streaming) {
        chunks.push(chunk);
      }
      if (options.abortAfterBytes !== undefined && bodyBytes >= options.abortAfterBytes) {
        abort();
      }
    }
  } catch (error) {
    if (!failure) {
      failure = error instanceof Error ? error : new Error(String(error));
    }
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener("abort", abort);
  }
  if (failure && options.streaming && !aborted) {
    throw failure;
  }
  return {
    body: Buffer.concat(chunks).toString(),
    complete: response?.complete ?? false,
    statusCode: response?.statusCode,
    statusLine:
      response && `HTTP/${response.httpVersion} ${response.statusCode} ${response.statusMessage}`,
    errorMessage: failure?.message,
    aborted,
    bodyBytes,
  };
}

async function startStreamingProxyOrigin(responseBodyBytes: number, holdOpen = false) {
  const state = {
    closedResponses: 0,
    finishedResponses: 0,
  };
  const responseClosed = createDeferredCore();
  const chunk = Buffer.alloc(64 * 1024, "x");
  const server = createHttpServer((req, res) => {
    req.resume();
    if (req.url === "/healthy") {
      respond(res, "ok");
      return;
    }

    // Keep one byte unsent in abort cases, regardless of how much TCP buffering accepts.
    res.writeHead(200, {
      "content-length": responseBodyBytes + (holdOpen ? 1 : 0),
      "content-type": "text/plain; charset=utf-8",
    });
    const body = Readable.from(
      (function* () {
        for (let offset = 0; offset < responseBodyBytes; offset += chunk.length) {
          yield chunk.subarray(0, Math.min(chunk.length, responseBodyBytes - offset));
        }
      })(),
    );
    res.on("close", () => {
      body.destroy();
      state.closedResponses++;
      responseClosed.resolve();
    });
    res.on("finish", () => {
      state.finishedResponses++;
    });

    body.pipe(res, { end: !holdOpen });
  });

  return {
    ...(await listenOrigin(server)),
    responseClosed: responseClosed.promise,
    state,
  };
}

async function startConnectProxy(connectTarget: string) {
  const upstream = new Socket();
  const openingTimeout = vi.spyOn(upstream, "setTimeout");
  const connected = createDeferredCore<{ hostname: string; port: number }>();
  vi.spyOn(net, "connect").mockImplementation(((
    port: number,
    hostname: string,
    onConnect: () => void,
  ) => {
    connected.resolve({ hostname, port });
    upstream.once("connect", onConnect);
    return upstream;
  }) as typeof net.connect);
  const { proxy, captured } = await startProxy();
  cleanup.push(() => {
    upstream.destroy();
  });
  const address = new URL(proxy.proxyUrl);
  const socket = new Socket();
  cleanup.push(() => {
    socket.destroy();
  });
  socket.on("error", () => {});
  const opened = once(socket, "connect");
  socket.connect(Number(address.port), address.hostname);
  await opened;
  socket.write(`CONNECT ${connectTarget} HTTP/1.1\r\nHost: ${connectTarget}\r\n\r\n`);
  return {
    proxy,
    captured,
    upstream,
    client: socket,
    connected: connected.promise,
    openingTimeout,
  };
}

afterEach(async () => {
  for (const stop of cleanup.splice(0).toReversed()) {
    await stop();
  }
  vi.restoreAllMocks();
  await closeOpenClawStateDatabaseAsync();
  vi.unstubAllEnvs();
});
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

describe("startDebugProxyServer", () => {
  it("masks a short request credential only in its exchange's stored previews and headers", async () => {
    // The preview ends two bytes into the second occurrence.
    const padding = ".".repeat(8192 - "mint".length - 2);
    const origin = await startOrigin(`mint${padding}mint tail`, { "x-backend-note": "color mint" });
    const { proxy, captured } = await startProxy();
    const requestBody = "select mint";
    for (const flow of ["credential", "ordinary"]) {
      const response = await getThroughProxy(proxy.proxyUrl, `${origin.url}/${flow}`, requestBody, {
        headers: {
          "x-trace-id": "trace mint",
          "content-type": "text/plain; id=mint",
          ...(flow === "credential" ? { authorization: "Bearer mint" } : {}),
        },
      });
      expect(response.body).toBe(origin.responseBody);
    }
    expect(origin.receivedRequestBody()).toBe(requestBody.repeat(2));

    const events = await captured();
    for (const [flow, value, suffix] of [
      ["credential", "***", "***"],
      ["ordinary", "mint", "mi"],
    ]) {
      const rows = events.filter((event) => event.path === `/capture/${flow}`);
      const request = rows.find((event) => event.kind === "request");
      expect(JSON.parse(String(request?.headersJson))).toMatchObject({
        "x-trace-id": `trace ${value}`,
        "content-type": `text/plain; id=${value}`,
      });
      expect(request?.dataText).toBe(`select ${value}`);
      const response = rows.find((event) => event.kind === "response");
      expect(response?.dataText).toBe(`${value}${padding}${suffix}`);
      expect(JSON.parse(String(response?.headersJson))["x-backend-note"]).toBe(`color ${value}`);
    }
  });

  it.each(["127.0.0.1", "::1"])("forwards and captures UTF-8 on %s", async (host) => {
    const origin = await startOrigin(`${"r".repeat(8191)}😀tail`);
    const { proxy, captured } = await startProxy(host);
    const requestBody = `${"q".repeat(8191)}étail`;

    const response = await getThroughProxy(proxy.proxyUrl, origin.url, requestBody);

    expect(origin.receivedRequestBody()).toBe(requestBody);
    expect(response).toMatchObject({ body: origin.responseBody, complete: true });
    const events = await captured();
    for (const { kind, body, prefix } of [
      { kind: "request", body: requestBody, prefix: "q" },
      { kind: "response", body: origin.responseBody, prefix: "r" },
    ]) {
      const event = events.find((candidate) => candidate.kind === kind);
      expect(event?.dataText).toBe(prefix.repeat(8191));
      expect(JSON.parse(String(event?.metaJson))).toMatchObject({
        bodyBytes: Buffer.byteLength(body),
        capturePreviewBytes: 8192,
        captureTruncated: true,
      });
    }
  });

  it("pauses the upstream response while downstream forwarding is backpressured", async () => {
    const responseBodyBytes = 16 * 1024 * 1024;
    const origin = await startStreamingProxyOrigin(responseBodyBytes);
    const { proxy, captured } = await startProxy();
    const targetUrl = `${origin.url}/capture`;
    const originPort = Number(new URL(origin.url).port);
    const abortController = new AbortController();
    const firstDrain = createDeferredCore();
    let isUpstreamPaused: (() => boolean) | undefined;
    let waitingForDrain = false;
    let bytesReadWhileBackpressured = 0;
    const drainStates: { pausedBefore: boolean | undefined; pausedAfter: boolean | undefined }[] =
      [];
    const callOn = originalMethod(IncomingMessage.prototype, "on");
    vi.spyOn(IncomingMessage.prototype, "on").mockImplementation(function (
      this: IncomingMessage,
      ...args: Parameters<IncomingMessage["on"]>
    ) {
      if (args[0] === "data" && this.statusCode === 200 && this.socket.remotePort === originPort) {
        isUpstreamPaused = () => this.isPaused();
        // Origin writes include TCP buffering; count bytes at the proxy's reader.
        callOn.call(this, "data", (chunk: Buffer | string) => {
          if (waitingForDrain) {
            bytesReadWhileBackpressured += Buffer.byteLength(chunk);
          }
        });
      }
      return callOn.call(this, ...args);
    });
    const callWrite = originalMethod(ServerResponse.prototype, "write");
    vi.spyOn(ServerResponse.prototype, "write").mockImplementation(function (
      this: ServerResponse,
      ...args: Parameters<ServerResponse["write"]>
    ) {
      const accepted = callWrite.call(this, ...args);
      if (this.req.url === targetUrl && !accepted) {
        waitingForDrain = true;
      }
      return accepted;
    });
    const callEmit = originalMethod(ServerResponse.prototype, "emit");
    vi.spyOn(ServerResponse.prototype, "emit").mockImplementation(function (
      this: ServerResponse,
      ...args: Parameters<ServerResponse["emit"]>
    ) {
      if (this.req.url !== targetUrl || args[0] !== "drain" || !waitingForDrain) {
        return callEmit.call(this, ...args);
      }
      // A later promise callback may already see the next pause/drain cycle.
      const pausedBefore = isUpstreamPaused?.();
      waitingForDrain = false;
      const emitted = callEmit.call(this, ...args);
      drainStates.push({ pausedBefore, pausedAfter: isUpstreamPaused?.() });
      firstDrain.resolve();
      return emitted;
    });
    const forwarding = getThroughProxy(proxy.proxyUrl, targetUrl, undefined, {
      streaming: true,
      signal: abortController.signal,
    });
    cleanup.push(async () => {
      abortController.abort();
      await Promise.allSettled([forwarding]);
    });
    await Promise.race([firstDrain.promise, forwarding]);
    expect(drainStates[0]).toEqual({ pausedBefore: true, pausedAfter: false });
    const forwarded = await forwarding;

    expect(forwarded).toMatchObject({
      aborted: false,
      bodyBytes: responseBodyBytes,
      statusLine: "HTTP/1.1 200 OK",
    });
    expect(bytesReadWhileBackpressured).toBe(0);
    expect(drainStates.every((state) => state.pausedBefore && !state.pausedAfter)).toBe(true);
    const captureEvents = (await captured()).filter((event) => event.path === "/capture");
    expect(captureEvents.filter((event) => event.kind === "error")).toEqual([]);
    expect(captureEvents.filter((event) => event.kind === "response")).toEqual([
      expect.objectContaining({ direction: "inbound", status: 200 }),
    ]);
  });

  it.each([false, true])(
    "closes upstream and captures one error on downstream abort (reset=%s)",
    async (abortWithReset) => {
      const origin = await startStreamingProxyOrigin(64 * 1024, true);
      const { proxy, events, captured } = await startProxy();

      // Start the async reader before the bounded abort assertions measure cleanup.
      await events();
      const aborted = await getThroughProxy(proxy.proxyUrl, `${origin.url}/capture`, undefined, {
        streaming: true,
        abortAfterBytes: 64 * 1024,
        abortWithReset,
      });

      expect(aborted).toMatchObject({
        aborted: true,
        statusLine: "HTTP/1.1 200 OK",
      });
      expect(aborted.bodyBytes).toBeGreaterThanOrEqual(64 * 1024);

      await origin.responseClosed;
      expect(origin.state).toEqual({ closedResponses: 1, finishedResponses: 0 });

      const healthy = await getThroughProxy(proxy.proxyUrl, `${origin.url}/healthy`);
      expect(healthy).toMatchObject({ body: "ok", complete: true, statusCode: 200 });
      const recorded = await captured();
      const captureEvents = recorded.filter((event) => event.path === "/capture");
      const capturedRequest = captureEvents.find((event) => event.kind === "request");
      expect(capturedRequest).toBeDefined();
      expect(captureEvents.filter((event) => event.kind === "error")).toEqual([
        expect.objectContaining({
          direction: "local",
          errorText: abortWithReset
            ? expect.any(String)
            : "Downstream response closed before completion",
          flowId: capturedRequest?.flowId,
        }),
      ]);
      expect(captureEvents.filter((event) => event.kind === "response")).toEqual([]);
      expect(
        recorded.filter((event) => event.path === "/healthy" && event.kind === "error"),
      ).toEqual([]);
    },
  );

  it.each([
    ["before-headers", "Bad Gateway\n", true, 502, "local"],
    ["after-headers", "partial", false, 200, "inbound"],
  ] as const)(
    "survives an upstream failure %s",
    async (path, body, complete, statusCode, direction) => {
      const origin = await startResponseErrorOrigin();
      const { proxy, captured } = await startProxy();

      const failed = await getThroughProxy(proxy.proxyUrl, `${origin.url}/${path}`);
      expect(failed).toMatchObject({ body, complete, statusCode });
      if (!complete) {
        expect(failed.errorMessage).toBeDefined();
      }

      const healthy = await getThroughProxy(proxy.proxyUrl, `${origin.url}/healthy`);
      expect(healthy).toMatchObject({ body: "ok", complete: true, statusCode: 200 });
      expect(await captured()).toContainEqual(
        expect.objectContaining({ direction, kind: "error" }),
      );
    },
  );

  it.each(["timeout", "connected"])("settles CONNECT opening on %s", async (outcome) => {
    const { captured, upstream, client, connected, openingTimeout } =
      await startConnectProxy("example.com:443");
    let response = "";
    client.setEncoding("utf8");
    client.on("data", (chunk) => {
      response += chunk.toString();
    });
    const clientClosed = new Promise<void>((resolve) => {
      client.once("close", resolve);
    });

    await expect(connected).resolves.toMatchObject({ hostname: "example.com", port: 443 });
    expect(openingTimeout).toHaveBeenCalledWith(30_000, expect.any(Function));
    if (outcome === "connected") {
      upstream.emit("connect");
      expect(openingTimeout).toHaveBeenCalledWith(0);
      expect(upstream.listenerCount("timeout")).toBe(0);
      return;
    }
    upstream.emit("timeout");
    await clientClosed;

    expect(response).toContain("504 Gateway Timeout");
    expect(response).toContain("Gateway Timeout\n");
    expect(upstream.destroyed).toBe(true);
    expect(await captured()).toContainEqual(
      expect.objectContaining({
        direction: "local",
        errorText: "CONNECT upstream opening timed out after 30000ms of inactivity",
        kind: "error",
        protocol: "connect",
      }),
    );
  });
});

async function requestRawThroughProxy(proxyUrl: string, request: string): Promise<string> {
  const proxy = new URL(proxyUrl);
  const socket = new Socket();
  let data = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk) => {
    data += chunk.toString();
  });
  const opened = once(socket, "connect");
  socket.connect(Number(proxy.port), proxy.hostname);
  await opened;
  socket.write(request);
  await once(socket, "end");
  socket.destroy();
  return data;
}

describe("debug proxy managed-proxy direct upstream policy", () => {
  function expectForbidden(response: string) {
    expect(response).toContain("403 Forbidden");
    expect(response).toContain("Connection: close");
    expect(response).toContain("Debug proxy direct upstream forwarding is disabled");
  }

  beforeEach(() => {
    vi.stubEnv("OPENCLAW_PROXY_ACTIVE", undefined);
    vi.stubEnv("OPENCLAW_DEBUG_PROXY_ALLOW_DIRECT_CONNECT_WITH_MANAGED_PROXY", undefined);
  });

  it.each([false, true])("gates direct HTTP upstreams on diagnostic override=%s", async (allow) => {
    vi.stubEnv("OPENCLAW_PROXY_ACTIVE", "1");
    if (allow) {
      vi.stubEnv("OPENCLAW_DEBUG_PROXY_ALLOW_DIRECT_CONNECT_WITH_MANAGED_PROXY", "1");
    }
    const origin = await startOrigin();
    const { proxy } = await startProxy();
    const target = new URL(origin.url);
    const response = await requestRawThroughProxy(
      proxy.proxyUrl,
      `GET ${target.href} HTTP/1.1\r\nHost: ${target.host}\r\nConnection: close\r\n\r\n`,
    );
    if (allow) {
      expect(response).toContain("200 OK");
      expect(response).toContain("ok");
    } else {
      expectForbidden(response);
    }
    expect(origin.requestCount()).toBe(allow ? 1 : 0);
  });

  it.each(["example.com:443", "[::1]:8443"])(
    "rejects CONNECT to %s under managed proxy policy after parsing the target",
    async (target) => {
      process.env["OPENCLAW_PROXY_ACTIVE"] = "true";
      const { proxy, captured } = await startProxy();
      const response = await requestRawThroughProxy(
        proxy.proxyUrl,
        `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\nX-Trace-Id: trace mint\r\nProxy-Authorization: Bearer mint\r\n\r\n`,
      );
      expectForbidden(response);
      expect(response).not.toContain("400 Bad Request");
      const connect = (await captured()).find((event) => event.kind === "connect");
      expect(JSON.parse(String(connect?.headersJson))).toMatchObject({
        "proxy-authorization": "[REDACTED]",
        "x-trace-id": "trace ***",
      });
    },
  );

  it.each(["[::1]:99999", "api.openai.com:1e3", "api.openai.com:0x50"])(
    "rejects invalid CONNECT target %s",
    async (connectTarget) => {
      const { proxy } = await startProxy();
      const response = await requestRawThroughProxy(
        proxy.proxyUrl,
        `CONNECT ${connectTarget} HTTP/1.1\r\nHost: ${connectTarget}\r\n\r\n`,
      );

      expect(response).toContain("400 Bad Request");
    },
  );

  it("rejects malformed relative-form HTTP proxy targets before upstream handling", async () => {
    const { proxy } = await startProxy();
    const response = await requestRawThroughProxy(
      proxy.proxyUrl,
      "GET /capture HTTP/1.1\r\nHost: [\r\nConnection: close\r\n\r\n",
    );

    expect(response).toContain("400 Bad Request");
    expect(response).toContain("Connection: close");
    expect(response).toContain("Invalid proxy target URL");
  });
});
