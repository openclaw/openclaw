import fs from "node:fs/promises";
import path from "node:path";
import { isStringArray } from "@openclaw/normalization-core/record-coerce";
import { resolveConfigPathCandidate, resolveStateDir } from "../config/paths.js";
import { ignoreMissingPath } from "../infra/errno.js";
import { readRegularFile } from "../infra/fs-safe.js";
import {
  readGatewayLockProcessCmdline,
  readGatewayLockProcessStartTime,
} from "../infra/gateway-lock-process.js";
import { GATEWAY_SERVICE_STOP_TIMEOUT_MS } from "../infra/gateway-shutdown-budget.js";
import { withUserPathBaseDirectory } from "../infra/home-dir.js";
import { LEGACY_GATEWAY_SYSTEMD_SERVICE_NAMES } from "./constants.js";
import {
  detectGatewayCommandMarker,
  detectSelectedSystemdGatewayServiceMarker,
  isSelectedLegacyGatewayInstance,
  resolveLegacyGatewayIdentityEnvironment,
} from "./inspect-markers.js";
import { formatLine } from "./output.js";
import { resolveDaemonHomeDir } from "./paths.js";
import { isBunRuntime, isNodeRuntime } from "./runtime-binary.js";
import { parseKeyValueOutput } from "./runtime-parse.js";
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
  parseSystemdManagerVersion,
  readSystemdUnitObjectPath,
  systemdUnitCallArgs,
} from "./systemd-bus-query.js";
import { createSystemdCommandQuery } from "./systemd-command-query.js";
import {
  isSystemdUserUnitMutationPath,
  readWaitingUnitDropIns,
} from "./systemd-definition-mutation.js";
import {
  assertSystemdAvailable,
  disableAndStopSystemdUserUnitForRemoval,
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
import { resolveSystemdUnitLoadDirectories } from "./systemd-unit-load-paths.js";
import { splitSystemdLogicalLines } from "./systemd-unit.js";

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

export type LegacySystemdRemoval = LegacySystemdUnit &
  ({ kind: "unit" } | { kind: "backup"; backupPath: string });

export class LegacySystemdCleanupError extends Error {
  readonly removedUnits: LegacySystemdRemoval[];

  constructor(cause: unknown, removedUnits: LegacySystemdRemoval[]) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "LegacySystemdCleanupError";
    this.removedUnits = removedUnits;
  }
}

type LegacySystemdCandidate = LegacySystemdUnit & {
  definition: string | undefined;
  backupOnly: boolean;
  backupPresent: boolean;
};

async function readLegacySystemdBackup(backupPath: string): Promise<{
  present: boolean;
  contents?: string;
}> {
  const stat = await fs.lstat(backupPath).catch(ignoreMissingPath);
  if (!stat) {
    return { present: false };
  }
  if (!stat.isFile() || stat.uid !== process.geteuid?.() || stat.mode & 0o022) {
    return { present: true };
  }
  const { buffer, stat: opened } = await readRegularFile({ filePath: backupPath });
  return opened.uid === process.geteuid?.() && !(opened.mode & 0o022)
    ? { present: true, contents: buffer.toString("utf8") }
    : { present: true };
}

async function findLegacySystemdUnits(env: GatewayServiceEnv): Promise<LegacySystemdCandidate[]> {
  const results: LegacySystemdCandidate[] = [];
  for (const name of LEGACY_GATEWAY_SYSTEMD_SERVICE_NAMES) {
    const unitPath = resolveSystemdUnitPathForName(env, name);
    const contents = await fs.readFile(unitPath, "utf8").catch(ignoreMissingPath);
    const backupOnly = contents === undefined;
    const backup = backupOnly ? await readLegacySystemdBackup(`${unitPath}.bak`) : undefined;
    const definition = backupOnly ? backup?.contents : contents;
    results.push({
      name,
      unitPath,
      definition,
      backupOnly,
      backupPresent: backup?.present ?? false,
    });
  }
  return results;
}

function legacySystemdOwnershipError(unitName: string): Error {
  return new Error(
    `Service ${unitName} is still running or its ownership could not be verified. Inspect \`systemctl --user cat ${unitName}\`, resolve its ownership or pending configuration changes, and retry uninstall before deleting Gateway data.`,
  );
}

