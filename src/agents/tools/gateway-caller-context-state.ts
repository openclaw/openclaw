import { AsyncContext } from "../../shared/async-context.js";

export type GatewayToolCallerModelSource = Readonly<{
  agentId: string;
  sessionKey: string;
  nativeWebSearch?: import("../isolated-completion-types.js").NativeWebSearchBinding;
}>;

export type GatewayNativeWebSearchSelection = Readonly<{
  pluginId: string;
  target: { agentId: string; sessionKey: string };
  binding?: import("../isolated-completion-types.js").NativeWebSearchBinding;
  signal: AbortSignal;
  assertCurrent: () => void;
  authorize: () => Promise<void>;
}>;
const nativeSelection = new AsyncContext<GatewayNativeWebSearchSelection>(
  Symbol("gatewayNativeWebSearchSelection"),
);
export function readGatewayNativeWebSearchSelection(pluginId?: string) {
  const selected = nativeSelection.getStore();
  return selected?.pluginId === pluginId ? selected : undefined;
}
export function withGatewayNativeWebSearchSelection<T>(
  selected: GatewayNativeWebSearchSelection | undefined,
  run: () => T,
): T {
  if (selected === undefined && nativeSelection.getStore() === undefined) {
    return run();
  }
  return nativeSelection.run(selected, run);
}

const key = Symbol("gatewayToolCaller");
const source = new AsyncContext<GatewayToolCallerModelSource>(key);

export function createGatewayToolCallerStorage<T extends GatewayToolCallerModelSource>() {
  return new AsyncContext<T>(key);
}

export function getGatewayToolCallerModelSource(): GatewayToolCallerModelSource | undefined {
  return source.getStore();
}
