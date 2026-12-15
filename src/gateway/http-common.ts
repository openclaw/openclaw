import type { IncomingMessage, ServerResponse } from "node:http";
import type { z } from "zod";
import { buildMissingScopeErrorDetails } from "../../packages/gateway-protocol/src/index.js";
import { sendJson } from "../infra/http-json.js";
import {
  clearHttpResponseRepresentationHeaders,
  sendHttpRequestRejection,
} from "../infra/http-request-lifecycle.js";
import {
  logRejectedLargePayload,
  parseContentLengthHeader,
} from "../logging/diagnostic-payload.js";
import { retainGatewayRootWorkAdmissionContinuation } from "../process/gateway-work-admission.js";
import { isAgentDatabaseInspectionPendingError } from "../state/agent-database-admission.js";
import type { GatewayAuthResult } from "./auth.js";
import { respondPlainText } from "./control-ui-http-utils.js";
import { readJsonBody } from "./hooks.js";
import {
  GATEWAY_HTTP_AUTHORIZATION_REJECTED_HEADER,
  GATEWAY_HTTP_AUTHORIZATION_REJECTED_VALUE,
} from "./http-authorization-contract.js";
import { PROXY_ATTRIBUTION_REQUIRED_REASON } from "./ingress-attribution.js";

/**
 * Apply baseline security headers that are safe for all response types (API JSON,
 * HTML pages, static assets, SSE streams). Headers that restrict framing or set a
 * Content-Security-Policy are intentionally omitted here because some handlers
 * (canvas host) serve content that may be loaded inside frames.
 */
export function setDefaultSecurityHeaders(
  res: ServerResponse,
  opts?: { strictTransportSecurity?: string | false },
) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(self), geolocation=()");
  const strictTransportSecurity =
    typeof opts?.strictTransportSecurity === "string"
      ? opts.strictTransportSecurity.trim()
      : undefined;
  if (typeof strictTransportSecurity === "string" && strictTransportSecurity.length > 0) {
    res.setHeader("Strict-Transport-Security", strictTransportSecurity);
  }
}

/** Prepare an unsent error response; committed responses can only be closed. */
export function prepareGatewayHttpErrorResponse(
  res: ServerResponse,
  statusMessage: string,
): boolean {
  if (res.destroyed || res.writableEnded) {
    return false;
  }
  if (res.headersSent) {
    // Ending would frame a partial chunked body as a complete successful response.
    res.destroy();
    return false;
  }
  clearHttpResponseRepresentationHeaders(res);
  res.removeHeader("Content-Length");
  res.setHeader("Cache-Control", "no-store");
  res.statusMessage = statusMessage;
  return true;
}

/** Finish a failed request without rewriting committed headers or orphaning its transport. */
export function finishFailedGatewayHttpResponse(res: ServerResponse): void {
  if (prepareGatewayHttpErrorResponse(res, "Internal Server Error")) {
    respondPlainText(res, 500, res.statusMessage);
  }
}

export const AGENT_DATABASE_STARTING_MESSAGE = "Agent database is starting. Please retry.";

/** The listener can serve requests before background agent preparation finishes. */
export function finishGatewayHttpDatabaseAdmissionError(
  res: ServerResponse,
  error: unknown,
): boolean {
  if (!isAgentDatabaseInspectionPendingError(error)) {
    return false;
  }
  if (prepareGatewayHttpErrorResponse(res, "Service Unavailable")) {
    res.setHeader("Retry-After", "1");
    respondPlainText(res, 503, AGENT_DATABASE_STARTING_MESSAGE);
  }
  return true;
}

export { sendJson };

export function sendMethodNotAllowed(res: ServerResponse, allow = "POST") {
  res.setHeader("Allow", allow);
  respondPlainText(res, 405, "Method Not Allowed");
}

export function sendUnauthorized(res: ServerResponse, dedicatedAuthorizationRejected = false) {
  if (!prepareGatewayHttpErrorResponse(res, "Unauthorized")) {
    return;
  }
  res.removeHeader("Set-Cookie");
  if (dedicatedAuthorizationRejected) {
    res.setHeader(
      GATEWAY_HTTP_AUTHORIZATION_REJECTED_HEADER,
      GATEWAY_HTTP_AUTHORIZATION_REJECTED_VALUE,
    );
  }
  sendJson(res, 401, {
    error: { message: "Unauthorized", type: "unauthorized" },
  });
}

export function sendRateLimited(res: ServerResponse, retryAfterMs?: number) {
  if (retryAfterMs && retryAfterMs > 0) {
    res.setHeader("Retry-After", String(Math.ceil(retryAfterMs / 1000)));
  }
  sendJson(res, 429, {
    error: {
      message: "Too many failed authentication attempts. Please try again later.",
      type: "rate_limited",
    },
  });
}

export function sendGatewayAuthFailure(
  res: ServerResponse,
  authResult: GatewayAuthResult,
  dedicatedAuthorizationRejected = false,
) {
  if (
    authResult.reason === "gateway_http_authorization_conflict" ||
    authResult.reason === "gateway_http_authorization_invalid"
  ) {
    sendJson(res, 400, {
      error: {
        message:
          authResult.reason === "gateway_http_authorization_conflict"
            ? "Conflicting Gateway HTTP credentials."
            : "Invalid Gateway HTTP authorization header.",
        type: authResult.reason,
      },
    });
    return;
  }
  if (authResult.rateLimited) {
    sendRateLimited(res, authResult.retryAfterMs);
    return;
  }
  if (authResult.reason === PROXY_ATTRIBUTION_REQUIRED_REASON) {
    sendJson(res, 403, {
      error: {
        message:
          "Proxy client attribution is required. Configure gateway.trustedProxies narrowly and make the proxy overwrite or safely rebuild forwarded client headers.",
        type: PROXY_ATTRIBUTION_REQUIRED_REASON,
      },
    });
    return;
  }
  sendUnauthorized(res, dedicatedAuthorizationRejected);
}

