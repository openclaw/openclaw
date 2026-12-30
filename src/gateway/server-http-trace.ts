import type { IncomingMessage, ServerResponse } from "node:http";
import { getRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import {
  createChildDiagnosticTraceContext,
  createDiagnosticTraceContext,
  parseDiagnosticTraceparent,
  runWithDiagnosticTraceContext,
} from "../infra/diagnostic-trace-context.js";
import { startDiagnosticGatewayHttpSpan } from "../infra/diagnostic-trace-propagation.js";
import {
  isHttpConnectionClosing,
  observeHttpResponseCompletion,
} from "../infra/http-request-lifecycle.js";
import { observeWebSocketUpgrade } from "../shared/websocket-upgrade-reject.js";
import { readGatewayIngressTransport } from "./ingress-attribution.js";
import { isTrustedProxyAddress } from "./net.js";

export type GatewayHttpRoute =
  | `/${"hooks" | "{hookBase}"}/${"wake" | "agent" | "{name}"}`
  | "/{pluginRoute}"
  | "/{pluginRoute}/{path}"
  | "/v1/chat/completions"
  | "/v1/responses"
  | "/v1/embeddings"
  | "/v1/models"
  | "/v1/models/{id}"
  | "/tools/invoke"
  | "/sessions/{key}/history"
  | "/sessions/{key}/kill"
  | "/sessions/{key}/force-kill";

const matchedRoutes = new WeakMap<ServerResponse, GatewayHttpRoute | undefined>();

export function isGatewayHttpTraced(res: ServerResponse) {
  return matchedRoutes.has(res);
}

export function setGatewayHttpRoute(res: ServerResponse, route: GatewayHttpRoute | undefined) {
  if (isGatewayHttpTraced(res)) {
    matchedRoutes.set(res, route);
  }
}

export function setGatewayPluginRoute(res: ServerResponse, match: "exact" | "prefix") {
  setGatewayHttpRoute(res, match === "prefix" ? "/{pluginRoute}/{path}" : "/{pluginRoute}");
}

export function setGatewayHookRoute(
  res: ServerResponse,
  basePath: string,
  hook: "agent" | "wake" | "{name}",
) {
  setGatewayHttpRoute(res, `/${basePath === "/hooks" ? "hooks" : "{hookBase}"}/${hook}`);
}

function readProxyTraceparent(req: IncomingMessage) {
  const header = req.headers.traceparent;
  if (
    typeof header !== "string" ||
    header.includes(",") ||
    readGatewayIngressTransport(req)?.kind !== "ordinary"
  ) {
    return undefined;
  }
  const config = getRuntimeConfigSnapshot();
  const peer = req.socket.remoteAddress;
  return isTrustedProxyAddress(peer, config?.diagnostics?.otel?.httpTraceparentProxies) &&
    isTrustedProxyAddress(peer, config?.gateway?.trustedProxies)
    ? parseDiagnosticTraceparent(header)
    : undefined;
}

export async function runWithGatewayHttpTrace(
  req: IncomingMessage,
  res: ServerResponse | "upgrade",
  run: () => Promise<void>,
): Promise<void> {
  const parent = readProxyTraceparent(req);
  const trace = parent
    ? createChildDiagnosticTraceContext(parent, { httpRequest: true })
    : createDiagnosticTraceContext({ httpRequest: true });
  const finish = startDiagnosticGatewayHttpSpan(
    trace,
    req.method ?? "",
    "encrypted" in req.socket && req.socket.encrypted ? "https" : "http",
  );
  if (!finish) {
    return runWithDiagnosticTraceContext(trace, run);
  }
  if (res !== "upgrade") {
    matchedRoutes.set(res, undefined);
  }
  const complete =
    res === "upgrade"
      ? observeWebSocketUpgrade(req.socket, finish)
      : observeHttpResponseCompletion(res, (statusCode, failed) => {
          const route = matchedRoutes.get(res);
          matchedRoutes.delete(res);
          if (route) {
            finish(statusCode, failed, route);
          } else {
            finish(statusCode, failed);
          }
        });
  try {
    await runWithDiagnosticTraceContext(trace, run);
  } finally {
    if (
      res === "upgrade" ||
      res.destroyed ||
      res.writableFinished ||
      !req.socket ||
      isHttpConnectionClosing(req.socket)
    ) {
      complete();
    }
  }
}
