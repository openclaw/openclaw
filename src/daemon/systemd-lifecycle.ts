import fs from "node:fs/promises";
import path from "node:path";
import { ignoreMissingPath } from "../infra/errno.js";
import {
  classifyOpenClawArgv,
  readProcessPackageIdentity,
} from "../infra/gateway-process-argv.js";
import { GATEWAY_SERVICE_STOP_TIMEOUT_MS } from "../infra/gateway-shutdown-budget.js";
import { LEGACY_GATEWAY_SYSTEMD_SERVICE_NAMES } from "./constants.js";
import { hasGatewaySubcommandArg } from "./inspect-markers.js";
import { formatLine } from "./output.js";
import { resolveRuntimeScriptPosition } from "./runtime-binary.js";
import { createGatewayLifecycleMutationReporter } from "./service-mutation.js";
import { hasGatewayServiceLauncherOverride } from "./service-types.js";
import type {
  GatewayServiceCommandConfig,
  GatewayServiceControlArgs,
  GatewayServiceEnv,
  GatewayServiceManageArgs,
  GatewayServiceRestartResult,
  SystemdServiceReadTarget,
} from "./service-types.js";
import {
  assertSystemdAvailable,
  disableSystemdUserUnitForRemoval,
  execSystemctl,
  execSystemctlUser,
  isRunningAsRoot,
  isSystemctlAvailable,
  reloadSystemdUserManager,
  systemdInspectionError,
} from "./systemd-exec.js";
import {
  assertNoSystemGatewayOwnershipForActivation,
  findInstalledSystemdGatewayScope,
} from "./systemd-scope.js";
import {
  readSystemdServiceExecStart,
  resolveSystemdServiceName,
  resolveSystemdUnitPath,
  resolveSystemdUnitPathForName,
} from "./systemd-service-files.js";
import { activateSystemdServiceIdentity } from "./systemd-service-identity.js";
import { readSystemdGatewayStopTimeout } from "./systemd-stop-policy.js";

export function assertSystemdServiceActionAllowed(
  target: SystemdServiceReadTarget | null | undefined,
  action: "start" | "stop" | "restart",
): void {
  if (target?.scope === "system" && !isRunningAsRoot()) {
    throw new Error(
      `${target.unitName} is a system-scope unit; run \`sudo systemctl ${action} ${target.unitName}\` to ${action} it (${target.unitPath})`,
    );
  }
}

async function runSystemdServiceAction(
  params: GatewayServiceControlArgs,
  action: "start" | "stop" | "restart",
) {
  const env = params.env ?? process.env;
  const label = { start: "Started", stop: "Stopped", restart: "Restarted" }[action];
  const reportMutation = createGatewayLifecycleMutationReporter(params.onMutation);
  const report = (unitName: string) => {
    reportMutation(`systemctl-${action}`);
    params.stdout.write(`${formatLine(`${label} systemd service`, unitName)}\n`);
  };
  const warn =
    params.warn ??
    ((message: string) => params.stdout.write(`${formatLine("Warning", message)}\n`));
  const installed = params.systemdIdentity ?? (await findInstalledSystemdGatewayScope(env));
  const unitName = installed?.unitName ?? `${resolveSystemdServiceName(env)}.service`;
  assertSystemdServiceActionAllowed(installed, action);
  if (installed?.scope !== "system" && action !== "stop") {
    if (!params.systemdIdentity) {
      await assertSystemdAvailable(env);
    }
    await assertNoSystemGatewayOwnershipForActivation({ ...env, OPENCLAW_SYSTEMD_UNIT: unitName });
  }
  if (params.systemdIdentity) {
    await activateSystemdServiceIdentity({
      identity: params.systemdIdentity,
      action,
      assertCurrent: params.assertCurrent,
      beforeMutation: params.beforeMutation,
      beforeEffect: params.beforeEffect,
      prepareEffect: params.prepareEffect,
      warn,
    });
    report(params.systemdIdentity.unitName);
    return;
  }
  let commandTimeoutMs: number | undefined;
  if (action === "stop") {
    params.assertCurrent?.();
    const effective = await readSystemdGatewayStopTimeout({ env }, installed ?? undefined);
    params.assertCurrent?.();
    const timeout =
      effective !== undefined && Number.isFinite(effective)
        ? effective
        : GATEWAY_SERVICE_STOP_TIMEOUT_MS;
    if (effective === undefined || !Number.isFinite(effective)) {
      warn(
        `Gateway service stop timeout is ${effective === undefined ? "unverified" : "unbounded"}; limiting the systemctl stop command to ${timeout + 5_000}ms. Operator policy is unchanged.`,
      );
    }
    commandTimeoutMs = timeout + 5_000;
  }
  let runSystemctl: (args: string[]) => ReturnType<typeof execSystemctl>;
  if (installed?.scope === "system") {
    runSystemctl = (args) => {
      params.assertCurrent?.();
      return execSystemctl(args, env, commandTimeoutMs, params.beforeEffect);
    };
  } else {
    runSystemctl = (args) =>
      execSystemctlUser(
        env,
        args,
        commandTimeoutMs,
        params.assertCurrent,
        action === "stop" ? { warn } : undefined,
        params.beforeEffect,
      );
  }
  if (action !== "stop") {
    await runSystemctl(["reset-failed", unitName]);
    params.assertCurrent?.();
  }
  if (action === "restart") {
    params.onRestartAttempted?.();
  }
  const res = await runSystemctl([action, unitName]);
  if (res.code !== 0) {
    throw systemdInspectionError(
      res,
      `systemctl ${action} failed: ${res.stderr || res.stdout}`.trim(),
      installed?.scope,
    );
  }
  report(unitName);
}

