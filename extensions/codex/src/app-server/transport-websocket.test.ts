import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { type RawData, WebSocketServer } from "openclaw/plugin-sdk/websocket-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CodexAppServerClient } from "./client.js";
import * as processRegistration from "./transport-process-registration.js";
import { codexWebSocketClientOptions, createWebSocketTransport } from "./transport-websocket.js";
import { CODEX_APP_SERVER_VERSION } from "./version.js";

describe("Codex app-server websocket transport", () => {
  const clients: CodexAppServerClient[] = [];
  const transports: Array<ReturnType<typeof createWebSocketTransport>> = [];
  const servers: WebSocketServer[] = [];
  const httpServers: http.Server[] = [];
  const tempDirs: string[] = [];

  function createTransport(url: string) {
    const transport = createWebSocketTransport({
      transport: "websocket",
      command: "codex",
      args: [],
      url,
      headers: {},
    });
    transports.push(transport);
    return transport;
  }

  async function websocketUrl(server: WebSocketServer) {
    await new Promise<void>((resolve) => {
      server.once("listening", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("expected websocket test server port");
    }
    return `ws://127.0.0.1:${address.port}`;
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    for (const client of clients) {
      client.close();
    }
    clients.length = 0;
    for (const transport of transports.splice(0)) {
      transport.kill?.();
      transport.stdin.destroy?.();
    }
    for (const server of servers) {
      for (const socket of server.clients) {
        socket.terminate();
      }
    }
    await Promise.all(
      servers.splice(0).map(
        (server) =>
          new Promise<void>((resolve, reject) => {
            server.close((error) => (error ? reject(error) : resolve()));
          }),
      ),
    );
    await Promise.all(
      httpServers.splice(0).map(
        (server) =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
          }),
      ),
    );
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { force: true, recursive: true })));
  });

  it("allows a large plugin catalog only on an authenticated remote connection", () => {
    const remote = {
      transport: "websocket" as const,
      url: "wss://example.test/codex",
      headers: {},
    };
    // Exercise the real ws options without allocating a giant catalog in CI.
    const options = codexWebSocketClientOptions({ ...remote, authToken: "test" });
    expect(options.maxPayload).toBe(192 * 1024 * 1024);
    expect(options.perMessageDeflate).toBe(false);
    expect(() => codexWebSocketClientOptions(remote)).toThrow(/authToken/);
    expect(
      codexWebSocketClientOptions({ ...remote, url: "ws://127.0.0.1/" }).maxPayload,
    ).toBeUndefined();
    expect(
      codexWebSocketClientOptions({ ...remote, transport: "unix" }).maxPayload,
    ).toBeUndefined();
  });

  it("can speak JSON-RPC over websocket transport", async () => {
    const localRegistration = vi
      .spyOn(processRegistration, "prepareCodexAppServerProcessRegistration")
      .mockRejectedValue(new Error("local inspection unavailable"));
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    servers.push(server);
    const authHeaders: Array<string | undefined> = [];
    server.on("connection", (socket, request) => {
      authHeaders.push(request.headers.authorization);
      socket.on("message", (data) => {
        const message = JSON.parse(rawDataToText(data)) as { id?: number; method?: string };
        if (message.method === "initialize") {
          socket.send(
            JSON.stringify({
              id: message.id,
              result: { userAgent: `openclaw/${CODEX_APP_SERVER_VERSION}` },
            }),
          );
          return;
        }
        if (message.method === "model/list") {
          socket.send(JSON.stringify({ id: message.id, result: { data: [] } }));
        }
      });
    });
    const url = await websocketUrl(server);
    const client = await CodexAppServerClient.start({
      transport: "websocket",
      url,
      authToken: "secret",
    });
    clients.push(client);

    await expect(client.initialize()).resolves.toBeUndefined();
    await expect(client.request("model/list", {})).resolves.toEqual({ data: [] });
    expect(authHeaders).toEqual(["Bearer secret"]);
    expect(localRegistration).not.toHaveBeenCalled();

    const disposedExitHandler = vi.fn();
    client.addTransportExitHandler(disposedExitHandler)();
    const exited = new Promise<void>((resolve) => {
      client.addTransportExitHandler(() => resolve());
    });
    for (const socket of server.clients) {
      socket.close(1001, "server restarting");
    }
    await exited;
    expect.soft(disposedExitHandler).not.toHaveBeenCalled();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(client.closeAndWait({ exitTimeoutMs: 50 })).resolves.toEqual({
        exited: true,
        cleanup: "uncertain",
      });
    }
  });

  it("forces socket shutdown when the peer cannot finish the close handshake", async () => {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    servers.push(server);
    server.once("connection", (socket) => {
      socket.once("message", () => {
        socket.pause();
        socket.send(JSON.stringify({ method: "probe/ready" }));
      });
    });
    await new Promise<void>((resolve) => {
      server.once("listening", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("expected websocket test server port");
    }
    const client = await CodexAppServerClient.start({
      transport: "websocket",
      url: `ws://127.0.0.1:${address.port}`,
    });
    clients.push(client);
    const received = new Promise<void>((resolve) => {
      client.addNotificationHandler(() => resolve());
    });
    client.notify("probe");
    await received;
    await expect(
      client.closeAndWait({ forceKillDelayMs: 10, exitTimeoutMs: 1_000 }),
    ).resolves.toEqual({ exited: true, cleanup: "uncertain" });
  });

  it("keeps an idle remote websocket healthy with protocol-level ping frames", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    servers.push(server);
    let resolveConnected: (() => void) | undefined;
    const connected = new Promise<void>((resolve) => {
      resolveConnected = resolve;
    });
    let resolvePing: (() => void) | undefined;
    const receivedPing = new Promise<void>((resolve) => {
      resolvePing = resolve;
    });
    server.once("connection", (socket) => {
      socket.once("ping", () => resolvePing?.());
      socket.once("message", () => resolveConnected?.());
    });
    const url = await websocketUrl(server);

    const transport = createTransport(url);
    transport.stdin.write("{}\n");
    await connected;

    await vi.advanceTimersByTimeAsync(20_000);
    await expect(receivedPing).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(20_000);

    expect(transport.killed).toBe(false);
  });

  it("closes a remote websocket only after five consecutive unanswered pings", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0, autoPong: false });
    servers.push(server);
    let resolveConnected: (() => void) | undefined;
    const connected = new Promise<void>((resolve) => {
      resolveConnected = resolve;
    });
    let resolvePing: (() => void) | undefined;
    const receivedPing = new Promise<void>((resolve) => {
      resolvePing = resolve;
    });
    server.once("connection", (socket) => {
      socket.once("ping", () => resolvePing?.());
      socket.once("message", () => resolveConnected?.());
    });
    const url = await websocketUrl(server);

    const transport = createTransport(url);
    const exited = new Promise<unknown>((resolve) => {
      transport.once("exit", (code) => resolve(code));
    });
    transport.stdin.write("{}\n");
    await connected;

    await vi.advanceTimersByTimeAsync(20_000);
    await expect(receivedPing).resolves.toBeUndefined();

    for (let missedPongs = 1; missedPongs < 5; missedPongs += 1) {
      await vi.advanceTimersByTimeAsync(20_000);
      expect(transport.killed).toBe(false);
    }
    await vi.advanceTimersByTimeAsync(20_000);

    await expect(exited).resolves.toBe(1006);
    expect(transport.killed).toBe(true);
  });

  it("surfaces a rejected HTTP websocket upgrade", async () => {
    const statusCode = 401;
    const httpServer = http.createServer((_request, response) => {
      response.writeHead(statusCode);
      response.end();
    });
    httpServers.push(httpServer);
    await new Promise<void>((resolve) => {
      httpServer.listen(0, "127.0.0.1", resolve);
    });
    const address = httpServer.address();
    if (!address || typeof address === "string") {
      throw new Error("expected websocket test server port");
    }
    const url = `ws://127.0.0.1:${address.port}`;
    const transport = createTransport(url);
    const connectionError = new Promise<unknown>((resolve) => {
      transport.once("error", (error) => resolve(error));
    });

    await expect(connectionError).resolves.toHaveProperty(
      "message",
      `Unexpected server response: ${statusCode}`,
    );
  });

  it("preserves UTF-8 JSON-RPC bytes split across writable chunks", async () => {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    servers.push(server);
    let resolveConnection: (() => void) | undefined;
    const connected = new Promise<void>((resolve) => {
      resolveConnection = resolve;
    });
    let resolveMessage: ((message: string) => void) | undefined;
    const message = new Promise<string>((resolve) => {
      resolveMessage = resolve;
    });
    server.once("connection", (socket) => {
      socket.once("message", (data) => resolveMessage?.(rawDataToText(data)));
      resolveConnection?.();
    });
    const url = await websocketUrl(server);
    const transport = createTransport(url);
    await connected;
    const frame = Buffer.from('{"jsonrpc":"2.0","method":"😀"}\n');
    const emojiStart = frame.indexOf(Buffer.from("😀"));
    transport.stdin.write(frame.subarray(0, emojiStart + 2));
    transport.stdin.write(frame.subarray(emojiStart + 2));
    await expect(message).resolves.toBe('{"jsonrpc":"2.0","method":"😀"}');
  });

  it("flushes an unterminated JSON-RPC frame when stdin finishes", async () => {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    servers.push(server);
    let resolveMessage: ((message: string) => void) | undefined;
    const message = new Promise<string>((resolve) => {
      resolveMessage = resolve;
    });
    server.once("connection", (socket) => {
      socket.once("message", (data) => resolveMessage?.(rawDataToText(data)));
      socket.send("{}");
    });
    const url = await websocketUrl(server);
    const transport = createTransport(url);
    const clientReady = new Promise<void>((resolve) => {
      transport.stdout.once("data", () => resolve());
    });
    await clientReady;
    transport.stdin.write('{"jsonrpc":"2.0","method":"final"}');
    transport.stdin.end?.();
    await expect(message).resolves.toBe('{"jsonrpc":"2.0","method":"final"}');
  }, 5_000);

  it("can speak JSON-RPC over the canonical unix control socket", async () => {
    const localRegistration = vi
      .spyOn(processRegistration, "prepareCodexAppServerProcessRegistration")
      .mockRejectedValue(new Error("local inspection unavailable"));
    // macOS socket paths must fit sockaddr_un even when the runner nests TMPDIR.
    const tempRoot = process.platform === "darwin" ? "/tmp" : os.tmpdir();
    const tempDir = await mkdtemp(path.join(tempRoot, "openclaw-codex-unix-"));
    tempDirs.push(tempDir);
    const socketPath = path.join(tempDir, "app-server.sock");
    const httpServer = http.createServer();
    httpServers.push(httpServer);
    // Bind before ws forwards HTTP errors, so a listen failure rejects this test.
    await new Promise<void>((resolve, reject) => {
      httpServer.once("error", reject);
      httpServer.listen(socketPath, resolve);
    });
    const server = new WebSocketServer({ server: httpServer });
    servers.push(server);
    const upgradeExtensions: Array<string | undefined> = [];
    server.on("connection", (socket, request) => {
      upgradeExtensions.push(request.headers["sec-websocket-extensions"]);
      socket.on("message", (data) => {
        const message = JSON.parse(rawDataToText(data)) as { id?: number; method?: string };
        if (message.method === "initialize") {
          socket.send(
            JSON.stringify({
              id: message.id,
              result: { userAgent: `openclaw/${CODEX_APP_SERVER_VERSION}` },
            }),
          );
          return;
        }
        if (message.method === "thread/list") {
          socket.send(JSON.stringify({ id: message.id, result: { data: [] } }));
        }
      });
    });

    const client = await CodexAppServerClient.start({
      transport: "unix",
      homeScope: "user",
      url: `unix://${socketPath}`,
    });
    clients.push(client);

    await expect(client.initialize()).resolves.toBeUndefined();
    await expect(client.request("thread/list", {})).resolves.toEqual({ data: [] });
    expect(upgradeExtensions).toEqual([undefined]);
    expect(localRegistration).not.toHaveBeenCalled();
  });
});

function rawDataToText(data: RawData): string {
  if (Array.isArray(data)) {
    return Buffer.concat(data).toString("utf8");
  }
  if (data instanceof ArrayBuffer) {
    return Buffer.from(new Uint8Array(data)).toString("utf8");
  }
  return Buffer.from(data).toString("utf8");
}
