import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
  request as httpRequest,
} from "node:http";
import { request as httpsRequest } from "node:https";
import net from "node:net";
import { StringDecoder } from "node:string_decoder";
import { URL } from "node:url";
import { promisify } from "node:util";
import { isTruthyEnvValue } from "../infra/env.js";
import { readJsonBodyWithLimit } from "../infra/http-body.js";
import { formatHostForUrl } from "../infra/net/hostname.js";
import { registerSecretValueForRedaction } from "../logging/secret-redaction-registry.js";
import { truncateUtf8Prefix } from "../utils/utf8-truncate.js";
import { ensureDebugProxyCa } from "./ca.js";
import { DEBUG_PROXY_CHILD_CAPTURE_PATH } from "./child-transport.js";
import { debugProxyCaptureWriteCommandSchema } from "./cli-contract.js";
import { DEBUG_PROXY_CHILD_CAPTURE_USERNAME, type DebugProxySettings } from "./env.js";
import {
  type CaptureHeaderValueRedactor,
  prepareCaptureRequestHeaders,
  redactCaptureText,
  redactedCaptureHeaders,
} from "./header-redaction.js";
import { reportCapturePersistenceFailure } from "./runtime-owner.js";
import { acquireDebugProxyCaptureStoreAsync } from "./store.async.js";
import type { DebugProxyCliStore } from "./store.types.js";
import type { CaptureEventRecord } from "./types.js";

const DEBUG_PROXY_DIRECT_CONNECT_OVERRIDE =
  "OPENCLAW_DEBUG_PROXY_ALLOW_DIRECT_CONNECT_WITH_MANAGED_PROXY";
const CAPTURE_BODY_PREVIEW_BYTES = 8192;
const BAD_GATEWAY_BODY = "Bad Gateway\n";
const DEBUG_PROXY_CONNECT_TIMEOUT_MS = 30_000;
const GATEWAY_TIMEOUT_BODY = "Gateway Timeout\n";

type BodyPreviewCapture = {
  chunks: Buffer[];
  previewBytes: number;
  totalBytes: number;
};

function assertDebugProxyDirectUpstreamAllowed(env: NodeJS.ProcessEnv = process.env): void {
  if (
    !isTruthyEnvValue(env["OPENCLAW_PROXY_ACTIVE"]) ||
    isTruthyEnvValue(env[DEBUG_PROXY_DIRECT_CONNECT_OVERRIDE])
  ) {
    return;
  }
  throw new Error(
    "Debug proxy direct upstream forwarding is disabled while managed proxy mode is active. " +
      `Set ${DEBUG_PROXY_DIRECT_CONNECT_OVERRIDE}=1 only for approved local diagnostics.`,
  );
}

type ProxyCaptureEventInput = Omit<
  CaptureEventRecord,
  "sessionId" | "ts" | "sourceScope" | "sourceProcess"
>;

function parseConnectTarget(rawTarget: string | undefined) {
  const trimmed = rawTarget?.trim() ?? "";
  if (!trimmed) {
    return { hostname: "127.0.0.1", port: 443 };
  }

  const bracketedMatch = trimmed.match(/^\[([^\]]+)\](?::(\d+))?$/);
  if (bracketedMatch) {
    const hostname = bracketedMatch[1]?.trim() || "127.0.0.1";
    const port = Number(bracketedMatch[2] || 443);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error("Invalid CONNECT target port");
    }
    return { hostname, port };
  }

  const lastColon = trimmed.lastIndexOf(":");
  if (lastColon <= 0 || lastColon === trimmed.length - 1) {
    return { hostname: trimmed, port: 443 };
  }
  const hostname = trimmed.slice(0, lastColon).trim() || "127.0.0.1";
  const portText = trimmed.slice(lastColon + 1).trim();
  if (!/^\d+$/.test(portText)) {
    throw new Error("Invalid CONNECT target port");
  }
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Invalid CONNECT target port");
  }
  return { hostname, port };
}

