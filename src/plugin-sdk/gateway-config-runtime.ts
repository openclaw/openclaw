import type { resolveSandboxedSessionCreation as ResolveSandboxedSessionCreation } from "../gateway/operator-session-run.js";
import type { TrustedSessionCreation } from "../gateway/session-creation-provenance.js";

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

/**
 * Creator and required sandbox for a session the caller's request creates later, or undefined
 * when the caller's role does not require isolation. Loaded lazily to keep this facade light.
 */
export async function resolveSandboxedSessionCreation(
  ...args: Parameters<typeof ResolveSandboxedSessionCreation>
): Promise<TrustedSessionCreation | undefined> {
  // Lazy: this facade stays dependency-light for its cold-start importers.
  const runtime = await import("../gateway/operator-session-run.js");
  return runtime.resolveSandboxedSessionCreation(...args);
}
