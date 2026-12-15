import fs from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { isHelpOrVersionInvocation } from "../cli/argv-invocation.js";
import { allListenersOwnedByRuntimePid } from "../cli/daemon-cli/restart-port-ownership.js";
import { LEGACY_GATEWAY_SYSTEMD_SERVICE_NAMES } from "../daemon/constants.js";
import { detectGatewayLauncherMarker, hasGatewayServiceMarker } from "../daemon/inspect-markers.js";
import type { ExtraGatewayService } from "../daemon/inspect.js";
import {
  readCorrespondingLaunchAgentCommand,
  readLoadedLaunchAgentState,
} from "../daemon/launchd-runtime.js";
import { ServiceInspectionError } from "../daemon/service-inspection-error.js";
import {
  hasGatewayServiceLauncherOverride,
  type GatewayServiceCommandInspection,
  type SystemdServiceReadTarget,
} from "../daemon/service-types.js";
import { isSystemctlAvailable } from "../daemon/systemd-exec.js";
import { readSystemdServiceRuntime } from "../daemon/systemd-runtime.js";
import { readSystemdServiceExecStart } from "../daemon/systemd-service-files.js";
import { isSystemdNotBooted } from "../daemon/systemd-unavailable.js";
import { splitSystemdLogicalLines } from "../daemon/systemd-unit.js";
import { uninstallUserSystemdGatewayUnit } from "../daemon/systemd.js";
import { ignoreMissingPath } from "../infra/errno.js";
import { readGatewayLockProcessCmdline } from "../infra/gateway-lock-process.js";
import { inspectPortUsage } from "../infra/ports-inspect.js";
import { parseTcpPortFromArgs } from "../infra/tcp-port.js";
import { hasCommandProcessCleanupError } from "../process/exec-result.js";
import type { RuntimeEnv } from "../runtime.js";

type LegacyLaunchAgent = { label: string; plistPath: string };

export async function matchesLegacyLaunchAgent({ label, plistPath }: LegacyLaunchAgent) {
  try {
    const env = { ...process.env, OPENCLAW_LAUNCHD_LABEL: label };
    const { launchAgent, loadState, command } = await readLoadedLaunchAgentState(env, {
      plistPath,
    });
    if (!launchAgent) {
      return loadState.status === "not-loaded";
    }
    return Boolean(
      command &&
      launchAgent.sourcePath === plistPath &&
      !hasGatewayServiceMarker(command.environment) &&
      (await detectGatewayLauncherMarker(
        "darwin",
        command.programArguments,
        command.workingDirectory,
      )) === "clawdbot" &&
      (await readCorrespondingLaunchAgentCommand(env, launchAgent, 5_000, plistPath)),
    );
  } catch (error) {
    if (hasCommandProcessCleanupError(error)) {
      throw error;
    }
    return false;
  }
}

type LinuxCleanup = { target: SystemdServiceReadTarget; action: "service" | string[] };

function isLegacyUnitName(label: string) {
  return LEGACY_GATEWAY_SYSTEMD_SERVICE_NAMES.some((name) => label === `${name}.service`);
}

export async function verifyLegacyLinuxUnit(svc: ExtraGatewayService) {
  const { platform, scope, label, sourcePath } = svc;
  if (platform !== "linux" || scope !== "user" || !sourcePath || !isLegacyUnitName(label)) {
    return undefined;
  }
  const target: SystemdServiceReadTarget = { scope, unitName: label, unitPath: sourcePath };
  const action = await legacyUnitAction(target);
  return action ? { target, action } : undefined;
}

