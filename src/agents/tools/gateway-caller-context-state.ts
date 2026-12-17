import { AsyncContext } from "../../shared/async-context.js";

export type GatewayToolCallerModelSource = Readonly<{
  agentId: string;
  sessionKey: string;
  nativeWebSearch?: import("../isolated-completion-types.js").NativeWebSearchBinding;
}>;

const key = Symbol("gatewayToolCaller");
const source = new AsyncContext<GatewayToolCallerModelSource>(key);

export function createGatewayToolCallerStorage<T extends GatewayToolCallerModelSource>() {
  return new AsyncContext<T>(key);
}

export function getGatewayToolCallerModelSource(): GatewayToolCallerModelSource | undefined {
  return source.getStore();
}
