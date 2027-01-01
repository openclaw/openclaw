import { randomBytes, randomUUID } from "node:crypto";
import http from "node:http";
import { createConnection } from "node:net";
import type { Duplex } from "node:stream";
import { STDIO_DEFAULT_MAX_BUFFER_SIZE } from "@modelcontextprotocol/client";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { WebSocket, WebSocketServer } from "ws";
import { rawDataToString } from "../infra/ws.js";
import { registerSecretValueForRedaction } from "../logging/secret-redaction-registry.js";
import { safeEqualSecret } from "../security/secret-equal.js";
import { createDeferredCore } from "../shared/deferred.js";

const MAX_BODY_BYTES = STDIO_DEFAULT_MAX_BUFFER_SIZE;
const MAX_FRAME_BYTES = Math.ceil(MAX_BODY_BYTES / 3) * 4 + 64 * 1024;
const MAX_DELTA_BYTES = 1024 * 1024;
const CONNECTOR_PATH = "/codex-mcp-oauth";
const HOP_HEADERS = new Set([
  "connection",
  "content-length",
  "keep-alive",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

type RpcId = string | number;
type Authorization = false | { path: string; requestTimeoutMs?: number };
type HttpRequest = {
  requestId: string;
  path: string;
  url: string;
  redirectPolicy: "follow" | "stop";
  method: string;
  headers: Headers;
  body: Buffer | undefined;
  timeoutMs: number | undefined;
  streamResponse: boolean;
};

class ConnectorError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

function deadline(value: unknown): number | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > 2_147_483_647
  ) {
    throw new ConnectorError(-32602, "The HTTP timeout must be a supported millisecond duration.");
  }
  return value;
}

function readRequest(
  value: unknown,
  connectorToken: string,
  authorize: (url: string, headers: Headers, method: string) => Authorization,
): HttpRequest {
  if (
    !isRecord(value) ||
    typeof value.requestId !== "string" ||
    !value.requestId ||
    typeof value.url !== "string" ||
    typeof value.method !== "string" ||
    !["GET", "POST", "DELETE"].includes(value.method) ||
    (value.streamResponse !== undefined && typeof value.streamResponse !== "boolean") ||
    (value.redirectPolicy !== undefined &&
      value.redirectPolicy !== "follow" &&
      value.redirectPolicy !== "stop")
  ) {
    throw new ConnectorError(-32602, "The connector requires a supported HTTP request.");
  }
  const url = new URL(value.url);
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username ||
    url.password ||
    url.hash ||
    value.url.includes("#")
  ) {
    throw new ConnectorError(-32602, "The connector only accepts its MCP adapter endpoint.");
  }
  const headers = new Headers();
  if (value.headers !== undefined && !Array.isArray(value.headers)) {
    throw new ConnectorError(-32602, "HTTP headers must be name and value pairs.");
  }
  for (const entry of value.headers ?? []) {
    if (
      !isRecord(entry) ||
      typeof entry.name !== "string" ||
      typeof entry.value !== "string" ||
      (entry.valueEnvVar !== undefined && entry.valueEnvVar !== null)
    ) {
      throw new ConnectorError(-32602, "HTTP headers must contain literal names and values.");
    }
    http.validateHeaderName(entry.name);
    http.validateHeaderValue(entry.name, entry.value);
    headers.append(entry.name, entry.value);
  }
  if (
    headers.has("origin") ||
    (headers.has("host") && headers.get("host") !== url.host) ||
    safeEqualSecret(headers.get("authorization"), "Bearer " + connectorToken)
  ) {
    throw new ConnectorError(-32602, "The HTTP request requires its MCP route authorization.");
  }
  const authorization = authorize(url.href, headers, value.method);
  if (!authorization || !/^\/mcp(?:\/[a-zA-Z0-9-]+)?$/u.test(authorization.path)) {
    throw new ConnectorError(-32602, "The MCP adapter did not authorize this request.");
  }
  const requestedDeadline = deadline(value.timeoutMs);
  const routeDeadline = deadline(authorization.requestTimeoutMs);
  const timeoutMs =
    requestedDeadline === undefined
      ? routeDeadline
      : routeDeadline === undefined
        ? requestedDeadline
        : Math.min(requestedDeadline, routeDeadline);
  let body: Buffer | undefined;
  if (value.bodyBase64 !== undefined && value.bodyBase64 !== null) {
    if (
      typeof value.bodyBase64 !== "string" ||
      value.bodyBase64.length > Math.ceil(MAX_BODY_BYTES / 3) * 4
    ) {
      throw new ConnectorError(-32602, "The MCP request body exceeds the supported size.");
    }
    body = Buffer.from(value.bodyBase64, "base64");
    if (body.length > MAX_BODY_BYTES || body.toString("base64") !== value.bodyBase64) {
      throw new ConnectorError(-32602, "The MCP request body must be bounded base64 data.");
    }
  }
  return {
    requestId: value.requestId,
    path: authorization.path,
    url: url.href,
    redirectPolicy: value.redirectPolicy === "stop" ? "stop" : "follow",
    method: value.method,
    headers,
    body,
    timeoutMs,
    streamResponse: value.streamResponse === true,
  };
}