function projectLegacySystemdIdentityEnvironment(assignments: string[]): GatewayServiceEnv {
  const environment: GatewayServiceEnv = {};
  for (const assignment of assignments) {
    const separator = assignment.indexOf("=");
    const key = assignment.slice(0, separator);
    if (
      separator > 0 &&
      /^(?:HOME|USERPROFILE|OPENCLAW_HOME|(?:OPENCLAW|CLAWDBOT)_(?:STATE_DIR|CONFIG_PATH|PROFILE)|OPENCLAW_CONTAINER|NODE_OPTIONS)$/.test(
        key,
      )
    ) {
      environment[key] = assignment.slice(separator + 1);
    }
  }
  return environment;
}

async function readLegacySystemdManagerEnvironment(
  env: GatewayServiceEnv,
  unitName: string,
): Promise<GatewayServiceEnv> {
  const unavailable = () => legacySystemdOwnershipError(unitName);
  const { query, binding, destination, close } = await createSystemdCommandQuery(
    env,
    unitName,
    { timeoutMs: 5000 },
    unavailable,
  );
  try {
    const [values] =
      (await query(
        [
          "get-property",
          destination,
          "/org/freedesktop/systemd1",
          "org.freedesktop.systemd1.Manager",
          "Environment",
        ],
        ["as"],
      )) ?? [];
    if (!isStringArray(values)) {
      throw unavailable();
    }
    await binding?.verify();
    return projectLegacySystemdIdentityEnvironment(values);
  } finally {
    await close();
  }
}

async function readLegacySystemdUnitState(env: GatewayServiceEnv, unitName: string) {
  const loaded = await execSystemctlUser(
    env,
    ["show", "--property=LoadState,ActiveState,MainPID,Job", unitName],
    5000,
  );
  if (loaded.termination !== "exit" || loaded.code !== 0) {
    throw legacySystemdOwnershipError(unitName);
  }
  return parseKeyValueOutput(loaded.stdout, "=");
}

function isLegacySystemdRuntimeQuiescent(state: Record<string, string>): boolean {
  return (
    (state.activestate === "inactive" || state.activestate === "failed") &&
    state.mainpid === "0" &&
    (state.job === "" || state.job === "0")
  );
}

export async function assertSystemdUserUnitRuntimeQuiescent(
  env: GatewayServiceEnv,
  unitName: string,
): Promise<boolean> {
  const unavailable = () => legacySystemdOwnershipError(unitName);
  const { query, binding, destination, close } = await createSystemdCommandQuery(
    env,
    unitName,
    { timeoutMs: 5000 },
    unavailable,
  );
  try {
    const loaded = await query(systemdUnitCallArgs(destination, unitName, "GetUnit"), ["o"]);
    if (!loaded) {
      await binding?.verify();
      return false;
    }
    readSystemdUnitObjectPath(loaded[0], unavailable);
    const state = await readLegacySystemdUnitState(env, unitName);
    if (!isLegacySystemdRuntimeQuiescent(state)) {
      throw unavailable();
    }
    const [processes] =
      (await query(systemdUnitCallArgs(destination, unitName, "GetUnitProcesses"), ["a(sus)"])) ??
      [];
    await binding?.verify();
    if (
      !Array.isArray(processes) ||
      processes.length !== 1 ||
      !Array.isArray(processes[0]) ||
      processes[0].length !== 0
    ) {
      throw unavailable();
    }
    return true;
  } finally {
    await close();
  }
}

