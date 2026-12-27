import { X509Certificate } from "node:crypto";
import { EventEmitter } from "node:events";
import { Agent as HttpAgent } from "node:http";
import { Agent as HttpsAgent } from "node:https";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { checkServerIdentity } from "node:tls";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { type ClientOptions, WebSocket } from "openclaw/plugin-sdk/websocket-runtime";
import type { CodexTimeoutConfig } from "./config-contracts.shared.js";
import { resolveCodexAppServerUserHomeDir, type CodexAppServerStartOptions } from "./config.js";
import type { CodexAppServerTransport } from "./transport.js";
import { codexWebSocketDataToBuffer } from "./websocket-data.js";

const WEBSOCKET_HANDSHAKE_TIMEOUT_MS = 10_000;
const WEBSOCKET_PING_INTERVAL_MS = 20_000;
const WEBSOCKET_PONG_TIMEOUT_MS = 20_000;
const MAX_CONSECUTIVE_MISSED_WEBSOCKET_PONGS = 5;

export function isCodexWebSocketOpenFailure(error: unknown): boolean {
  const seen = new Set<Error>();
  let current = error;
  while (current instanceof Error && !seen.has(current)) {
    seen.add(current);
    if ("code" in current && current.code === "CODEX_APP_SERVER_WEBSOCKET_OPEN_FAILED") {
      return true;
    }
    current = current.cause;
  }
  return false;
}

