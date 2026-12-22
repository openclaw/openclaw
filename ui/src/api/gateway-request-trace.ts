import type { GatewayRequestTrace } from "@openclaw/gateway-client/browser";

/** `sent` starts the wait; the response and the run's chat events settle it. */
export type ChatReplyStage = "sent" | "accepted" | "delta" | "final" | "error" | "aborted";

type GatewayTracer = {
  request: (method: string) => GatewayRequestTrace | undefined;
  chatReply: (runId: string, stage: ChatReplyStage) => void;
};

let tracer: GatewayTracer | undefined;

/** Browser telemetry installs the tracer after it loads; until then requests carry no trace context. */
export function setGatewayRequestTracer(next: GatewayTracer | undefined): void {
  tracer = next;
}

export function traceGatewayRequest(method: string): GatewayRequestTrace | undefined {
  return tracer?.request(method);
}

export function traceChatReply(runId: string, stage: ChatReplyStage): void {
  tracer?.chatReply(runId, stage);
}