function normalizeTargetUrl(req: IncomingMessage): URL {
  if (req.url?.startsWith("http://") || req.url?.startsWith("https://")) {
    return new URL(req.url);
  }
  const host = req.headers.host ?? "127.0.0.1";
  return new URL(`http://${host}${req.url ?? "/"}`);
}

function createBodyPreviewCapture(): BodyPreviewCapture {
  return { chunks: [], previewBytes: 0, totalBytes: 0 };
}

function appendBodyPreviewCapture(capture: BodyPreviewCapture, chunk: Buffer | string): void {
  const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  capture.totalBytes += buffer.byteLength;
  const remaining = CAPTURE_BODY_PREVIEW_BYTES - capture.previewBytes;
  if (remaining <= 0) {
    return;
  }
  const slice = buffer.byteLength > remaining ? buffer.subarray(0, remaining) : buffer;
  capture.chunks.push(slice);
  capture.previewBytes += slice.byteLength;
}

function finishBodyPreviewCapture(
  capture: BodyPreviewCapture,
  redactHeaderValues?: CaptureHeaderValueRedactor,
): {
  dataText: string;
  metaJson?: string;
} {
  const truncated = capture.totalBytes > capture.previewBytes;
  // write() omits an incomplete trailing code point at the preview boundary.
  const preview = new StringDecoder("utf8").write(
    Buffer.concat(capture.chunks, capture.previewBytes),
  );
  const redacted = redactCaptureText(preview, redactHeaderValues, truncated);
  return {
    dataText:
      redacted === preview ? preview : truncateUtf8Prefix(redacted, CAPTURE_BODY_PREVIEW_BYTES),
    metaJson: truncated
      ? JSON.stringify({
          bodyBytes: capture.totalBytes,
          capturePreviewBytes: CAPTURE_BODY_PREVIEW_BYTES,
          captureTruncated: true,
        })
      : undefined,
  };
}

function finishProxyResponseAfterUpstreamError(res: ServerResponse): void {
  if (res.destroyed || res.writableEnded) {
    return;
  }
  // HTTP status cannot be replaced after forwarding upstream headers. Closing
  // the downstream prevents a partial 2xx body from looking complete.
  if (res.headersSent) {
    res.destroy();
    return;
  }
  endProxyErrorResponse(res, 502, BAD_GATEWAY_BODY);
}