export function sendInvalidRequest(res: ServerResponse, message: string) {
  sendJson(res, 400, {
    error: { message, type: "invalid_request_error" },
  });
}

export function parseGatewayJsonRequest<T extends z.ZodType>(
  res: ServerResponse,
  body: unknown,
  schema: T,
): z.output<T> | undefined {
  const parsed = schema.safeParse(body);
  if (parsed.success) {
    return parsed.data;
  }
  const issue = parsed.error.issues[0];
  sendInvalidRequest(
    res,
    issue ? `${issue.path.join(".")}: ${issue.message}` : "Invalid request body",
  );
  return undefined;
}

export function sendMissingScopeForbidden(res: ServerResponse, missingScope: string | undefined) {
  const details =
    typeof missingScope === "string" && missingScope.length > 0
      ? buildMissingScopeErrorDetails({
          missingScope,
          requiredScopes: [missingScope],
        })
      : undefined;
  sendJson(res, 403, {
    ok: false,
    error: {
      type: "forbidden",
      message: `missing scope: ${missingScope}`,
      ...(details ? { details } : {}),
    },
  });
}

/** The session exists but is not visible to the authenticated profile. */
export function sendSessionReadForbidden(res: ServerResponse) {
  res.setHeader("cache-control", "no-store");
  sendJson(res, 403, {
    ok: false,
    error: { type: "forbidden", message: "session access required" },
  });
}

export async function readJsonBodyOrError(
  req: IncomingMessage,
  res: ServerResponse,
  maxBytes: number,
  timeoutMs?: number,
): Promise<unknown> {
  const body = await readJsonBody(req, maxBytes, timeoutMs);
  if (!body.ok) {
    if (body.error === "payload too large") {
      const contentLength = parseContentLengthHeader(req.headers?.["content-length"]);
      logRejectedLargePayload({
        surface: "gateway.http.json",
        limitBytes: maxBytes,
        reason: "json_body_limit",
        ...(contentLength !== undefined ? { bytes: contentLength } : {}),
      });
    }
    if (body.error === "payload too large" || body.error === "request body timeout") {
      const tooLarge = body.error === "payload too large";
      await sendHttpRequestRejection(
        req,
        res,
        tooLarge ? 413 : 408,
        JSON.stringify({
          error: {
            message: tooLarge ? "Payload too large" : "Request body timeout",
            type: "invalid_request_error",
          },
        }),
        "application/json; charset=utf-8",
      );
      return undefined;
    }
    sendInvalidRequest(res, body.error);
    return undefined;
  }
  return body.value;
}

export function writeDone(res: ServerResponse) {
  res.write("data: [DONE]\n\n");
}

export const SSE_CONTENT_TYPE = "text/event-stream; charset=utf-8";

export function setSseHeaders(res: ServerResponse) {
  res.statusCode = 200;
  res.setHeader("Content-Type", SSE_CONTENT_TYPE);
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();
}

/** Deferred delivery retains request admission independently of agent settlement. */
export function retainGatewayHttpResponseWork(res: ServerResponse): () => void {
  const releaseRootWork = retainGatewayRootWorkAdmissionContinuation();
  const release = () => {
    res.off("finish", release);
    res.off("close", release);
    releaseRootWork?.();
  };
  res.once("finish", release);
  res.once("close", release);
  // Input preparation can outlive a response that already closed or finished.
  if (res.destroyed || res.writableFinished) {
    release();
  }
  return release;
}

/** Abort reason used when the HTTP client disconnects before delivery. */
class ClientDisconnectError extends Error {
  constructor() {
    super("HTTP client disconnected");
    this.name = "ClientDisconnectError";
  }
}

export function watchClientDisconnect(
  req: IncomingMessage,
  res: ServerResponse,
  abortController: AbortController,
  onDisconnect?: () => void,
) {
  const sockets = Array.from(
    new Set(
      [req.socket, res.socket].filter(
        (socket): socket is NonNullable<typeof socket> => socket !== null,
      ),
    ),
  );
  const stopWatchingDisconnect = () => {
    for (const socket of sockets) {
      socket.off("close", handleClose);
    }
    res.off("finish", stopWatchingDisconnect);
  };
  const handleClose = () => {
    stopWatchingDisconnect();
    onDisconnect?.();
    abortController.abort(new ClientDisconnectError());
  };
  const handleResponseClose = () => {
    res.off("error", handleClose);
    if (!res.writableFinished) {
      handleClose();
      return;
    }
    stopWatchingDisconnect();
  };
  // Completed responses release socket watchers; keep response errors handled
  // until close so a failed flush cannot become process-fatal. Some compatible
  // runtimes publish only the response close when a client disconnects.
  res.on("error", handleClose);
  res.once("close", handleResponseClose);
  res.once("finish", stopWatchingDisconnect);
  if (res.destroyed || sockets.some((socket) => socket.destroyed)) {
    handleClose();
    return () => {};
  }
  for (const socket of sockets) {
    socket.on("close", handleClose);
  }
  return stopWatchingDisconnect;
}

export function isWebSocketUpgradeRequest(req: IncomingMessage): boolean {
  const headerContains = (value: string | readonly string[] | undefined, token: string) =>
    (typeof value === "string" ? [value] : (value ?? [])).some((entry) =>
      entry
        .toLowerCase()
        .split(",")
        .some((part) => part.trim() === token),
    );
  return (
    headerContains(req.headers.upgrade, "websocket") &&
    headerContains(req.headers.connection, "upgrade")
  );
}
