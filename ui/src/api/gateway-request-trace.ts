import type { GatewayRequestTrace } from "@openclaw/gateway-client/browser";

type GatewayRequestTracer = (method: string) => GatewayRequestTrace | undefined;

let tracer: GatewayRequestTracer | undefined;

/** Browser telemetry installs the tracer after it loads; until then requests carry no trace context. */
export function setGatewayRequestTracer(next: GatewayRequestTracer | undefined): void {
  tracer = next;
}

export function traceGatewayRequest(method: string): GatewayRequestTrace | undefined {
  return tracer?.(method);
}
