import fs from "node:fs/promises";
import path from "node:path";
import { ignoreMissingPath } from "../infra/errno.js";
import { GATEWAY_SERVICE_STOP_TIMEOUT_MS } from "../infra/gateway-shutdown-budget.js";
import { isPathInside } from "../infra/path-guards.js";
import { LEGACY_GATEWAY_SYSTEMD_SERVICE_NAMES } from "./constants.js";
import { formatLine } from "./output.js";
import { resolveDaemonHomeDir } from "./paths.js";
import { createGatewayLifecycleMutationReporter } from "./service-mutation.js";
import type {
  GatewayServiceControlArgs,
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
  findSystemdUserUnitForRemoval,
} from "./systemd-scope.js";
import {
  resolveSystemdServiceName,
  resolveSystemdUnitPath,
  resolveSystemdUnitPathForName,
} from "./systemd-service-files.js";
import { activateSystemdServiceIdentity } from "./systemd-service-identity.js";
import { readSystemdGatewayStopTimeout } from "./systemd-stop-policy.js";

/** Check the native permission before maintenance drains work it cannot stop. */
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
    // Give the manager its configured shutdown budget, then bound a wedged client.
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
    // Clear crash-loop start-limit latches only after scope ownership is proven;
    // otherwise resetting a conflicting manager could mutate the wrong service.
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

export async function removeSystemdUserUnitFiles(
  { env, stdout }: GatewayServiceManageArgs,
  unitPath: string,
): Promise<"removed" | "missing" | "shared"> {
  const unitDir = path.posix.dirname(unitPath);
  if (
    unitDir !== path.posix.dirname(resolveSystemdUnitPath(env)) &&
    !isPathInside(resolveDaemonHomeDir(env), unitPath)
  ) {
    const paths = await execSystemctlUser(env, ["show", "--property=UnitPath", "--value"], 5000);
    if (paths.code !== 0 || !paths.stdout.startsWith(`${unitDir}.control `)) {
      stdout.write("Kept the shared service file for other users.\n");
      return "shared";
    }
  }
  const removed = await fs.unlink(unitPath).then(() => true, ignoreMissingPath);
  await fs.unlink(`${unitPath}.bak`).catch(ignoreMissingPath);
  return removed ? "removed" : "missing";
}

type LegacySystemdUnit = {
  name: string;
  unitPath: string;
};

export async function uninstallLegacySystemdUnits({
  env,
  stdout,
}: GatewayServiceManageArgs): Promise<LegacySystemdUnit[]> {
  const units: LegacySystemdUnit[] = [];
  const systemctlAvailable = await isSystemctlAvailable(env);
  for (const name of LEGACY_GATEWAY_SYSTEMD_SERVICE_NAMES) {
    const installed = systemctlAvailable ? await findSystemdUserUnitForRemoval(env, [name]) : null;
    const unitPath = installed?.unitPath ?? resolveSystemdUnitPathForName(env, name);
    const exists = await fs.access(unitPath).then(() => true, ignoreMissingPath);
    const backupExists = await fs.access(`${unitPath}.bak`).then(() => true, ignoreMissingPath);
    if (
      installed ||
      exists ||
      backupExists ||
      (systemctlAvailable &&
        (await execSystemctlUser(env, ["is-enabled", `${name}.service`])).code === 0)
    ) {
      units.push({ name, unitPath });
    }
  }

  let removedAny = false;
  for (const unit of units) {
    if (systemctlAvailable) {
      await disableSystemdUserUnitForRemoval(env, `${unit.name}.service`);
    } else {
      stdout.write(`systemctl unavailable; removed legacy unit file only: ${unit.name}.service\n`);
    }

    const result = await removeSystemdUserUnitFiles({ env, stdout }, unit.unitPath);
    if (result === "removed") {
      removedAny = true;
      stdout.write(`${formatLine("Removed old Gateway service", unit.unitPath)}\n`);
    } else if (result === "missing") {
      stdout.write(`Legacy systemd unit not found at ${unit.unitPath}\n`);
    }
  }
  if (systemctlAvailable && removedAny) {
    await reloadSystemdUserManager(env);
  }

  return units;
}

type UninstallUserSystemdGatewayUnitResult = {
  unitName: string;
  unitPath: string;
  removed: boolean;
  /**
   * False when systemctl could not disable/stop the unit. Deleting the unit
   * file alone does not evict an already-loaded unit, so callers must not
   * claim the conflict is resolved on a file-only removal.
   */
  disabled: boolean;
};

/**
 * Removes the canonical *user-scope* gateway unit, leaving any system-scope
 * unit untouched. Used by doctor to resolve a `dueling` installation by
 * dropping the redundant user-scope leftover. Removing a unit
 * under `$HOME` needs no root, unlike the system-scope unit.
 *
 * Pass the inspected user unit as `target` after confirmation. A later lookup
 * must not fall back to a leftover legacy unit if that confirmed file vanished.
 */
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
  // The manager keeps a deleted unit's definition loaded until it reloads, so
  // without this the unit stays startable while the detector reports it gone.
  if (removed && disabled) {
    await reloadSystemdUserManager(env);
  }
  return { unitName, unitPath, removed, disabled };
}
