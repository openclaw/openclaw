import { errorMonitor, once } from "node:events";
import http from "node:http";
import net from "node:net";
import { Duplex } from "node:stream";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { createTestPluginServiceScheduler } from "openclaw/plugin-sdk/plugin-test-api";
import type { RealtimeTranscriptionProviderPlugin } from "openclaw/plugin-sdk/realtime-transcription";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { normalizeVoiceCallConfig } from "./config.js";
import { CallManager } from "./manager.js";
import type { VoiceCallProvider } from "./providers/base.js";
import { MockProvider } from "./providers/mock.js";
import { TwilioProvider } from "./providers/twilio.js";
import { createVoiceCallBaseConfig } from "./test-fixtures.js";
import { VoiceCallWebhookServer } from "./webhook.js";
import { RealtimeCallHandler } from "./webhook/realtime-handler.js";
import { makeRequest } from "./webhook/realtime-handler.lifecycle.test-helpers.js";
import { StreamDisconnectGrace } from "./webhook/stream-disconnect-grace.js";

vi.mock("./realtime-transcription.runtime.js", () => ({
  getRealtimeTranscriptionProvider: () => undefined,
  listRealtimeTranscriptionProviders: () => [
    {
      id: "fixture",
      label: "Fixture",
      isConfigured: () => true,
      createSession: (): never => {
        throw new Error("No transcription before a stream start");
      },
    } satisfies RealtimeTranscriptionProviderPlugin,
  ],
}));

function createServer(streaming = false, streamPath = "/voice/stream/realtime") {
  const twilio = { accountSid: "fixture-account", authToken: "fixture-token" };
  const config = normalizeVoiceCallConfig({
    enabled: true,
    provider: streaming ? "twilio" : "mock",
    fromNumber: streaming ? "+15555550100" : undefined,
    twilio: streaming ? twilio : undefined,
    inboundPolicy: "allowlist",
    serve: { bind: "127.0.0.1", path: "/voice/webhook" },
    staleCallReaperSeconds: 0,
    streaming: { enabled: streaming, streamPath: "/voice/stream" },
    realtime: { enabled: !streaming, streamPath },
  });
  config.serve.port = 0;
  const manager = new CallManager(config);
  const server = new VoiceCallWebhookServer(
    createTestPluginServiceScheduler(),
    config,
    manager,
    streaming ? new TwilioProvider(twilio) : new MockProvider(),
  );
  const resolveRegistration = vi.fn((): never => {
    throw new Error("Rejected upgrades must not acquire a provider");
  });
  if (!streaming) {
    server.setRealtimeHandler(
      new RealtimeCallHandler(
        config.realtime,
        manager,
        resolveRegistration,
        config.serve.path,
        server.getStreamDisconnectLifecycle(),
      ),
    );
  }
  return { server, resolveRegistration };
}

function upgradeRequest(path: string) {
  return (
    `GET ${path} HTTP/1.1\r\nHost: localhost\r\n` +
    "Connection: Upgrade\r\nUpgrade: websocket\r\n" +
    "Sec-WebSocket-Version: 13\r\n" +
    "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n"
  );
}

