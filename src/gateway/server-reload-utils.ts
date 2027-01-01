import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isSecretRef } from "../config/types.secrets.js";
import { settlesWithin } from "../shared/settle-within.js";
import { isRecord } from "../utils.js";
import { reloadPlanNeedsRecovery } from "./config-reload-recovery.js";
import type { GatewayReloadPlan } from "./config-reload.js";
import { GatewayReloadRequiresRecoveryOwnerError } from "./server-reload-contracts.js";

function projectCanonicalSecretRefsOntoRuntime(
  sourceValue: unknown,
  runtimeValue: unknown,
): unknown {
  if (isSecretRef(sourceValue)) {
    return sourceValue;
  }
  if (Array.isArray(sourceValue)) {
    const runtimeArray = Array.isArray(runtimeValue) ? runtimeValue : [];
    return sourceValue.map((entry, index) =>
      projectCanonicalSecretRefsOntoRuntime(entry, runtimeArray[index]),
    );
  }
  if (isRecord(sourceValue)) {
    const runtimeRecord = isRecord(runtimeValue) ? runtimeValue : {};
    const projected: Record<string, unknown> = { ...runtimeRecord };
    for (const [key, entry] of Object.entries(sourceValue)) {
      projected[key] = projectCanonicalSecretRefsOntoRuntime(entry, runtimeRecord[key]);
    }
    return projected;
  }
  return runtimeValue === undefined ? sourceValue : runtimeValue;
}

export function restoreCanonicalSecretRefs(
  runtimeConfig: OpenClawConfig,
  sourceConfig: OpenClawConfig,
): OpenClawConfig {
  return projectCanonicalSecretRefsOntoRuntime(sourceConfig, runtimeConfig) as OpenClawConfig;
}

export function assertIrreversibleReloadPlanHasRecoveryOwner(
  plan: GatewayReloadPlan,
  restartRecoveryAvailable: boolean | undefined,
): void {
  if (restartRecoveryAvailable !== false) {
    return;
  }
  if (plan.restartGateway) {
    throw new GatewayReloadRequiresRecoveryOwnerError("gateway restart");
  }
  if (plan.pluginLifecycle && plan.reloadPlugins) {
    return;
  }
  if (reloadPlanNeedsRecovery(plan)) {
    throw new GatewayReloadRequiresRecoveryOwnerError("irreversible hot reload");
  }
}

export async function disposeMcpRuntimesWithTimeout(params: {
  dispose: () => Promise<void>;
  timeoutMs: number;
  onWarn: (message: string) => void;
}) {
  const label = "bundle-mcp runtime disposal during config reload";
  const disposePromise = Promise.resolve()
    .then(params.dispose)
    .catch((error: unknown) => {
      params.onWarn(`${label} failed: ${String(error)}`);
    });
  if (!(await settlesWithin(disposePromise, params.timeoutMs))) {
    params.onWarn(`${label} exceeded ${params.timeoutMs}ms; continuing`);
  }
}