async function assertLegacySystemdProcessOwnership(
  env: GatewayServiceEnv,
  unitName: string,
  command: GatewayServiceCommandConfig,
): Promise<void> {
  const state = await readLegacySystemdUnitState(env, unitName);
  if (isLegacySystemdRuntimeQuiescent(state)) {
    await assertSystemdUserUnitRuntimeQuiescent(env, unitName);
    return;
  }
  const pid = Number(state.mainpid);
  if (
    state.activestate !== "active" ||
    !Number.isSafeInteger(pid) ||
    pid <= 0 ||
    (state.job !== "" && state.job !== "0")
  ) {
    throw legacySystemdOwnershipError(unitName);
  }
  const programArguments = readGatewayLockProcessCmdline(pid, "linux", 5000);
  const rawEnvironment = await fs.readFile(`/proc/${pid}/environ`, "utf8").catch(() => null);
  if (!programArguments || rawEnvironment === null) {
    throw legacySystemdOwnershipError(unitName);
  }
  const environment = projectLegacySystemdIdentityEnvironment(rawEnvironment.split("\0"));
  let inspectedArguments = programArguments;
  if (
    programArguments.length === 1 &&
    /^(?:openclaw|clawdbot)(?:-gateway)?$/.test(programArguments[0]!)
  ) {
    const unavailable = () => legacySystemdOwnershipError(unitName);
    const { query, binding, destination, close } = await createSystemdCommandQuery(
      env,
      unitName,
      { timeoutMs: 5000 },
      unavailable,
    );
    try {
      const loaded = await query(systemdUnitCallArgs(destination, unitName, "GetUnit"), ["o"]);
      const objectPath = readSystemdUnitObjectPath(loaded?.[0], unavailable);
      const [executions] =
        (await query(
          [
            "get-property",
            destination,
            objectPath,
            "org.freedesktop.systemd1.Service",
            "ExecStart",
          ],
          ["a(sasbttttuii)"],
        )) ?? [];
      const execution = Array.isArray(executions) && executions.length === 1 ? executions[0] : null;
      await binding?.verify();
      if (
        !Array.isArray(execution) ||
        execution.length !== 10 ||
        execution[7] !== pid ||
        !isStringArray(execution[1]) ||
        JSON.stringify([execution[0], ...execution[1].slice(1)]) !==
          JSON.stringify(command.programArguments)
      ) {
        throw unavailable();
      }
    } finally {
      await close();
    }
    const executable = command.programArguments[0] ?? "";
    const startedAt = readGatewayLockProcessStartTime(pid, "linux", 5000);
    const processStat = await fs.stat(`/proc/${pid}`).catch(() => null);
    const actualExecutable = await fs.realpath(`/proc/${pid}/exe`).catch(() => null);
    const expectedExecutable = path.isAbsolute(executable)
      ? await fs.realpath(executable).catch(() => null)
      : null;
    if (
      !(isNodeRuntime(executable) || isBunRuntime(executable)) ||
      startedAt === null ||
      processStat?.uid !== process.getuid?.() ||
      !actualExecutable ||
      actualExecutable !== expectedExecutable ||
      startedAt !== readGatewayLockProcessStartTime(pid, "linux", 5000)
    ) {
      throw legacySystemdOwnershipError(unitName);
    }
    inspectedArguments = command.programArguments;
  }
  const workingDirectory = await fs.realpath(`/proc/${pid}/cwd`).catch(() => null);
  if (workingDirectory === null) {
    throw legacySystemdOwnershipError(unitName);
  }
  if (
    !(await isSelectedLegacyGatewayInstance(
      { programArguments: inspectedArguments, environment, workingDirectory },
      env,
    )) ||
    !(await detectGatewayCommandMarker(inspectedArguments, environment))
  ) {
    throw legacySystemdOwnershipError(unitName);
  }
  const identity = await resolveLegacyGatewayIdentityEnvironment({
    programArguments: inspectedArguments,
    environment: { HOME: env.HOME, USERPROFILE: env.USERPROFILE, ...environment },
  });
  if (!identity) {
    throw legacySystemdOwnershipError(unitName);
  }
  const identityEnvironment = withUserPathBaseDirectory(workingDirectory, () => ({
    ...identity,
    OPENCLAW_STATE_DIR: resolveStateDir(identity),
    OPENCLAW_CONFIG_PATH: resolveConfigPathCandidate(identity),
  }));
  const [{ readGatewayOwnerLeaseAsync }, { hasLinuxGatewayServiceLockIdentity }] =
    await Promise.all([
      import("../infra/gateway-owner-lease.js"),
      import("../infra/gateway-lock-legacy.js"),
    ]);
  const owner = await readGatewayOwnerLeaseAsync({ env: identityEnvironment });
  const ownerPid = owner?.state === "live" ? owner.pid : pid;
  if (
    (owner && owner.state !== "live") ||
    (ownerPid !== pid && !(await isLegacySystemdGatewayChild(env, unitName, pid, ownerPid))) ||
    !(await hasLinuxGatewayServiceLockIdentity(identityEnvironment, ownerPid))
  ) {
    throw legacySystemdOwnershipError(unitName);
  }
  const after = await readLegacySystemdUnitState(env, unitName);
  if (
    after.mainpid !== state.mainpid ||
    after.activestate !== state.activestate ||
    after.job !== state.job
  ) {
    throw legacySystemdOwnershipError(unitName);
  }
}

