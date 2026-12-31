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
  | "/v1/models/{id}";

const candidates = new WeakMap<ServerResponse, GatewayHttpRoute | undefined>();

export function stageGatewayHttpRoute(res: ServerResponse, route: GatewayHttpRoute | undefined) {
  if (candidates.has(res)) {
    candidates.set(res, route);
  }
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
    candidates.set(res, undefined);
  }
  const complete =
    res === "upgrade"
      ? observeWebSocketUpgrade(req.socket, finish)
      : observeHttpResponseCompletion(res, (status, failed) => {
          const route = candidates.get(res);
          candidates.delete(res);
          if (route && !failed && status !== undefined && status >= 200 && status < 300) {
            finish(status, failed, route);
          } else {
            finish(status, failed);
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
