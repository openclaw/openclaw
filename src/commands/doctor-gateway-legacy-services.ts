import { LEGACY_GATEWAY_SYSTEMD_SERVICE_NAMES } from "../daemon/constants.js";
import type { ExtraGatewayService } from "../daemon/inspect.js";
import {
  LegacySystemdCleanupError,
  type LegacySystemdRemoval,
  uninstallLegacySystemdUnits,
} from "../daemon/systemd.js";
import type { RuntimeEnv } from "../runtime.js";

export function classifyLegacyServices(legacyServices: ExtraGatewayService[]): {
  darwinUserServices: ExtraGatewayService[];
  linuxUserServices: ExtraGatewayService[];
  failed: string[];
} {
  const darwinUserServices: ExtraGatewayService[] = [];
  const linuxUserServices: ExtraGatewayService[] = [];
  const failed: string[] = [];

  for (const svc of legacyServices) {
    const userServices =
      svc.platform === "darwin"
        ? darwinUserServices
        : svc.platform === "linux"
          ? linuxUserServices
          : undefined;
    if (userServices && svc.scope === "user") {
      if (
        svc.platform === "linux" &&
        !LEGACY_GATEWAY_SYSTEMD_SERVICE_NAMES.some((name) => svc.label === `${name}.service`)
      ) {
        failed.push(`${svc.label} (legacy unit name not recognized)`);
      } else {
        userServices.push(svc);
      }
    } else {
      failed.push(`${svc.label} (${userServices ? svc.scope : svc.platform})`);
    }
  }

  return { darwinUserServices, linuxUserServices, failed };
}

export async function cleanupLegacyLinuxUserServices(
  services: ExtraGatewayService[],
  runtime: RuntimeEnv,
): Promise<{ removed: string[]; failed: string[] }> {
  const removed: string[] = [];
  const failed: string[] = [];
  let removedUnits: LegacySystemdRemoval[] = [];
  let cleanupFailed = false;

  try {
    removedUnits = await uninstallLegacySystemdUnits({
      env: process.env,
      stdout: process.stdout,
    });
  } catch (err) {
    cleanupFailed = true;
    if (err instanceof LegacySystemdCleanupError) {
      removedUnits = err.removedUnits;
    }
    runtime.error(`Legacy Linux gateway cleanup failed: ${String(err)}`);
  }
  for (const label of new Set(services.map((svc) => svc.label))) {
    const artifacts = removedUnits.filter((unit) => `${unit.name}.service` === label);
    if (cleanupFailed) {
      failed.push(`${label} (linux cleanup failed)`);
    } else if (artifacts.length === 0) {
      failed.push(`${label} (legacy Gateway ownership could not be verified)`);
    }
    for (const artifact of artifacts) {
      removed.push(
        artifact.kind === "backup"
          ? `${label}.bak -> ${artifact.backupPath}`
          : `${label} -> ${artifact.unitPath}`,
      );
    }
  }

  return { removed, failed };
}
