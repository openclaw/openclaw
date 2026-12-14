import fs from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { LEGACY_GATEWAY_SYSTEMD_SERVICE_NAMES } from "../daemon/constants.js";
import { detectGatewayLauncherMarker } from "../daemon/inspect-markers.js";
import type { ExtraGatewayService } from "../daemon/inspect.js";
import {
  hasGatewayServiceLauncherOverride,
  type SystemdServiceReadTarget,
} from "../daemon/service-types.js";
import { isSystemctlAvailable } from "../daemon/systemd-exec.js";
import { readSystemdServiceRuntime } from "../daemon/systemd-runtime.js";
import { readSystemdServiceExecStart } from "../daemon/systemd-service-files.js";
import { uninstallUserSystemdGatewayUnit } from "../daemon/systemd.js";
import { ignoreMissingPath } from "../infra/errno.js";
import { readGatewayLockProcessCmdline } from "../infra/gateway-lock-process.js";
import { hasCommandProcessCleanupError } from "../process/exec-result.js";
import type { RuntimeEnv } from "../runtime.js";

async function matchesLegacyUnit(target: SystemdServiceReadTarget): Promise<boolean> {
  try {
    const available = await isSystemctlAvailable(process.env);
    const command = await readSystemdServiceExecStart(process.env, {
      systemdReadTarget: target,
      requireEffective: available,
    });
    if (
      !command ||
      command.sourcePath !== target.unitPath ||
      (available && hasGatewayServiceLauncherOverride(command))
    ) {
      return false;
    }
    const { programArguments, workingDirectory } = available
      ? command
      : (command.managedDefinition ?? command);
    if (
      (await detectGatewayLauncherMarker("linux", programArguments, workingDirectory)) !==
      "clawdbot"
    ) {
      return false;
    }
    await fs.access(`${target.unitPath}.bak`).catch(ignoreMissingPath);
    if (!available) {
      return true;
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

function unverifiedUnit(unitName: string) {
  return `${unitName} may not be an old Gateway. Check it with systemctl --user status -- ${unitName}`;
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
        failed.push(unverifiedUnit(svc.label));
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
      failed.push(unverifiedUnit(target.unitName));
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