async function isLegacySystemdGatewayChild(
  env: GatewayServiceEnv,
  unitName: string,
  mainPid: number,
  childPid: number,
): Promise<boolean> {
  const unavailable = () => legacySystemdOwnershipError(unitName);
  const { query, binding, destination, close } = await createSystemdCommandQuery(
    env,
    unitName,
    { timeoutMs: 5000 },
    unavailable,
  );
  try {
    const [processes] =
      (await query(systemdUnitCallArgs(destination, unitName, "GetUnitProcesses"), ["a(sus)"])) ??
      [];
    const status = await fs.readFile(`/proc/${childPid}/status`, "utf8");
    await binding?.verify();
    return (
      Array.isArray(processes) &&
      processes.length === 1 &&
      Array.isArray(processes[0]) &&
      processes[0].some((entry) => Array.isArray(entry) && entry[1] === childPid) &&
      Number(/^PPid:\s*(\d+)$/m.exec(status)?.[1]) === mainPid
    );
  } finally {
    await close();
  }
}

async function assertSystemdUnitMutationScope(
  env: GatewayServiceEnv,
  target: SystemdServiceReadTarget,
  command: GatewayServiceCommandConfig,
  unavailable: () => Error,
): Promise<void> {
  let hasUnverifiedUpholds = false;
  for (const file of command.definitionPaths ?? [target.unitPath]) {
    const contents = await fs.readFile(file, "utf8");
    let section = "";
    for (const line of splitSystemdLogicalLines(contents)) {
      const trimmed = line.trim();
      if (trimmed.startsWith("[")) {
        section = trimmed;
      } else if (section === "[Unit]" && /^Upholds\s*=\s*\S/.test(trimmed)) {
        hasUnverifiedUpholds = true;
      } else if (section === "[Install]" && /^Also\s*=\s*\S/.test(trimmed)) {
        throw unavailable();
      }
    }
  }
  const { unitName } = target;
  const { query, binding, destination, close } = await createSystemdCommandQuery(
    env,
    unitName,
    { timeoutMs: 5000 },
    unavailable,
    4,
  );
  try {
    const loaded = await query(systemdUnitCallArgs(destination, unitName, "LoadUnit"), ["o"]);
    const objectPath = readSystemdUnitObjectPath(loaded?.[0], unavailable);
    const version = await query(
      [
        "get-property",
        destination,
        "/org/freedesktop/systemd1",
        "org.freedesktop.systemd1.Manager",
        "Version",
      ],
      ["s"],
    );
    const major = version?.length === 1 ? parseSystemdManagerVersion(version[0]) : undefined;
    if (!major) {
      throw unavailable();
    }
    if (major >= 249 && major < 251 && hasUnverifiedUpholds) {
      throw unavailable();
    }
    const relationshipNames = [
      "RequiredBy",
      "RequisiteOf",
      "BoundBy",
      "ConsistsOf",
      ...(major >= 249 ? ["PropagatesStopTo"] : []),
      "OnFailure",
      ...(major >= 249 ? ["OnSuccess"] : []),
    ];
    const forwardNames = [
      "Requires",
      "Requisite",
      "Wants",
      "BindsTo",
      ...(major >= 251 ? ["Upholds"] : []),
    ];
    const actionNames = ["SuccessAction", "FailureAction", "JobTimeoutAction"];
    const scope = await query(
      [
        "get-property",
        destination,
        objectPath,
        "org.freedesktop.systemd1.Unit",
        ...relationshipNames,
        ...actionNames,
        ...forwardNames,
      ],
      [
        ...relationshipNames.map(() => "as"),
        ...actionNames.map(() => "s"),
        ...forwardNames.map(() => "as"),
      ],
    );
    const shutdown = await query(
      [
        "get-property",
        destination,
        objectPath,
        "org.freedesktop.systemd1.Service",
        "ExecStop",
        "ExecStopPost",
      ],
      ["a(sasbttttuii)", "a(sasbttttuii)"],
    );
    await binding?.verify();
    if (
      scope?.length !== relationshipNames.length + actionNames.length + forwardNames.length ||
      scope
        .slice(0, relationshipNames.length)
        .some((names) => !isStringArray(names) || names.length !== 0) ||
      scope
        .slice(relationshipNames.length, relationshipNames.length + actionNames.length)
        .some((action) => action !== "none") ||
      shutdown?.length !== 2 ||
      shutdown.some((commands) => !Array.isArray(commands) || commands.length !== 0)
    ) {
      throw unavailable();
    }
    const dependencies = new Set<string>();
    for (const names of scope.slice(relationshipNames.length + actionNames.length)) {
      if (!isStringArray(names) || names.some((name) => !name)) {
        throw unavailable();
      }
      for (const name of names) {
        dependencies.add(name);
      }
    }
    if (dependencies.size > 0) {
      const dependencyReader = await createSystemdCommandQuery(
        env,
        unitName,
        { timeoutMs: 5000 },
        unavailable,
        dependencies.size * 2,
      );
      try {
        for (const name of dependencies) {
          const loadedDependency = await dependencyReader.query(
            systemdUnitCallArgs(dependencyReader.destination, name, "GetUnit"),
            ["o"],
          );
          const dependencyPath = readSystemdUnitObjectPath(loadedDependency?.[0], unavailable);
          const unneeded = await dependencyReader.query(
            [
              "get-property",
              dependencyReader.destination,
              dependencyPath,
              "org.freedesktop.systemd1.Unit",
              "StopWhenUnneeded",
            ],
            ["b"],
          );
          if (unneeded?.length !== 1 || unneeded[0] !== false) {
            throw unavailable();
          }
        }
        await dependencyReader.binding?.verify();
      } finally {
        await dependencyReader.close();
      }
    }
  } finally {
    await close();
  }
}

