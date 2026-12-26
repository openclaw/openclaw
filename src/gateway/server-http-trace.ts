import type { IncomingMessage, ServerResponse } from "node:http";
import {
  createChildDiagnosticTraceContext,
  createDiagnosticTraceContext,
  parseDiagnosticTraceparent,
  runWithDiagnosticTraceContext,
} from "../infra/diagnostic-trace-context.js";
import { startDiagnosticGatewayHttpSpan } from "../infra/diagnostic-trace-propagation.js";
import { observeHttpResponseCompletion } from "../infra/http-request-lifecycle.js";
import { getWebSocketUpgradeStatus } from "../shared/websocket-upgrade-reject.js";

export async function runWithGatewayHttpTrace(
  req: IncomingMessage,
  res: ServerResponse | "upgrade",
  run: () => Promise<void>,
): Promise<void> {
  const header = req.headers.traceparent;
  const parent = typeof header === "string" ? parseDiagnosticTraceparent(header) : undefined;
  const trace = parent ? createChildDiagnosticTraceContext(parent) : createDiagnosticTraceContext();
  const finish = startDiagnosticGatewayHttpSpan(
    trace,
    req.method ?? "",
    "encrypted" in req.socket && req.socket.encrypted ? "https" : "http",
  );
  if (!finish) {
    return runWithDiagnosticTraceContext(trace, run);
  }
  const close = res === "upgrade" ? undefined : observeHttpResponseCompletion(res, finish);
  try {
    await runWithDiagnosticTraceContext(trace, run);
  } finally {
    if (res === "upgrade") {
      const socket = req.socket;
      const status = getWebSocketUpgradeStatus(socket);
      finish(
        status,
        status === undefined &&
          (socket.destroyed || socket.writableEnded) &&
          socket.bytesWritten === 0,
      );
    } else if (res.destroyed || req.socket.destroyed || res.writableFinished) {
      close?.();
    }
  }
}
