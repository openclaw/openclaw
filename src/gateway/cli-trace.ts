import type { GatewayClientOptions } from "../../packages/gateway-client/src/client.js";
import {
  formatDiagnosticTraceparent,
  parseDiagnosticTraceparent,
} from "../infra/diagnostic-trace-context.js";
import { AsyncContext } from "../shared/async-context.js";

const cliTrace = new AsyncContext<GatewayClientOptions["traceRequest"]>(
  Symbol.for("openclaw.cliGatewayTrace"),
);

export function withCliGatewayTrace<T>(gatewayRun: boolean, run: () => T): T {
  return cliTrace.run(gatewayRun ? undefined : cliGatewayTraceOptions().traceRequest, run);
}

export function getCliGatewayTrace() {
  return cliTrace.getStore();
}

export function cliGatewayTraceOptions(
  env: NodeJS.ProcessEnv = process.env,
): Pick<GatewayClientOptions, "traceRequest"> {
  const traceparent = formatDiagnosticTraceparent(parseDiagnosticTraceparent(env.TRACEPARENT));
  return traceparent
    ? { traceRequest: (method) => (method === "connect" ? undefined : { traceparent, end() {} }) }
    : {};
}