function endProxyErrorResponse(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, {
    Connection: "close",
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

export async function startDebugProxyServer(params: {
  host?: string;
  port?: number;
  settings: DebugProxySettings;
  captureStore?: DebugProxyCliStore;
}) {
  const settings = { ...params.settings };
  await ensureDebugProxyCa(settings.certDir);
  const lease = params.captureStore
    ? { store: params.captureStore, release: undefined }
    : await acquireDebugProxyCaptureStoreAsync();
  const store = lease.store;
  const childSessionId = settings.sessionId;
  const token = randomBytes(32).toString("base64url");
  registerSecretValueForRedaction(token);
  const expectedAuthorization = Buffer.from(`Bearer ${token}`);
  let accepting = true;
  const respond = (res: ServerResponse, code: number) => {
    res.writeHead(code, { connection: "close" });
    res.end();
  };
  const receiveChildCapture = async (req: IncomingMessage, res: ServerResponse) => {
    const authorization = Buffer.from(req.headers.authorization ?? "");
    if (
      !accepting ||
      req.method !== "POST" ||
      authorization.length !== expectedAuthorization.length ||
      !timingSafeEqual(authorization, expectedAuthorization)
    ) {
      req.resume();
      respond(res, 403);
      return;
    }
    const body = await readJsonBodyWithLimit(req, {
      maxBytes: 32 * 1024 * 1024,
      emptyObjectOnEmpty: false,
    });
    const parsed = body.ok ? debugProxyCaptureWriteCommandSchema.safeParse(body.value) : undefined;
    if (!parsed?.success) {
      respond(res, 400);
      return;
    }
    const command = parsed.data;
    const target =
      command.type === "capture.upsertSession"
        ? command.input.id
        : command.type === "capture.recordEventWithPayload"
          ? command.input.event.sessionId
          : command.input.sessionId;
    // The ephemeral parent-session capability is checked again after body preparation.
    if (!accepting || target !== childSessionId || req.aborted) {
      respond(res, 403);
      return;
    }
    try {
      switch (command.type) {
        case "capture.upsertSession":
          await store.upsertSession(command.input);
          break;
        case "capture.endSession":
          await store.endSession(command.input.sessionId, command.input.endedAt);
          break;
        case "capture.recordEvent":
          await store.recordEvent(command.input);
          break;
        case "capture.recordEventWithPayload":
          await store.recordEventWithPayload(command.input.event, command.input.payload);
          break;
      }
      respond(res, 204);
    } catch (error) {
      respond(res, 500);
      throw error;
    }
  };
  const pending = new Set<Promise<void>>();
  const errors: unknown[] = [];
  const recordProxyEvent = (
    event: ProxyCaptureEventInput,
    redactHeaderValues: CaptureHeaderValueRedactor | undefined,
  ): Promise<void> => {
    const operation = store.recordEvent({
      sessionId: settings.sessionId,
      ts: Date.now(),
      sourceScope: "openclaw",
      sourceProcess: settings.sourceProcess,
      ...event,
      host: event.host && redactCaptureText(event.host, redactHeaderValues),
      path: event.path && redactCaptureText(event.path, redactHeaderValues),
      errorText: event.errorText && redactCaptureText(event.errorText, redactHeaderValues),
    });
    pending.add(operation);
    void operation.then(
      () => pending.delete(operation),
      (error: unknown) => {
        pending.delete(operation);
        reportCapturePersistenceFailure({ errors }, error);
      },
    );
    return operation;
  };
  const host = params.host?.trim() || "127.0.0.1";

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.url === DEBUG_PROXY_CHILD_CAPTURE_PATH) {
      const capture = receiveChildCapture(req, res);
      pending.add(capture);
      void capture.then(
        () => pending.delete(capture),
        (error: unknown) => {
          pending.delete(capture);
          reportCapturePersistenceFailure({ errors }, error);
        },
      );
      return;
    }
    void (async () => {
      const flowId = randomUUID();
      const { headers: requestHeaders, redactHeaderValues } = prepareCaptureRequestHeaders(
        req.headers,
      );
      let target: URL;
      try {
        target = normalizeTargetUrl(req);
      } catch (error) {
        void recordProxyEvent(
          {
            protocol: "http",
            direction: "local",
            kind: "error",
            flowId,
            method: req.method,
            host: req.headers.host,
            path: req.url ?? "",
            errorText: error instanceof Error ? error.message : String(error),
          },
          redactHeaderValues,
        );
        endProxyErrorResponse(res, 400, "Invalid proxy target URL\n");
        return;
      }
      const targetProtocol = target.protocol === "https:" ? "https" : "http";
      const targetPath = `${target.pathname}${target.search}`;
      const recordTargetEvent = (
        event: Omit<ProxyCaptureEventInput, "protocol" | "flowId" | "method" | "host" | "path">,
      ) =>
        void recordProxyEvent(
          {
            protocol: targetProtocol,
            flowId,
            method: req.method,
            host: target.host,
            path: targetPath,
            ...event,
          },
          redactHeaderValues,
        );
      try {
        assertDebugProxyDirectUpstreamAllowed();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        recordTargetEvent({
          direction: "local",
          kind: "error",
          errorText: message,
        });
        endProxyErrorResponse(res, 403, `${message}\n`);
        return;
      }
      const requestCapture = createBodyPreviewCapture();
      const upstream = (target.protocol === "https:" ? httpsRequest : httpRequest)(
        target,
        {
          method: req.method,
          headers: req.headers,
        },
        (upstreamRes) => {
          const responseCapture = createBodyPreviewCapture();
          let upstreamFinished = false;
          let upstreamFailed = false;
          let responseFinished = false;
          let downstreamFailed = false;
          let pausedForDownstream = false;
          const resumeUpstreamResponse = () => {
            pausedForDownstream = false;
            if (!res.destroyed && !res.writableEnded && !upstreamRes.destroyed) {
              upstreamRes.resume();
            }
          };
          const handleDownstreamFailure = (error?: Error) => {
            if (downstreamFailed || responseFinished || upstreamFailed) {
              return;
            }
            downstreamFailed = true;
            res.off("drain", resumeUpstreamResponse);
            recordTargetEvent({
              direction: "local",
              kind: "error",
              errorText: error?.message ?? "Downstream response closed before completion",
            });
            upstream.destroy();
            upstreamRes.destroy();
          };
          res.on("finish", () => {
            if (!upstreamFinished || downstreamFailed || upstreamFailed) {
              return;
            }
            responseFinished = true;
            res.off("drain", resumeUpstreamResponse);
            recordTargetEvent({
              direction: "inbound",
              kind: "response",
              status: upstreamRes.statusCode,
              headersJson: JSON.stringify(
                redactedCaptureHeaders(upstreamRes.headers, redactHeaderValues),
              ),
              ...finishBodyPreviewCapture(responseCapture, redactHeaderValues),
            });
          });
          res.on("error", handleDownstreamFailure);
          res.on("close", () => handleDownstreamFailure());
          upstreamRes.on("data", (chunk) => {
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            appendBodyPreviewCapture(responseCapture, buffer);
            if (res.destroyed || res.writableEnded) {
              handleDownstreamFailure();
              return;
            }
            try {
              if (!res.write(buffer) && !pausedForDownstream) {
                pausedForDownstream = true;
                upstreamRes.pause();
                res.once("drain", resumeUpstreamResponse);
              }
            } catch (error) {
              handleDownstreamFailure(error instanceof Error ? error : new Error(String(error)));
            }
          });
          upstreamRes.on("end", () => {
            upstreamFinished = true;
            res.off("drain", resumeUpstreamResponse);
            if (!res.destroyed && !res.writableEnded) {
              res.end();
            } else if (!res.writableFinished) {
              handleDownstreamFailure();
            }
          });
          upstreamRes.on("error", (error) => {
            if (downstreamFailed || responseFinished || upstreamFailed) {
              return;
            }
            upstreamFailed = true;
            res.off("drain", resumeUpstreamResponse);
            recordTargetEvent({
              direction: "inbound",
              kind: "error",
              errorText: error.message,
            });
            finishProxyResponseAfterUpstreamError(res);
          });
          res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        },
      );
      req.on("data", (chunk) => {
        appendBodyPreviewCapture(requestCapture, chunk);
      });
      req.on("end", () => {
        recordTargetEvent({
          direction: "outbound",
          kind: "request",
          headersJson: JSON.stringify(requestHeaders),
          ...finishBodyPreviewCapture(requestCapture, redactHeaderValues),
        });
      });
      req.on("error", (error) => {
        recordTargetEvent({
          direction: "local",
          kind: "error",
          errorText: error.message,
        });
        upstream.destroy(error);
      });
      upstream.on("error", (error) => {
        recordTargetEvent({
          direction: "local",
          kind: "error",
          errorText: error.message,
        });
        finishProxyResponseAfterUpstreamError(res);
      });
      req.pipe(upstream);
    })();
  });

  server.on("connect", (req, clientSocket, head) => {
    const flowId = randomUUID();
    const { headers, redactHeaderValues } = prepareCaptureRequestHeaders(req.headers);
    let hostname = "127.0.0.1";
    const recordConnectEvent = (
      event: Pick<ProxyCaptureEventInput, "kind" | "errorText" | "headersJson">,
    ) =>
      void recordProxyEvent(
        {
          protocol: "connect",
          direction: "local",
          flowId,
          host: hostname,
          path: req.url ?? "",
          ...event,
        },
        redactHeaderValues,
      );
    let port;
    try {
      const parsed = parseConnectTarget(req.url);
      hostname = parsed.hostname;
      port = parsed.port;
    } catch (error) {
      recordConnectEvent({
        kind: "error",
        errorText: error instanceof Error ? error.message : String(error),
      });
      clientSocket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
      return;
    }
    recordConnectEvent({
      kind: "connect",
      headersJson: JSON.stringify(headers),
    });
    try {
      assertDebugProxyDirectUpstreamAllowed();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      recordConnectEvent({
        kind: "error",
        errorText: message,
      });
      const responseBody = `${message}\n`;
      clientSocket.end(
        `HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(responseBody)}\r\n\r\n${responseBody}`,
      );
      return;
    }
    const upstreamSocket = net.connect(port, hostname, () => {
      // This inactivity timeout only protects opening the upstream socket. CONNECT
      // tunnels are intentionally long-lived and must not inherit it.
      upstreamSocket.setTimeout(0);
      upstreamSocket.off("timeout", onUpstreamConnectTimeout);
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) {
        upstreamSocket.write(head);
      }
      clientSocket.pipe(upstreamSocket);
      upstreamSocket.pipe(clientSocket);
    });
    function onUpstreamConnectTimeout() {
      const message = `CONNECT upstream opening timed out after ${DEBUG_PROXY_CONNECT_TIMEOUT_MS}ms of inactivity`;
      recordConnectEvent({
        kind: "error",
        errorText: message,
      });
      upstreamSocket.destroy();
      clientSocket.end(
        `HTTP/1.1 504 Gateway Timeout\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(GATEWAY_TIMEOUT_BODY)}\r\n\r\n${GATEWAY_TIMEOUT_BODY}`,
        () => clientSocket.destroy(),
      );
    }
    upstreamSocket.setTimeout(DEBUG_PROXY_CONNECT_TIMEOUT_MS, onUpstreamConnectTimeout);
    clientSocket.on("error", (error) => {
      recordConnectEvent({
        kind: "error",
        errorText: error.message,
      });
      upstreamSocket.destroy();
    });
    upstreamSocket.on("error", (error) => {
      recordConnectEvent({
        kind: "error",
        errorText: error.message,
      });
      clientSocket.destroy();
    });
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(params.port ?? 0, host, () => {
        server.off("error", reject);
        resolve();
      });
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Failed to resolve debug proxy server address");
    }
    const proxyUrl = `http://${formatHostForUrl(host)}:${address.port}`;
    const endpoint = new URL(proxyUrl);
    endpoint.username = DEBUG_PROXY_CHILD_CAPTURE_USERNAME;
    endpoint.password = token;
    let stopping: Promise<void> | undefined;
    return {
      proxyUrl,
      captureEnv: { OPENCLAW_DEBUG_PROXY_URL: endpoint.toString() },
      stop: () => {
        stopping ??= (async () => {
          accepting = false;
          try {
            await promisify(server.close.bind(server))();
          } catch (error) {
            errors.push(error);
          }
          await Promise.allSettled(pending);
          try {
            await lease.release?.();
          } catch (error) {
            errors.push(error);
          }
          if (errors.length) {
            throw new AggregateError(errors, "Debug proxy capture shutdown failed.");
          }
        })();
        return stopping;
      },
    };
  } catch (error) {
    try {
      await lease.release?.();
    } catch (closeError) {
      throw new AggregateError([error, closeError], "Debug proxy capture startup failed.", {
        cause: closeError,
      });
    }
    throw error;
  }
}