export async function assertSystemdUnitRemovalScope(
  env: GatewayServiceEnv,
  target: SystemdServiceReadTarget,
): Promise<void> {
  const unavailable = () =>
    new Error(
      `Cannot safely disable ${target.unitName} while preserving other services. Inspect its [Install] Also= settings, shutdown commands, actions, stop dependencies, and pending configuration changes, then retry uninstall before deleting Gateway data.`,
    );
  const command = await readSystemdServiceExecStart(
    { ...env, OPENCLAW_SYSTEMD_UNIT: target.unitName },
    { requireEffective: true, systemdReadTarget: target },
  );
  if (!command || command.reloadPending || command.sourcePath !== target.unitPath) {
    throw unavailable();
  }
  await assertSystemdUnitMutationScope(env, target, command, unavailable);
}

export async function prepareSystemdUnitDisable(
  env: GatewayServiceEnv,
  unitPath: string,
): Promise<GatewayServiceEnv> {
  const unitName = path.basename(unitPath);
  const directory = path.dirname(resolveSystemdUnitPath(env));
  const unavailable = () =>
    new Error(
      `Cannot safely disable ${unitName}: its enablement links could affect another service. Inspect ${directory} and resolve the conflicting links manually, then retry uninstall before deleting Gateway data.`,
    );
  if (
    !path.isAbsolute(directory) ||
    !path.isAbsolute(unitPath) ||
    path.dirname(unitPath).includes(":") ||
    !(await isSystemdUserUnitMutationPath(env, unitPath))
  ) {
    throw unavailable();
  }
  const selected = await fs.realpath(unitPath);
  const inspect = async (directory: string): Promise<void> => {
    const entries = await fs.readdir(directory, { withFileTypes: true }).catch(ignoreMissingPath);
    for (const entry of entries ?? []) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await inspect(file);
      } else if (
        entry.isSymbolicLink() &&
        /\.(?:service|target|socket|timer|path|mount|automount|swap|slice|scope)$/.test(entry.name)
      ) {
        const destination = await fs.realpath(file).catch(() => undefined);
        if (
          !destination ||
          ((entry.name === unitName || path.basename(destination) === unitName) &&
            destination !== selected)
        ) {
          throw unavailable();
        }
      }
    }
  };
  await inspect(directory);
  return {
    ...env,
    XDG_CONFIG_HOME: path.dirname(path.dirname(directory)),
    SYSTEMD_UNIT_PATH: directory,
  };
}

