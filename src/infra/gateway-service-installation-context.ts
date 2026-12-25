import { AsyncLocalStorage } from "node:async_hooks";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

export type GatewayServiceInstallation = {
  root: string;
  version: string;
  cliVersion: string;
  databasePath: string;
};

export type GatewayServiceInstallationContext = {
  installation?: GatewayServiceInstallation;
  ensureReady?: () => Promise<GatewayServiceInstallation | undefined>;
  start?: { deadlineAt: number; maintenancePid: number };
};

const installations = resolveGlobalSingleton(
  Symbol.for("openclaw.gatewayServiceInstallation"),
  () => new AsyncLocalStorage<GatewayServiceInstallationContext>(),
);

export function withGatewayServiceInstallation<T>(
  context: GatewayServiceInstallationContext,
  run: () => T,
): T {
  return installations.run(context, run);
}

export function getGatewayServiceInstallation(): GatewayServiceInstallation | undefined {
  return installations.getStore()?.installation;
}

export async function ensureGatewayServiceInstallationReady(): Promise<
  GatewayServiceInstallation | undefined
> {
  const context = installations.getStore();
  if (!context) {
    return undefined;
  }
  if (context.ensureReady) {
    return await context.ensureReady();
  }
  return context.installation;
}

export function getGatewayServiceInstallationContext() {
  return installations.getStore();
}