async function legacyUnitAction(
  target: SystemdServiceReadTarget,
): Promise<LinuxCleanup["action"] | undefined> {
  try {
    const available = await isSystemctlAvailable(process.env);
    let inspection: GatewayServiceCommandInspection | undefined;
    const command = await readSystemdServiceExecStart(process.env, {
      systemdReadTarget: target,
      requireEffective: available,
      onCommandInspection: (result) => {
        inspection = result;
      },
    });
    if (
      inspection?.kind === "unavailable" &&
      !(
        inspection.error instanceof ServiceInspectionError &&
        inspection.error.reason === "service-manager-unavailable" &&
        (await isSystemdNotBooted())
      )
    ) {
      return undefined;
    }
    if (
      !command ||
      command.sourcePath !== target.unitPath ||
      ((available || command.definitionPaths?.length) && hasGatewayServiceLauncherOverride(command))
    ) {
      return undefined;
    }
    const { programArguments, workingDirectory } = command;
    if (
      isHelpOrVersionInvocation(programArguments) ||
      (await detectGatewayLauncherMarker("linux", programArguments, workingDirectory)) !==
        "clawdbot"
    ) {
      return undefined;
    }
    const definitions =
      command.definitionPaths ?? (command.managedDefinition ? [target.unitPath] : []);
    for (const file of definitions) {
      const lines = splitSystemdLogicalLines(await fs.readFile(file, "utf8"));
      if (
        lines.some((line) =>
          /^\s*(?:Bind(?:ReadOnly)?Paths|RootDirectory|RootImage)\s*=\s*\S/u.test(line),
        )
      ) {
        return undefined;
      }
    }
    const backup = `${target.unitPath}.bak`;
    const hasBackup = await fs.access(backup).then(() => true, ignoreMissingPath);
    if (!available) {
      return hasBackup ? [target.unitPath, backup] : [target.unitPath];
    }
    const { status, pid } = await readSystemdServiceRuntime(process.env, {
      systemdReadTarget: target,
    });
    if (status === "stopped" && !pid) {
      return "service";
    }
    if (status !== "running" || !pid) {
      return undefined;
    }
    const argv = readGatewayLockProcessCmdline(pid, "linux", 1000);
    if (isDeepStrictEqual(argv, programArguments)) {
      return "service";
    }
    const port = parseTcpPortFromArgs(programArguments);
    const env = command.environment;
    if (
      argv?.length !== 1 ||
      (argv[0] !== "clawdbot" && argv[0] !== "clawdbot-gateway") ||
      !port ||
      env?.CLAWDBOT_SERVICE_MARKER !== "clawdbot" ||
      env.CLAWDBOT_SERVICE_KIND !== "gateway" ||
      env.CLAWDBOT_SYSTEMD_UNIT !== target.unitName ||
      env.CLAWDBOT_GATEWAY_PORT !== String(port)
    ) {
      return undefined;
    }
    const usage = await inspectPortUsage(port, { knownRuntimePid: pid });
    return usage.status === "busy" && allListenersOwnedByRuntimePid(usage.listeners, pid)
      ? "service"
      : undefined;
  } catch (error) {
    if (hasCommandProcessCleanupError(error)) {
      throw error;
    }
    return undefined;
  }
}

function unverifiedUnit(unitName: string) {
  return `Doctor couldn't verify ${unitName} and left it unchanged. Check the service file listed above. If systemctl is available, run systemctl --user status -- ${unitName}`;
}

export async function classifyLegacyServices(services: ExtraGatewayService[]) {
  const darwinUserServices: LegacyLaunchAgent[] = [];
  const linuxUserServices: LinuxCleanup[] = [];
  const backups: string[] = [];
  const failed: string[] = [];

  for (const svc of services) {
    if (!svc.legacy) {
      continue;
    }
    if (svc.scope !== "user" || svc.platform === "win32") {
      failed.push(`${svc.label} (${svc.platform === "win32" ? svc.platform : svc.scope})`);
    } else if (svc.platform === "darwin") {
      if (!svc.sourcePath) {
        failed.push(`${svc.label} (missing plist path)`);
        continue;
      }
      const agent = { label: svc.label, plistPath: svc.sourcePath };
      if (await matchesLegacyLaunchAgent(agent)) {
        darwinUserServices.push(agent);
      } else {
        failed.push(`${svc.label} (could not verify the loaded service)`);
      }
    } else if (!isLegacyUnitName(svc.label)) {
      failed.push(`${svc.label} (legacy unit name not recognized)`);
    } else if (svc.sourcePath?.endsWith(`/${svc.label}.bak`)) {
      backups.push(svc.sourcePath);
    } else {
      const verified = await verifyLegacyLinuxUnit(svc);
      if (verified) {
        linuxUserServices.push(verified);
      } else {
        failed.push(unverifiedUnit(svc.label));
      }
    }
  }

  const names = darwinUserServices.map((service) => service.label);
  const unitFiles: string[] = [];
  for (const { target, action } of linuxUserServices) {
    if (action === "service") {
      names.push(target.unitName);
    } else {
      unitFiles.push(...action);
    }
  }
  return { darwinUserServices, linuxUserServices, names, unitFiles, backups, failed };
}

export async function cleanupLegacyLinuxUserServices(
  services: LinuxCleanup[],
  runtime: RuntimeEnv,
): Promise<{ removed: string[]; failed: string[] }> {
  const removed: string[] = [];
  const failed: string[] = [];

  for (const { target, action } of services) {
    if (!isDeepStrictEqual(await legacyUnitAction(target), action)) {
      failed.push(unverifiedUnit(target.unitName));
      continue;
    }
    try {
      if (action === "service") {
        await uninstallUserSystemdGatewayUnit({
          env: { ...process.env, OPENCLAW_SYSTEMD_UNIT: target.unitName },
          stdout: process.stdout,
          target,
        });
        removed.push(`${target.unitName} -> ${target.unitPath}`);
      } else {
        for (const file of action) {
          await fs.unlink(file);
          removed.push(file);
        }
      }
    } catch (err) {
      runtime.error(`Legacy Linux gateway cleanup failed: ${String(err)}`);
      failed.push(`${target.unitName} (linux cleanup failed)`);
    }
  }

  return { removed, failed };
}