describe("VoiceCallWebhookServer upgrade rejection", () => {
  it("handles a server socket error while the unmatched rejection write is pending", async () => {
    const { server } = createServer();
    const pendingWrite = createDeferred<string>();
    const serverError = createDeferred<Error>();
    const serverClosed = createDeferred<void>();
    let rejectedSocket: Duplex | undefined;
    let releaseWrite: (() => void) | undefined;
    let client: net.Socket | undefined;
    const uncaught: Error[] = [];
    const onUncaught = (error: Error) => {
      uncaught.push(error);
    };
    process.on("uncaughtExceptionMonitor", onUncaught);
    const originalCreateServer = http.createServer.bind(http);
    const createServerSpy = vi.spyOn(http, "createServer").mockImplementation((...args) => {
      const created = originalCreateServer(...args);
      created.prependOnceListener("upgrade", (_request, socket) => {
        rejectedSocket = socket;
        socket.once(errorMonitor, (error: Error) => serverError.resolve(error));
        socket.once("close", () => serverClosed.resolve());
        const writeSpy = vi
          .spyOn(socket, "_write")
          .mockImplementationOnce((chunk: Uint8Array | string, _encoding, callback) => {
            writeSpy.mockRestore();
            releaseWrite = () => callback();
            pendingWrite.resolve(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString());
          });
      });
      return created;
    });
    try {
      const url = new URL(await server.start());
      client = net.connect({ host: url.hostname, port: Number(url.port) });
      client.on("error", () => {});
      await once(client, "connect");
      client.write(upgradeRequest("/voice/stream/realtime-extra/token"));
      expect(await pendingWrite.promise).toBe(
        "HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n",
      );
      if (!rejectedSocket) {
        throw new Error("No rejected server socket");
      }
      expect(rejectedSocket).toMatchObject({ destroyed: false, writableFinished: false });
      expect(rejectedSocket.writableLength).toBeGreaterThan(0);
      const failure = Object.assign(new Error("synthetic rejection transport failure"), {
        code: "ECONNRESET",
      });
      rejectedSocket.destroy(failure);
      expect(await serverError.promise).toBe(failure);
      await serverClosed.promise;
      expect(uncaught).toEqual([]);
    } finally {
      rejectedSocket?.destroy();
      releaseWrite?.();
      client?.destroy();
      await server.stop();
      createServerSpy.mockRestore();
      process.off("uncaughtExceptionMonitor", onUncaught);
    }
  });

  it.each([
    { mode: "root realtime", streaming: false, path: "/token", status: 401, streamPath: "/" },
    {
      mode: "media",
      streaming: true,
      path: "/voice/stream",
      status: 101,
      streamPath: "/voice/stream/realtime",
    },
  ])(
    "leaves a recognized $mode upgrade with its handler",
    async ({ streaming, path, status, streamPath }) => {
      const { server, resolveRegistration } = createServer(streaming, streamPath);
      try {
        const url = new URL(await server.start());
        const response = await new Promise<number | undefined>((resolve, reject) => {
          const request = http.request(new URL(path, url), {
            headers: {
              Connection: "Upgrade",
              Upgrade: "websocket",
              "Sec-WebSocket-Version": "13",
              "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
            },
          });
          request.on("response", (result) => {
            result.resume();
            resolve(result.statusCode);
          });
          request.on("upgrade", (result, socket) => {
            socket.destroy();
            resolve(result.statusCode);
          });
          request.on("error", reject);
          request.setTimeout(2_000, () => request.destroy(new Error("Upgrade timed out")));
          request.end();
        });
        expect(response).toBe(status);
        expect(resolveRegistration).not.toHaveBeenCalled();
      } finally {
        await server.stop();
      }
    },
  );
});

describe("VoiceCallWebhookServer shutdown lifecycle", () => {
  it("waits for owned handlers and shares concurrent stop completion", async () => {
    const config = createVoiceCallBaseConfig({ tunnelProvider: "none" });
    config.serve.port = 0;
    const handlerClosed = createDeferred<void>();
    const handlerClose = vi.fn(() => handlerClosed.promise);
    const delayedHangup = vi.fn(async () => ({ success: true }));
    const server = new VoiceCallWebhookServer(
      createTestPluginServiceScheduler(),
      config,
      {
        getCallByProviderCallId: vi.fn(() => ({ callId: "call-1" })),
        endCall: delayedHangup,
      } as unknown as CallManager,
      {} as VoiceCallProvider,
    );
    server.setRealtimeHandler({
      close: handlerClose,
    } as unknown as RealtimeCallHandler);
    await server.start();
    vi.useFakeTimers();
    const streamLifecycle = server.getStreamDisconnectLifecycle();
    streamLifecycle.connect("provider-call", "stream-1");
    streamLifecycle.disconnect("provider-call", "stream-1");

    const firstStop = server.stop();
    const stopped = vi.fn();
    void firstStop.then(stopped);

    try {
      expect(server.stop()).toBe(firstStop);
      expect(handlerClose).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(2_100);
      expect(stopped).not.toHaveBeenCalled();
      expect(delayedHangup).not.toHaveBeenCalled();
    } finally {
      handlerClosed.resolve();
      await firstStop;
      vi.useRealTimers();
    }
    expect(stopped).toHaveBeenCalledOnce();
  });
});

