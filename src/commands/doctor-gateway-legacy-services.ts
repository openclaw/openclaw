import { isDeepStrictEqual } from "node:util";
import { LEGACY_GATEWAY_SYSTEMD_SERVICE_NAMES } from "../daemon/constants.js";
import { detectSystemdGatewayExecutionMarker } from "../daemon/inspect-markers.js";
import type { ExtraGatewayService } from "../daemon/inspect.js";
import {
  hasGatewayServiceLauncherOverride,
  type SystemdServiceReadTarget,
} from "../daemon/service-types.js";
import { isSystemctlAvailable } from "../daemon/systemd-exec.js";
import { readSystemdServiceRuntime } from "../daemon/systemd-runtime.js";
import { readSystemdServiceExecStart } from "../daemon/systemd-service-files.js";
import { uninstallUserSystemdGatewayUnit } from "../daemon/systemd.js";
import { readGatewayLockProcessCmdline } from "../infra/gateway-lock-process.js";
import { hasCommandProcessCleanupError } from "../process/exec-result.js";
import type { RuntimeEnv } from "../runtime.js";

async function matchesLegacyUnit(target: SystemdServiceReadTarget): Promise<boolean> {
  try {
    if (!(await isSystemctlAvailable(process.env))) {
      return true;
    }
    const command = await readSystemdServiceExecStart(process.env, {
      systemdReadTarget: target,
      requireEffective: true,
    });
    if (
      !command ||
      command.sourcePath !== target.unitPath ||
      hasGatewayServiceLauncherOverride(command)
    ) {
      return false;
    }
    const { programArguments } = command;
    const marker = detectSystemdGatewayExecutionMarker([
      { path: programArguments[0] ?? "", programArguments },
    ]);
    if (marker !== "clawdbot") {
      return false;
    }
    const { status, pid } = await readSystemdServiceRuntime(process.env, {
      systemdReadTarget: target,
    });
    return (
      (status === "stopped" && !pid) ||
      (status === "running" &&
        pid !== undefined &&
        isDeepStrictEqual(readGatewayLockProcessCmdline(pid, "linux", 1000), programArguments))
    );
  } catch (error) {
    if (hasCommandProcessCleanupError(error)) {
      throw error;
    }
    return false;
  }
}

export async function classifyLegacyServices(services: ExtraGatewayService[]) {
  const darwinUserServices: { label: string; plistPath: string }[] = [];
  const linuxUserServices: SystemdServiceReadTarget[] = [];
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
      const target = { scope: svc.scope, unitName: svc.label, unitPath: svc.sourcePath ?? "" };
      if (target.unitPath && (await matchesLegacyUnit(target))) {
        linuxUserServices.push(target);
      } else {
        failed.push(`${svc.label} (could not verify which service would stop)`);
      }
    }
  }

  const names = [
    ...darwinUserServices.map((service) => service.label),
    ...linuxUserServices.map((service) => service.unitName),
  ];
  return { darwinUserServices, linuxUserServices, names, backups, failed };
}

export async function cleanupLegacyLinuxUserServices(
  services: SystemdServiceReadTarget[],
  runtime: RuntimeEnv,
): Promise<{ removed: string[]; failed: string[] }> {
  const removed: string[] = [];
  const failed: string[] = [];

  for (const target of services) {
    if (!(await matchesLegacyUnit(target))) {
      failed.push(`${target.unitName} (could not verify which service would stop)`);
      continue;
    }
    try {
      await uninstallUserSystemdGatewayUnit({
        env: { ...process.env, OPENCLAW_SYSTEMD_UNIT: target.unitName },
        stdout: process.stdout,
        target,
      });
      removed.push(`${target.unitName} -> ${target.unitPath}`);
    } catch (err) {
      runtime.error(`Legacy Linux gateway cleanup failed: ${String(err)}`);
      failed.push(`${target.unitName} (linux cleanup failed)`);
    }
  }

  return { removed, failed };
}
