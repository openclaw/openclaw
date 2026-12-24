export const DEVICE_WORKER_PROVIDER_ID = "device";

/**
 * Paired devices run commands from their own OpenClaw install, gated by advertised capabilities.
 * Every other environment runs the Gateway's worker bundle and must match its current build.
 */
export function usesGatewayWorkerBundle(environment: { providerId: string }): boolean {
  return environment.providerId !== DEVICE_WORKER_PROVIDER_ID;
}