export function createCodexMcpOAuthConnector(params: {
  server: http.Server;
  origin: string;
  signal: AbortSignal;
  authorize: (url: string, headers: Headers, method: string) => Authorization;
}) {
  const { server, origin, signal, authorize } = params;
  signal.throwIfAborted();
  const address = server.address();
  if (
    !address ||
    typeof address === "string" ||
    address.address !== "127.0.0.1" ||
    origin !== "http://127.0.0.1:" + address.port
  ) {
    throw new Error("The MCP connector requires its listening loopback HTTP server.");
  }
  const host = "127.0.0.1:" + address.port;
  const authBearerToken = randomBytes(32).toString("base64url");
  registerSecretValueForRedaction(authBearerToken);
  const agent = new http.Agent({ keepAlive: false });
  agent.createConnection = () => createConnection({ host: "127.0.0.1", port: address.port });
  const sockets = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_FRAME_BYTES,
    perMessageDeflate: false,
  });
  const operations = new Set<Promise<void>>();
  const closed = createDeferredCore();
  let disposed = false;

  const dispose = () => {
    if (disposed) {
      return;
    }
    disposed = true;
    signal.removeEventListener("abort", dispose);
    server.off("close", dispose);
    server.off("upgrade", upgrade);
    for (const socket of sockets.clients) {
      socket.terminate();
    }
    agent.destroy();
    sockets.close(() => closed.resolve());
  };

  const upgrade = (request: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    const counts = { host: 0, authorization: 0 };
    for (let index = 0; index < request.rawHeaders.length; index += 2) {
      const name = request.rawHeaders[index]?.toLowerCase();
      if (name === "host" || name === "authorization") {
        counts[name]++;
      }
    }
    if (
      disposed ||
      signal.aborted ||
      request.method !== "GET" ||
      request.url !== CONNECTOR_PATH ||
      request.headers.host !== host ||
      request.headers.origin !== undefined ||
      counts.host !== 1 ||
      counts.authorization !== 1 ||
      !safeEqualSecret(request.headers.authorization, "Bearer " + authBearerToken)
    ) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    sockets.handleUpgrade(request, socket, head, (ws) => sockets.emit("connection", ws));
  };

  const connectorId = randomUUID();
  sockets.on("connection", (socket) => {
    const connectionId = randomUUID();
    const active = new Map<RpcId, http.ClientRequest>();
    const streaming = new Set<string>();
    let initialized = false;
    const send = async (message: object) => {
      const encoded = JSON.stringify(message);
      if (
        socket.readyState !== WebSocket.OPEN ||
        socket.bufferedAmount + Buffer.byteLength(encoded) > MAX_FRAME_BYTES
      ) {
        throw new Error("The MCP connector connection cannot accept more data.");
      }
      await new Promise<void>((resolve, reject) => {
        socket.send(encoded, (error) => (error ? reject(error) : resolve()));
      });
    };
    const sendError = (id: RpcId | null, code: number, message: string) =>
      send({ jsonrpc: "2.0", id, error: { code, message } });
    const closeRequests = () => {
      for (const request of active.values()) {
        request.destroy();
      }
    };
    socket.on("close", closeRequests);
    socket.on("error", () => {
      closeRequests();
      socket.terminate();
    });

    const runHttp = async (id: RpcId, input: HttpRequest) => {
      let responseSent = false;
      let seq = 0;
      let response: http.IncomingMessage | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let failure = "The MCP adapter request failed.";
      const delta = (chunk: Buffer, done: boolean, error: string | null = null) =>
        send({
          jsonrpc: "2.0",
          method: "http/request/bodyDelta",
          params: {
            requestId: input.requestId,
            seq: ++seq,
            deltaBase64: chunk.toString("base64"),
            done,
            error,
          },
        });
      const headers = Object.fromEntries(input.headers);
      for (const name of HOP_HEADERS) {
        delete headers[name];
      }
      headers.host = host;
      headers.connection = "close";
      headers["x-openclaw-mcp-url"] = input.url;
      headers["x-openclaw-mcp-redirect"] = input.redirectPolicy;
      headers["x-openclaw-mcp-connection"] = connectionId;
      if (input.body !== undefined) {
        headers["content-length"] = String(input.body.length);
      }
      const request = http.request({
        hostname: "127.0.0.1",
        port: address.port,
        path: input.path,
        method: input.method,
        headers,
        agent,
      });
      active.set(id, request);
      if (input.streamResponse) {
        streaming.add(input.requestId);
      }
      const requestClosed = new Promise<void>((resolve) => {
        request.once("close", resolve);
      });
      try {
        const received = new Promise<http.IncomingMessage>((resolve, reject) => {
          request.once("response", resolve);
          request.on("error", reject);
        });
        if (input.timeoutMs !== undefined) {
          timer = setTimeout(() => {
            failure = "The MCP adapter request timed out.";
            request.destroy(new Error(failure));
          }, input.timeoutMs);
          timer.unref();
        }
        request.end(input.body);
        response = await received;
        if (input.method === "GET" && timer) {
          clearTimeout(timer);
        }
        const responseHeaders: Array<{ name: string; value: string }> = [];
        for (let index = 0; index < response.rawHeaders.length; index += 2) {
          const name = response.rawHeaders[index];
          const value = response.rawHeaders[index + 1];
          if (name !== undefined && value !== undefined) {
            responseHeaders.push({ name, value });
          }
        }
        const result = (bodyBase64: string) =>
          send({
            jsonrpc: "2.0",
            id,
            result: { status: response?.statusCode, headers: responseHeaders, bodyBase64 },
          });
        if (input.streamResponse) {
          await result("");
          responseSent = true;
        }
        const chunks: Buffer[] = [];
        let bytes = 0;
        for await (const chunk of response) {
          if (!Buffer.isBuffer(chunk)) {
            throw new Error(failure);
          }
          if (input.streamResponse) {
            for (let offset = 0; offset < chunk.length; offset += MAX_DELTA_BYTES) {
              await delta(chunk.subarray(offset, offset + MAX_DELTA_BYTES), false);
            }
          } else {
            bytes += chunk.length;
            if (bytes > MAX_BODY_BYTES) {
              failure = "The MCP response body exceeds the supported size.";
              throw new Error(failure);
            }
            chunks.push(chunk);
          }
        }
        if (input.streamResponse) {
          await delta(Buffer.alloc(0), true);
        } else {
          await result(Buffer.concat(chunks, bytes).toString("base64"));
        }
      } catch {
        if (socket.readyState === WebSocket.OPEN) {
          if (responseSent) {
            await delta(Buffer.alloc(0), true, failure);
          } else {
            await sendError(id, -32603, failure);
          }
        }
      } finally {
        if (timer) {
          clearTimeout(timer);
        }
        response?.destroy();
        request.destroy();
        await requestClosed;
        active.delete(id);
        if (input.streamResponse) {
          streaming.delete(input.requestId);
        }
      }
    };

    const handle = async (text: string) => {
      if (disposed || signal.aborted || socket.readyState !== WebSocket.OPEN) {
        return;
      }
      let message: unknown;
      try {
        message = JSON.parse(text);
      } catch {
        await sendError(null, -32700, "The connector requires a JSON request.");
        return;
      }
      if (
        !isRecord(message) ||
        typeof message.method !== "string" ||
        (message.jsonrpc !== undefined && message.jsonrpc !== "2.0")
      ) {
        await sendError(null, -32600, "The connector requires a JSON-RPC request.");
        return;
      }
      if (message.id === undefined && message.method === "initialized") {
        return;
      }
      const id = message.id;
      if (typeof id !== "string" && !(typeof id === "number" && Number.isSafeInteger(id))) {
        await sendError(null, -32600, "The connector request requires an identifier.");
        return;
      }
      const result = (value: object) => send({ jsonrpc: "2.0", id, result: value });
      if (message.method === "initialize" && !initialized) {
        const resume = isRecord(message.params) ? message.params.resumeSessionId : undefined;
        if (resume != null && resume !== connectorId) {
          await sendError(id, -32602, "The MCP connector session is no longer available.");
          return;
        }
        initialized = true;
        await result({ sessionId: connectorId });
        return;
      }
      if (!initialized) {
        await sendError(id, -32000, "Initialize the MCP connector before making requests.");
        return;
      }
      switch (message.method) {
        case "environment/info":
          await result({
            shell: { name: "sh", path: "/bin/sh" },
            cwd: null,
            capabilities: { networkProxyLaunch: false },
          });
          return;
        case "environment/status":
          await result({ status: "ready" });
          return;
        case "http/request": {
          let input: HttpRequest;
          try {
            input = readRequest(message.params, authBearerToken, authorize);
            if (active.has(id) || (input.streamResponse && streaming.has(input.requestId))) {
              throw new ConnectorError(-32602, "The HTTP request identifier is already active.");
            }
          } catch (error) {
            await sendError(
              id,
              error instanceof ConnectorError ? error.code : -32602,
              error instanceof ConnectorError
                ? error.message
                : "The connector could not validate the HTTP request.",
            );
            return;
          }
          if (!disposed && !signal.aborted && socket.readyState === WebSocket.OPEN) {
            await runHttp(id, input);
          }
          return;
        }
        default:
          await sendError(id, -32601, "The MCP connector does not support this method.");
      }
    };
    socket.on("message", (data, isBinary) => {
      if (isBinary) {
        socket.close(1003);
        return;
      }
      const operation = handle(rawDataToString(data)).catch(() => socket.terminate());
      operations.add(operation);
      void operation.finally(() => operations.delete(operation));
    });
  });
  server.on("upgrade", upgrade);
  server.once("close", dispose);
  signal.addEventListener("abort", dispose, { once: true });
  return {
    registration: { execServerUrl: "ws://" + host + CONNECTOR_PATH, authBearerToken },
    dispose,
    close: async () => {
      dispose();
      await Promise.allSettled(operations);
      await closed.promise;
    },
  };
}
