import { AsyncContext } from "../../shared/async-context.js";

export type GatewayToolCallerModelSource = Readonly<{
  agentId: string;
  sessionKey: string;
  assertToolAllowed?: (name: string) => void;
}>;

// Source-hosted Gateways and built plugins must consume the same admitted caller.
const key = Symbol.for("openclaw.gatewayToolCaller");
const source = new AsyncContext<GatewayToolCallerModelSource>(key);

export function createGatewayToolCallerStorage<T extends GatewayToolCallerModelSource>() {
  return new AsyncContext<T>(key);
}

export function getGatewayToolCallerModelSource(): GatewayToolCallerModelSource | undefined {
  return source.getStore();
}