export async function startSystemdService(args: GatewayServiceControlArgs): Promise<void> {
  await runSystemdServiceAction(args, "start");
}

export async function stopSystemdService(args: GatewayServiceControlArgs): Promise<void> {
  await runSystemdServiceAction(args, "stop");
}

export async function restartSystemdService(
  args: GatewayServiceControlArgs,
): Promise<GatewayServiceRestartResult> {
  await runSystemdServiceAction(args, "restart");
  return { outcome: "completed" };
}

type LegacySystemdUnit = {
  name: string;
  unitPath: string;
};

async function isLegacyGatewayCommand(command: GatewayServiceCommandConfig): Promise<boolean> {
  if (!hasGatewaySubcommandArg(command.programArguments)) {
    return false;
  }
  if (
    classifyOpenClawArgv(command.programArguments, {
      command: "gateway",
      cwd: command.workingDirectory,
      requirePackageIdentity: true,
    }).kind === "openclaw"
  ) {
    return true;
  }
  const { position } = resolveRuntimeScriptPosition(command.programArguments);
  const entry = typeof position === "number" ? command.programArguments[position] : undefined;
  if (!entry || !path.isAbsolute(entry)) {
    return false;
  }
  const resolved = await fs.realpath(entry).catch(ignoreMissingPath);
  if (
    !resolved ||
    path.basename(path.dirname(resolved)) !== "dist" ||
    !["entry.js", "index.js"].includes(path.basename(resolved)) ||
    !(await fs.stat(resolved)).isFile()
  ) {
    return false;
  }
  const identity = readProcessPackageIdentity(path.dirname(path.dirname(resolved)));
  return identity.kind === "package" && identity.name === "clawdbot";
}

async function findLegacySystemdUnits(env: GatewayServiceEnv): Promise<LegacySystemdUnit[]> {
  const results: LegacySystemdUnit[] = [];
  if (!(await isSystemctlAvailable(env))) {
    return results;
  }
  for (const name of LEGACY_GATEWAY_SYSTEMD_SERVICE_NAMES) {
    const unitPath = resolveSystemdUnitPathForName(env, name);
    const definition = await fs.lstat(unitPath).catch(ignoreMissingPath);
    if (!definition?.isFile()) {
      continue;
    }
    const command = await readSystemdServiceExecStart(env, {
      systemdReadTarget: { scope: "user", unitName: `${name}.service`, unitPath },
      requireEffective: true,
    });
    if (
      command?.sourcePath === unitPath &&
      !hasGatewayServiceLauncherOverride(command) &&
      (await isLegacyGatewayCommand(command))
    ) {
      results.push({ name, unitPath });
    }
  }
  return results;
}

export async function uninstallLegacySystemdUnits({
  env,
  stdout,
}: GatewayServiceManageArgs): Promise<LegacySystemdUnit[]> {
  const units = await findLegacySystemdUnits(env);
  if (units.length === 0) {
    return units;
  }

  let removedAny = false;
  for (const unit of units) {
    await disableSystemdUserUnitForRemoval(env, `${unit.name}.service`);

    try {
      await fs.unlink(unit.unitPath);
      removedAny = true;
      stdout.write(`${formatLine("Removed legacy systemd service", unit.unitPath)}\n`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
      stdout.write(`Legacy systemd unit not found at ${unit.unitPath}\n`);
    }
    await fs.unlink(`${unit.unitPath}.bak`).catch(ignoreMissingPath);
  }
  if (removedAny) {
    await reloadSystemdUserManager(env);
  }

  return units;
}

type UninstallUserSystemdGatewayUnitResult = {
  unitName: string;
  unitPath: string;
  removed: boolean;
  disabled: boolean;
};

export async function uninstallUserSystemdGatewayUnit({
  env,
  stdout,
  target,
}: GatewayServiceManageArgs & {
  target?: SystemdServiceReadTarget;
}): Promise<UninstallUserSystemdGatewayUnitResult> {
  const installed = await findInstalledSystemdGatewayScope(env);
  if (target) {
    if (target.scope !== "user") {
      throw new Error(
        `Confirmed systemd unit ${target.unitName} is ${target.scope}-scope; refusing user-scope cleanup`,
      );
    }
    if (
      installed?.scope === "user" &&
      (installed.unitName !== target.unitName || installed.unitPath !== target.unitPath)
    ) {
      throw new Error(
        `Confirmed user systemd unit ${target.unitName} changed to ${installed.unitName}; refusing cleanup`,
      );
    }
  }
  const userUnit = target ?? (installed?.scope === "user" ? installed : undefined);
  const unitName = userUnit?.unitName ?? `${resolveSystemdServiceName(env)}.service`;
  const unitPath = userUnit?.unitPath ?? resolveSystemdUnitPath(env);
  let disabled = false;
  if (await isSystemctlAvailable(env)) {
    await disableSystemdUserUnitForRemoval(env, unitName);
    disabled = true;
  } else {
    stdout.write(
      `systemctl unavailable; removing unit file only: ${unitName}. A loaded unit keeps running until systemd reloads.\n`,
    );
  }
  let removed = false;
  try {
    await fs.unlink(unitPath);
    removed = true;
    stdout.write(`${formatLine("Removed user-scope systemd service", unitPath)}\n`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
    stdout.write(`User-scope systemd unit not found at ${unitPath}\n`);
  }
  await fs.unlink(`${unitPath}.bak`).catch(ignoreMissingPath);
  if (removed && disabled) {
    await reloadSystemdUserManager(env);
  }
  return { unitName, unitPath, removed, disabled };
}
