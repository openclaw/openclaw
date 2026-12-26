import {
  formatDiagnosticTraceparent,
  parseDiagnosticTraceparent,
} from "../infra/diagnostic-trace-context.js";
import type { GatewayClientOptions } from "./client.js";

export function cliGatewayTraceOptions(
  env: NodeJS.ProcessEnv = process.env,
): Pick<GatewayClientOptions, "traceRequest"> {
  const traceparent = formatDiagnosticTraceparent(parseDiagnosticTraceparent(env.TRACEPARENT));
  return traceparent
    ? { traceRequest: (method) => (method === "connect" ? undefined : { traceparent, end() {} }) }
    : {};
}
