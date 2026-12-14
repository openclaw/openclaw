import { LEGACY_GATEWAY_SYSTEMD_SERVICE_NAMES } from "../daemon/constants.js";
import type { ExtraGatewayService } from "../daemon/inspect.js";
import { uninstallLegacySystemdUnits } from "../daemon/systemd.js";
import type { RuntimeEnv } from "../runtime.js";

export function classifyLegacyServices(services: ExtraGatewayService[]) {
  const darwinUserServices: { label: string; plistPath: string }[] = [];
  const linuxUserServices: ExtraGatewayService[] = [];
  const backups: string[] = [];
  const failed: string[] = [];

  for (const svc of services) {
    if (!svc.legacy) {
      continue;
    }
    if (svc.scope !== "user" || svc.platform === "win32") {
      failed.push(`${svc.label} (${svc.platform === "win32" ? svc.platform : svc.scope})`);
    } else if (svc.platform === "darwin") {
      if (svc.sourcePath) {
        darwinUserServices.push({ label: svc.label, plistPath: svc.sourcePath });
      } else {
        failed.push(`${svc.label} (missing plist path)`);
      }
    } else if (
      !LEGACY_GATEWAY_SYSTEMD_SERVICE_NAMES.some((name) => svc.label === `${name}.service`)
    ) {
      failed.push(`${svc.label} (legacy unit name not recognized)`);
    } else if (svc.sourcePath?.endsWith(`/${svc.label}.bak`)) {
      backups.push(svc.sourcePath);
    } else {
      linuxUserServices.push(svc);
    }
  }

  const names = [...darwinUserServices, ...linuxUserServices].map((service) => service.label);
  return { darwinUserServices, linuxUserServices, names, backups, failed };
}

export async function cleanupLegacyLinuxUserServices(
  services: ExtraGatewayService[],
  runtime: RuntimeEnv,
): Promise<{ removed: string[]; failed: string[] }> {
  const removed: string[] = [];
  const failed: string[] = [];

  try {
    const removedUnits = await uninstallLegacySystemdUnits({
      env: process.env,
      stdout: process.stdout,
    });
    const removedByLabel: Map<string, (typeof removedUnits)[number]> = new Map(
      removedUnits.map((unit) => [`${unit.name}.service`, unit] as const),
    );
    for (const svc of services) {
      const removedUnit = removedByLabel.get(svc.label);
      if (!removedUnit) {
        failed.push(`${svc.label} (legacy unit name not recognized)`);
        continue;
      }
      removed.push(`${svc.label} -> ${removedUnit.unitPath}`);
    }
  } catch (err) {
    runtime.error(`Legacy Linux gateway cleanup failed: ${String(err)}`);
    for (const svc of services) {
      failed.push(`${svc.label} (linux cleanup failed)`);
    }
  }

  return { removed, failed };
}
