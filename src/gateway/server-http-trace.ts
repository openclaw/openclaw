import type { IncomingMessage, ServerResponse } from "node:http";
import {
  createChildDiagnosticTraceContext,
  createDiagnosticTraceContext,
  parseDiagnosticTraceparent,
  runWithDiagnosticTraceContext,
} from "../infra/diagnostic-trace-context.js";
import { startDiagnosticGatewayHttpSpan } from "../infra/diagnostic-trace-propagation.js";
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
  let failed = true;
  try {
    await runWithDiagnosticTraceContext(trace, run);
    failed = res !== "upgrade" && !res.writableFinished;
  } finally {
    finish?.(
      res === "upgrade"
        ? getWebSocketUpgradeStatus(req.socket)
        : res.headersSent
          ? res.statusCode
          : undefined,
      failed,
    );
  }
}