async function hasWaitingLegacySystemdDropIns(
  env: GatewayServiceEnv,
  unit: LegacySystemdUnit,
): Promise<boolean> {
  const { userDirs, complete } = resolveSystemdUnitLoadDirectories(
    env,
    resolveDaemonHomeDir(env),
    process.geteuid?.(),
  );
  if (!complete) {
    return true;
  }
  const names = ["service", `${unit.name}.service`];
  for (let dash = unit.name.indexOf("-"); dash >= 0; dash = unit.name.indexOf("-", dash + 1)) {
    names.push(`${unit.name.slice(0, dash + 1)}.service`);
  }
  try {
    for (const directory of new Set([path.dirname(unit.unitPath), ...userDirs])) {
      for (const name of names) {
        if ((await readWaitingUnitDropIns(path.join(directory, name))).length > 0) {
          return true;
        }
      }
    }
    return false;
  } catch {
    return true;
  }
}

export async function uninstallLegacySystemdUnits({
  env,
  stdout,
}: GatewayServiceManageArgs): Promise<LegacySystemdRemoval[]> {
  const removedUnits: LegacySystemdRemoval[] = [];
  try {
    await removeLegacySystemdUnits({ env, stdout }, removedUnits);
  } catch (error) {
    if (removedUnits.length > 0) {
      throw new LegacySystemdCleanupError(error, removedUnits);
    }
    throw error;
  }
  return removedUnits;
}

