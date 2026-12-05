import type { RequestFrame } from "../../packages/gateway-protocol/src/index.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

// Nested in-process dispatch may inherit an authenticated client, but it creates a new frame.
// Only the socket ingress binds a frame; neither JSON fields nor an agent-supplied request id qualify.
const directRequests = resolveGlobalSingleton(
  Symbol.for("openclaw.directGatewayRequests"),
  () => new WeakSet<RequestFrame>(),
);

export function bindDirectGatewayRequest(req: RequestFrame): RequestFrame {
  directRequests.add(req);
  return req;
}

export function isDirectGatewayRequest(req: RequestFrame): boolean {
  return directRequests.has(req);
}