export function createWebSocketTransport(
  options: CodexAppServerStartOptions,
  config?: CodexTimeoutConfig,
): CodexAppServerTransport {
  if (!options.url) {
    throw new Error(
      "codex app-server websocket transport requires plugins.entries.codex.config.appServer.url",
    );
  }
  const events = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const headers = {
    ...options.headers,
    ...(options.authToken ? { Authorization: `Bearer ${options.authToken}` } : {}),
  };
  const websocketOptions: ClientOptions = {
    headers,
    perMessageDeflate: false,
    ...(options.transport === "websocket"
      ? {
          handshakeTimeout: resolveTimeoutMs(
            "plugin.codex.transport.websocket-handshake",
            WEBSOCKET_HANDSHAKE_TIMEOUT_MS,
            config,
          ),
        }
      : {}),
  };
  if (options.tlsPeerCertificate !== undefined) {
    const pem = options.tlsPeerCertificate.trim();
    if (
      options.transport !== "websocket" ||
      new URL(options.url).protocol !== "wss:" ||
      pem.length > 16384 ||
      !/^-----BEGIN CERTIFICATE-----[\r\n]+[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----$/u.test(pem)
    ) {
      throw new Error("tlsPeerCertificate requires a WSS endpoint and one PEM certificate");
    }
    const admitted = new X509Certificate(pem);
    websocketOptions.agent = new HttpsAgent({
      ca: pem,
      keepAlive: false,
      maxCachedSessions: 0,
      allowPartialTrustChain: true,
      rejectUnauthorized: true,
      checkServerIdentity: (host, peer) =>
        checkServerIdentity(host, peer) ??
        (admitted.raw.equals(peer.raw)
          ? undefined
          : new Error("Codex app-server TLS peer changed")),
    });
  }
  const unixSocketPath = resolveCodexAppServerUnixSocketPath(options);
  const unixAgentOptions = { socketPath: unixSocketPath, keepAlive: false };
  const socket = unixSocketPath
    ? new WebSocket("ws://localhost/", {
        ...websocketOptions,
        agent: new HttpAgent(unixAgentOptions),
      })
    : new WebSocket(options.url, websocketOptions);
  const pendingFrames: string[] = [];
  const stdinDecoder = new StringDecoder("utf8");
  let pendingLine = "";
  let opened = false;
  let killed = false;
  let exitCode: number | null = null;
  let pingTimeout: NodeJS.Timeout | undefined;
  let pongTimeout: NodeJS.Timeout | undefined;
  let expectedPong: Buffer | undefined;
  let consecutiveMissedPongs = 0;
  let heartbeatSequence = 0;

  const clearConnectionHealthTimers = () => {
    clearTimeout(pingTimeout);
    pingTimeout = undefined;
    clearTimeout(pongTimeout);
    pongTimeout = undefined;
    expectedPong = undefined;
  };

  const sendHeartbeatPing = () => {
    if (socket.readyState !== WebSocket.OPEN || pongTimeout) {
      return;
    }

    const payload = Buffer.from(`openclaw-codex-${++heartbeatSequence}`);
    expectedPong = payload;
    pongTimeout = setTimeout(
      () => {
        pongTimeout = undefined;
        expectedPong = undefined;
        consecutiveMissedPongs += 1;
        if (consecutiveMissedPongs >= MAX_CONSECUTIVE_MISSED_WEBSOCKET_PONGS) {
          socket.terminate();
          return;
        }
        sendHeartbeatPing();
      },
      resolveTimeoutMs("plugin.codex.transport.websocket-pong", WEBSOCKET_PONG_TIMEOUT_MS, config),
    );
    pongTimeout.unref();
    socket.ping(payload, undefined, (error) => {
      if (error) {
        socket.terminate();
      }
    });
  };

  const scheduleHeartbeatPing = () => {
    if (
      options.transport !== "websocket" ||
      socket.readyState !== WebSocket.OPEN ||
      pingTimeout ||
      pongTimeout
    ) {
      return;
    }
    pingTimeout = setTimeout(() => {
      pingTimeout = undefined;
      sendHeartbeatPing();
    }, WEBSOCKET_PING_INTERVAL_MS);
    pingTimeout.unref();
  };

  const recordConnectionActivity = () => {
    consecutiveMissedPongs = 0;
    clearTimeout(pongTimeout);
    pongTimeout = undefined;
    expectedPong = undefined;
    scheduleHeartbeatPing();
  };

  const sendFrame = (frame: string) => {
    const trimmed = frame.trim();
    if (!trimmed) {
      return;
    }
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(trimmed);
      return;
    }
    pendingFrames.push(trimmed);
  };

  socket.once("open", () => {
    opened = true;
    for (const frame of pendingFrames.splice(0)) {
      socket.send(frame);
    }
    scheduleHeartbeatPing();
  });
  socket.on("pong", (payload) => {
    if (expectedPong?.equals(payload)) {
      recordConnectionActivity();
    }
  });
  socket.once("error", (error) => {
    clearConnectionHealthTimers();
    const code = "code" in error ? error.code : undefined;
    if (
      options.transport === "websocket" &&
      !opened &&
      (code === "ECONNREFUSED" ||
        code === "ECONNRESET" ||
        code === "ETIMEDOUT" ||
        error.message === "Opening handshake has timed out")
    ) {
      events.emit(
        "error",
        Object.assign(new Error(error.message, { cause: error }), {
          code: "CODEX_APP_SERVER_WEBSOCKET_OPEN_FAILED",
        }),
      );
      return;
    }
    events.emit("error", error);
  });
  socket.once("close", (code, reason) => {
    clearConnectionHealthTimers();
    killed = true;
    exitCode = code;
    events.emit("exit", code, reason.toString("utf8"));
  });
  socket.on("message", (data) => {
    if (options.transport === "websocket") {
      recordConnectionActivity();
    }
    const frame = codexWebSocketDataToBuffer(data);
    const writable = stdout.write(frame);
    const delimited = frame.at(-1) === 10 || stdout.write(Buffer.from("\n"));
    if (!writable || !delimited) {
      socket.pause();
    }
  });

  stdout.on("drain", () => {
    if (socket.readyState === WebSocket.OPEN) {
      socket.resume();
    }
  });

  const stdin = new Writable({
    write(chunk, _encoding, callback) {
      pendingLine += stdinDecoder.write(chunk);
      const lines = pendingLine.split("\n");
      pendingLine = lines.pop() ?? "";
      for (const frame of lines) {
        sendFrame(frame);
      }
      callback();
    },
    final(callback) {
      sendFrame(pendingLine + stdinDecoder.end());
      pendingLine = "";
      callback();
    },
  });
  const closeSocket = () => {
    if (socket.readyState === WebSocket.CLOSED || socket.readyState === WebSocket.CLOSING) {
      return;
    }
    socket.close();
  };
  stdin.once("finish", closeSocket);
  stdin.once("close", closeSocket);

  return {
    maxFrameBytes: 16 * 1024 * 1024,
    stdin,
    stdout,
    stderr,
    get killed() {
      return killed;
    },
    get exitCode() {
      return exitCode;
    },
    kill: (signal) => {
      killed = true;
      clearConnectionHealthTimers();
      if (signal === "SIGKILL") {
        socket.terminate();
      } else {
        socket.close();
      }
    },
    once: (event, listener) => events.once(event, listener),
    off: (event, listener) => events.off(event, listener),
  };
}

export function resolveCodexAppServerUnixSocketPath(
  options: Pick<CodexAppServerStartOptions, "env" | "transport" | "url">,
): string | undefined {
  if (options.transport !== "unix") {
    if (options.url?.startsWith("unix://")) {
      throw new Error("codex app-server unix URL requires unix transport");
    }
    return undefined;
  }
  const url = options.url ?? "unix://";
  if (!url.startsWith("unix://")) {
    throw new Error("codex app-server unix transport requires a unix:// URL");
  }
  const configuredPath = url.slice("unix://".length);
  return (
    configuredPath ||
    path.join(
      resolveCodexAppServerUserHomeDir(options.env ?? process.env),
      "app-server-control",
      "app-server-control.sock",
    )
  );
}