async function removeLegacySystemdUnits(
  { env, stdout }: GatewayServiceManageArgs,
  removedUnits: LegacySystemdRemoval[],
): Promise<void> {
  const preserve = (artifact: string) =>
    stdout.write(
      `Preserved unverified legacy systemd service artifact: ${artifact}. Inspect it manually before removing it.\n`,
    );
  const units = await findLegacySystemdUnits(env);
  const existing = units.find((unit) => unit.definition !== undefined);
  if (existing && !(await isSystemctlAvailable(env))) {
    throw legacySystemdOwnershipError(`${existing.name}.service`);
  }
  const inheritedEnvironment = {
    HOME: env.HOME,
    USERPROFILE: env.USERPROFILE,
    ...(existing ? await readLegacySystemdManagerEnvironment(env, `${existing.name}.service`) : {}),
  };
  let removedAny = false;
  for (const unit of units) {
    const unitName = `${unit.name}.service`;
    const preliminaryOwned =
      unit.definition !== undefined &&
      Boolean(
        await detectSelectedSystemdGatewayServiceMarker(
          unit.definition,
          inheritedEnvironment,
          env,
          { allowUnresolvedEnvironment: !unit.backupOnly },
        ),
      );
    if (!preliminaryOwned) {
      const loaded = await assertSystemdUserUnitRuntimeQuiescent(env, unitName);
      if (loaded || unit.definition !== undefined || unit.backupPresent) {
        preserve(unit.backupOnly ? `${unit.unitPath}.bak` : unit.unitPath);
      }
      continue;
    }
    const artifact = await fs.lstat(unit.backupOnly ? `${unit.unitPath}.bak` : unit.unitPath);
    if (
      !artifact.isFile() ||
      (unit.backupOnly && (artifact.uid !== process.geteuid?.() || artifact.mode & 0o022)) ||
      (unit.backupOnly && !(await isSystemdUserUnitMutationPath(env, unit.unitPath)))
    ) {
      throw legacySystemdOwnershipError(unitName);
    }
    const command = !unit.backupOnly
      ? await readSystemdServiceExecStart(
          { ...env, OPENCLAW_SYSTEMD_UNIT: unitName },
          {
            requireEffective: true,
            inspectStateIdentity: true,
            systemdReadTarget: { scope: "user", unitName, unitPath: unit.unitPath },
          },
        )
      : null;
    if (command?.stateIdentityUnverified) {
      throw legacySystemdOwnershipError(unitName);
    }
    const effectiveEnvironment = { ...inheritedEnvironment, ...command?.environment };
    if (unit.backupOnly) {
      const state = await readLegacySystemdUnitState(env, unitName);
      if (
        state.loadstate !== "not-found" ||
        state.activestate !== "inactive" ||
        !isLegacySystemdRuntimeQuiescent(state)
      ) {
        throw legacySystemdOwnershipError(unitName);
      }
      await assertSystemdUserUnitRuntimeQuiescent(env, unitName);
      if (await hasWaitingLegacySystemdDropIns(env, unit)) {
        preserve(`${unit.unitPath}.bak`);
        continue;
      }
      const backupPath = `${unit.unitPath}.bak`;
      await fs.unlink(backupPath);
      stdout.write(`${formatLine("Removed legacy systemd service backup", backupPath)}\n`);
      removedUnits.push({ kind: "backup", name: unit.name, unitPath: unit.unitPath, backupPath });
      continue;
    }
    const effectiveOwned =
      command &&
      Boolean(await detectGatewayCommandMarker(command.programArguments, effectiveEnvironment));

    if (
      !command ||
      !effectiveOwned ||
      command.programArguments.some((argument) => argument.includes("$")) ||
      command.sourcePath !== unit.unitPath ||
      command.reloadPending ||
      hasGatewayServiceLauncherOverride(command)
    ) {
      throw legacySystemdOwnershipError(unitName);
    }
    if (
      !(await isSelectedLegacyGatewayInstance(
        { ...command, environment: effectiveEnvironment },
        env,
      ))
    ) {
      await assertSystemdUserUnitRuntimeQuiescent(env, unitName);
      preserve(unit.unitPath);
      continue;
    }
    const backupPath = `${unit.unitPath}.bak`;
    const backup = await readLegacySystemdBackup(backupPath);
    const ownedBackup =
      backup.contents !== undefined &&
      (await detectSelectedSystemdGatewayServiceMarker(backup.contents, inheritedEnvironment, env));
    if (backup.present && !ownedBackup) {
      preserve(backupPath);
    }
    for (const file of command.definitionPaths ?? [unit.unitPath]) {
      const contents = file === unit.unitPath ? unit.definition : await fs.readFile(file, "utf8");
      let section = "";
      for (const line of splitSystemdLogicalLines(contents ?? "")) {
        const trimmed = line.trim();
        if (trimmed.startsWith("[")) {
          section = trimmed;
        } else if (section === "[Service]" && /^UnsetEnvironment\s*=\s*\S/.test(trimmed)) {
          throw legacySystemdOwnershipError(unitName);
        }
      }
    }
    await assertSystemdUnitMutationScope(
      env,
      { scope: "user", unitName, unitPath: unit.unitPath },
      command,
      () => legacySystemdOwnershipError(unitName),
    );
    await assertLegacySystemdProcessOwnership(env, unitName, command);
    const installEnvironment = await prepareSystemdUnitDisable(env, unit.unitPath);
    await disableAndStopSystemdUserUnitForRemoval(env, unitName, installEnvironment);
    await assertSystemdUserUnitRuntimeQuiescent(env, unitName);

    try {
      await fs.unlink(unit.unitPath);
      removedAny = true;
      stdout.write(`${formatLine("Removed legacy systemd service", unit.unitPath)}\n`);
      removedUnits.push({ kind: "unit", name: unit.name, unitPath: unit.unitPath });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
      stdout.write(`Legacy systemd unit not found at ${unit.unitPath}\n`);
    }
    if (ownedBackup) {
      const removed = await fs.unlink(backupPath).then(() => true, ignoreMissingPath);
      if (removed) {
        stdout.write(`${formatLine("Removed legacy systemd service backup", backupPath)}\n`);
        removedUnits.push({ kind: "backup", name: unit.name, unitPath: unit.unitPath, backupPath });
      }
    }
  }
  if (removedAny) {
    await reloadSystemdUserManager(env);
  }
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