function rejectedUpgradeHarness(
  closing = false,
  options: { activeSockets?: number; validToken?: boolean } = {},
) {
  const config = normalizeVoiceCallConfig({ realtime: { enabled: true } });
  const resolveRegistration = vi.fn((): never => {
    throw new Error("Rejected upgrades must not acquire a provider");
  });
  const streamDisconnectLifecycle = new StreamDisconnectGrace(() => {});
  const handler = new RealtimeCallHandler(
    config.realtime,
    new CallManager(config),
    resolveRegistration,
    "/voice/webhook",
    streamDisconnectLifecycle,
  );
  const activeSockets = (handler as unknown as { activeSockets: Set<unknown> }).activeSockets;
  for (let index = 0; index < (options.activeSockets ?? 0); index++) {
    activeSockets.add({});
  }
  let tokenPath = "/voice/stream/realtime/invalid-token";
  if (options.validToken) {
    const { token } = handler.issueStreamSession({
      providerName: "twilio",
      callId: "CA-socket-cap",
      direction: "inbound",
    });
    tokenPath = `${handler.getStreamPathPattern()}/${token}`;
  }
  let flush = () => {};
  let response = "";
  const socket = new Duplex({
    read() {},
    write(chunk: Buffer, _encoding, callback) {
      response += chunk.toString();
      flush = callback;
    },
  });
  const shutdown = createDeferred<void>();
  const pendingClose = closing ? handler.close(shutdown.promise) : undefined;
  onTestFinished(async () => {
    flush();
    socket.destroy();
    shutdown.resolve();
    activeSockets.clear();
    try {
      await pendingClose;
      await handler.close();
    } finally {
      streamDisconnectLifecycle.close();
    }
  });
  return {
    handler,
    resolveRegistration,
    socket,
    flush: () => flush(),
    response: () => response,
    reject: () => handler.handleWebSocketUpgrade(makeRequest(tokenPath), socket, Buffer.alloc(0)),
  };
}

describe("realtime upgrade rejection", () => {
  it.each([
    [401, "Unauthorized"],
    [503, "Service Unavailable"],
  ] as const)(
    "flushes HTTP %s before closing without acquiring a provider",
    async (status, reason) => {
      const { resolveRegistration, socket, response, flush, reject } = rejectedUpgradeHarness(
        status === 503,
      );
      const closed = once(socket, "close");
      reject();
      expect(response()).toBe(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\n\r\n`);
      expect(socket.destroyed).toBe(false);
      expect(resolveRegistration).not.toHaveBeenCalled();
      flush();
      await closed;
      expect(socket.destroyed).toBe(true);
    },
  );

  it("owns raw socket errors while rejection bytes are buffered", async () => {
    const { socket, reject } = rejectedUpgradeHarness();
    reject();
    expect(() => socket.emit("error", new Error("synthetic raw socket failure"))).not.toThrow();
    expect(socket.destroyed).toBe(true);
  });

  it("rejects a valid-stream upgrade when the active socket cap is reached", async () => {
    const { handler, socket, response, flush, reject } = rejectedUpgradeHarness(false, {
      activeSockets: 10,
      validToken: true,
    });
    const pendingTokens = (handler as unknown as { pendingStreamTokens: Map<string, unknown> })
      .pendingStreamTokens;
    const closed = once(socket, "close");
    reject();
    expect(response()).toBe("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
    expect(pendingTokens.size).toBe(1);
    flush();
    await closed;
  });

  it("keeps a valid stream credential pending when the WebSocket handshake fails", () => {
    const { handler, response, reject } = rejectedUpgradeHarness(false, {
      validToken: true,
    });
    const pendingTokens = (handler as unknown as { pendingStreamTokens: Map<string, unknown> })
      .pendingStreamTokens;
    reject();
    expect(response()).toContain("HTTP/1.1 405 Method Not Allowed");
    expect(pendingTokens.size).toBe(1);
  });
});
