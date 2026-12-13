import type { OpenClawConfig } from "../../config/types.openclaw.js";

export type GatewayRunRuntimeHooks = {
  startDebugProxyCapture?: () => Promise<void>;
  /** Exact Gateway cleanup disposition; absent when startup never reached its owner. */
  onProcessResourcesSettled?: (outcome: "drained" | "retained") => void;
  releaseManagedProxy?: () => Promise<void> | void;
  refreshManagedProxy?: (config: OpenClawConfig["proxy"]) => Promise<void> | void;
};

let activeGatewayRunRuntimeHooks: GatewayRunRuntimeHooks = {};

export function getGatewayRunRuntimeHooks(): GatewayRunRuntimeHooks {
  return activeGatewayRunRuntimeHooks;
}

export function installGatewayRunRuntimeHooks(hooks: GatewayRunRuntimeHooks): () => void {
  const previous = activeGatewayRunRuntimeHooks;
  activeGatewayRunRuntimeHooks = hooks;
  return () => {
    if (activeGatewayRunRuntimeHooks === hooks) {
      activeGatewayRunRuntimeHooks = previous;
    }
  };
}
