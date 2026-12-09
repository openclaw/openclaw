// Private Gateway config helpers keep bundled cold-start paths out of broad SDK barrels.
export { resolveGatewayPort } from "../config/paths.js";
export { classifyGatewayProbePath } from "../gateway/gateway-http-route-contracts.js";
export {
  isProtectedPluginRoutePathFromContext,
  resolvePluginRoutePathContext,
} from "../gateway/server/plugins-http/path-context.js";
export { hasUnresolvedConfigValue } from "../config/unresolved-config-value.js";
export { isNamedOperatorRoleEnforcementEnabled } from "../gateway/operator-role-enforcement.js";
// Person-facing refusal sentences come from the one Gateway refusal owner.
export { operatorRefusalText } from "../gateway/operator-refusal.js";

export async function resolveLocalHostIdentityV1(create: boolean): Promise<string | null> {
  const owner = await import("../infra/device-identity-async.js");
  const identity = create
    ? await owner.loadOrCreateProcessDeviceIdentityAsync()
    : await owner.loadDeviceIdentityIfPresentAsync();
  return identity?.deviceId ?? null;
}

export async function resolveAuthenticatedLocalGatewayTargetV1(): Promise<{
  port: number;
  url: string;
} | null> {
  const { gatherDaemonStatus } = await import("../cli/daemon-cli/status.gather.js");
  const status = await gatherDaemonStatus({
    rpc: { timeout: "5000", json: true },
    probe: true,
    requireRpc: true,
    deep: false,
  });
  if (!status.rpc?.ok || !status.gateway) {
    return null;
  }
  return {
    port: status.gateway.port,
    url: status.gateway.probeUrl,
  };
}
