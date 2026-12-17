import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { normalizeHomeDirValue } from "@openclaw/normalization-core/home-dir";
import { parseStrictPositiveInteger } from "@openclaw/normalization-core/number-coercion";
import { isStringArray } from "@openclaw/normalization-core/record-coerce";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { resolveStandaloneSidecarRoot } from "../../cli-invocation.mjs";
import { isForegroundGatewayRunArgv } from "../../gateway-run-argv.mjs";
import { buildParseArgv } from "../cli/argv.js";
import { formatCliCommand } from "../cli/command-format.js";
import { applyCliProfileEnv, parseCliProfileArgs } from "../cli/profile.js";
import { GATEWAY_CONFIG_SELECTION_ENV_KEYS } from "../config/gateway-env-selection.js";
import {
  isDefaultInstallIdentity,
  isNamedProfile,
  parseGatewayPortEnvValue,
  resolveLegacyStateDirs,
  resolveNewStateDir,
  resolveStateDir,
} from "../config/paths.js";
import { decodeShellText } from "../infra/command-explainer/shell-text.js";
import { resolveConfigDir } from "../infra/config-dir.js";
import { resolveGatewayDotEnvPath } from "../infra/dotenv-global-paths.js";
import { readDotEnvFileAsync } from "../infra/dotenv-global.js";
import { hasErrnoCode, ignoreMissingPath } from "../infra/errno.js";
import { readActiveGatewayLockIdentity } from "../infra/gateway-lock.js";
import { classifyOpenClawArgv } from "../infra/gateway-process-argv.js";
import { SystemdProfileConflictError } from "../infra/gateway-supervision.js";
import { isPathInside } from "../infra/path-guards.js";
import { readDatabasePathIdentity } from "../infra/sqlite-worker-identity.js";
import { parseTcpPortFromArgs } from "../infra/tcp-port.js";
import { hasCommandProcessCleanupError } from "../process/exec-result.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import {
  GATEWAY_SERVICE_KIND,
  isGatewayServiceEnv,
  NODE_SERVICE_KIND,
  resolveGatewayProfileSuffix,
  resolveGatewaySystemdServiceNameCandidates,
  resolveLegacyGatewayProfileUnit,
} from "./constants.js";
import {
  detectGatewayLauncherMarker,
  hasGatewayServiceMarker,
  resolveGatewayCommand,
} from "./inspect-markers.js";
import { resolveDaemonHomeDir } from "./paths.js";
import { isBunRuntime, isNodeRuntime, resolveRuntimeScriptPosition } from "./runtime-binary.js";
import { parseKeyValueOutput } from "./runtime-parse.js";
import {
  getServiceInspectionClock,
  runServiceInspectionGuard,
  withServiceInspectionBudget,
} from "./service-inspection-budget.js";
import {
  assertServiceInspectionFallbackAllowed,
  findServiceOwnershipRefusal,
  findSystemdServiceAccountMismatch,
  ServiceInspectionError,
  ServiceStartRefusalError,
  ServiceOwnershipRefusalError,
  SystemdInspectionTimeout,
  type SystemdServiceAccountMismatch,
} from "./service-inspection-error.js";
import { resolveGatewayServiceInstallationIdentity } from "./service-installation-identity.js";
import { resolveServiceEntrypointIndex, resolveGatewayServicePackage } from "./service-layout.js";
import { inspectSystemdProcessMembershipSync } from "./service-process-membership.js";
import {
  hasGatewayServiceLauncherOverride,
  type GatewayServiceCommandConfig,
  type GatewayServiceEnv,
  type GatewayServiceReadOptions,
  type SystemdGatewayInstallation,
  type SystemdServiceReadTarget,
} from "./service-types.js";
import {
  GatewayServiceAuthorityError,
  isUpdateOwnedGatewayServiceCommand,
} from "./service-update-authority.js";
import { createSystemdCommandQuery } from "./systemd-command-query.js";
import {
  execSystemctl,
  execSystemctlUser,
  isSystemdUnitActive,
  isSystemdUnitMissingDetail,
  readSystemctlDetail,
} from "./systemd-exec.js";
import { readLoadedSystemdServiceRuntime } from "./systemd-loaded-runtime.js";
import {
  isNodeSystemdEnvironment,
  readSystemdServiceExecStart,
  readSystemdServiceCommandLocation,
  resolveInstalledSystemdServiceNameCandidates,
  resolveSystemdServiceName,
  resolveSystemdUnitPath,
  resolveSystemdUnitPathForName,
} from "./systemd-service-files.js";
import { SYSTEMD_FILESYSTEM_MAPPINGS } from "./systemd-state-identity.js";
import { assertNoSystemSystemdOwnership, isSystemSystemdOwnershipError } from "./systemd-system.js";
import {
  DEFAULT_SYSTEMD_SYSTEM_UNIT_DIRS,
  resolveSystemdUnitLoadDirectories,
  resolveSystemdUnitLoadPaths,
} from "./systemd-unit-load-paths.js";
import {
  parseSystemdExecStart,
  parseSystemdInlineEnvironment,
  splitSystemdLogicalLines,
} from "./systemd-unit.js";

type SystemdDiscoveryOptions = Pick<
  GatewayServiceReadOptions,
  "requireLoaded" | "loadForInspection" | "timeoutMs" | "checkDeadline"
> & {
  requireExclusiveState?: boolean;
  onAccountMismatch?: (mismatch: SystemdServiceAccountMismatch) => void;
  userUnitDirectories?: (string | undefined)[];
};

export async function isSystemdServiceAbsent(
  env: GatewayServiceEnv,
  opts?: { timeoutMs?: number; strictCommandAbsent?: true },
): Promise<boolean> {
  if (opts?.strictCommandAbsent) {
    try {
      await assertNoSystemSystemdOwnership(
        `${resolveSystemdServiceName(env)}.service`,
        opts.timeoutMs,
        { requireLoaded: true },
      );
    } catch (error) {
      if (isSystemSystemdOwnershipError(error)) {
        return false;
      }
      throw error;
    }
    return (
      (await findInstalledSystemdGatewayScope(env, {
        requireLoaded: true,
        timeoutMs: opts.timeoutMs,
      })) === null
    );
  }
  return (
    (await areSystemdServicePathsAbsent(env)) &&
    (await findInstalledSystemdGatewayScope(env)) === null
  );
}

export async function areSystemdServicePathsAbsent(
  env: GatewayServiceEnv,
  checkDeadline?: () => void,
): Promise<boolean> {
  if (
    env.DBUS_SESSION_BUS_ADDRESS ||
    env.DBUS_SYSTEM_BUS_ADDRESS ||
    env.SYSTEMD_UNIT_PATH ||
    env.SUDO_USER ||
    isGatewayServiceEnv(env) ||
    typeof process.geteuid !== "function"
  ) {
    return false;
  }
  const home = resolveDaemonHomeDir(env);
  const { runtimeRoots, userRoots, systemRoots } = resolveSystemdUnitLoadPaths(
    env,
    home,
    process.geteuid(),
  );
  const unitName = `${resolveSystemdServiceName(env)}.service`;
  if (![...runtimeRoots, ...userRoots].every((dir) => path.posix.isAbsolute(dir))) {
    return false;
  }
  const absentPaths = [
    "/run/systemd",
    ...runtimeRoots.map((dir) => path.posix.join(dir, "systemd")),
    ...userRoots.flatMap((dir) =>
      ["user", "user.control", "user.attached"].map((scope) =>
        path.posix.join(dir, "systemd", scope, unitName),
      ),
    ),
    ...systemRoots
      .filter((dir) => dir !== "/run")
      .flatMap((dir) =>
        ["system", "system.control", "system.attached"].map((scope) =>
          path.posix.join(dir, "systemd", scope, unitName),
        ),
      ),
  ];
  for (const candidate of absentPaths) {
    checkDeadline?.();
    try {
      await fs.lstat(candidate);
      return false;
    } catch (error) {
      if (!hasErrnoCode(error, "ENOENT")) {
        return false;
      }
    }
  }
  return true;
}

function systemdTemplatePrefix(base: string): { template: string; instance: string } | null {
  const cut = base.indexOf("@");
  if (cut <= 0) {
    return null;
  }
  return { template: base.slice(0, cut), instance: base.slice(cut + 1) };
}

function systemdInstalledNameProbes(names: string[]): string[] {
  const probes = new Set(names);
  for (const name of names) {
    const parsed = systemdTemplatePrefix(name);
    if (parsed?.instance) {
      probes.add(`${parsed.template}@`);
    }
  }
  return [...probes];
}

function systemdUnitMatchesIdentity(
  label: string,
  allowedNames: Set<string>,
  explicit: boolean,
): boolean {
  const base = label.endsWith(".service") ? label.slice(0, -".service".length) : label;
  if (allowedNames.has(base)) {
    return true;
  }
  const parsed = systemdTemplatePrefix(base);
  if (!parsed) {
    return false;
  }
  const { template, instance } = parsed;
  if (!explicit && allowedNames.has(template) && (instance === "" || instance === "gateway")) {
    return true;
  }
  if (instance !== "") {
    return false;
  }
  const prefix = `${template}@`;
  for (const name of allowedNames) {
    if (name.startsWith(prefix) && name.length > prefix.length) {
      return true;
    }
  }
  return false;
}

export function resolveSystemdTemplateInstanceName(
  unitName: string,
  env: GatewayServiceEnv,
): string {
  if (!unitName.endsWith("@.service")) {
    return unitName;
  }
  const template = unitName.slice(0, -"@.service".length);
  const requested = resolveSystemdServiceName(env);
  const parsed = systemdTemplatePrefix(requested);
  const instance =
    parsed && parsed.template === template && parsed.instance
      ? parsed.instance
      : os.userInfo().username;
  return `${template}@${instance}.service`;
}

export function systemdLifecycleOperation(): "write" | "lifecycle" {
  return isUpdateOwnedGatewayServiceCommand() ? "write" : "lifecycle";
}

export function systemdGatewayOwnershipUnits(
  env: GatewayServiceEnv,
  selected: string,
  operation: "write" | "lifecycle" = "write",
): string[] {
  if (operation === "lifecycle") {
    return [selected];
  }
  if (isNamedProfile(env) && env.OPENCLAW_SERVICE_KIND?.trim() !== NODE_SERVICE_KIND) {
    const [current, legacy] = resolveGatewaySystemdServiceNameCandidates(env.OPENCLAW_PROFILE);
    if (legacy && selected === `${legacy}.service`) {
      return [selected, `${current}.service`];
    }
  }
  return [selected];
}

export async function assertSystemdGatewayUnitUnowned(
  env: GatewayServiceEnv,
  selected: string,
  unit: string,
  timeoutMs?: number,
  options?: { requireLoaded: true },
): Promise<void> {
  const now = getServiceInspectionClock();
  const deadline = timeoutMs && timeoutMs > 0 ? now() + timeoutMs : undefined;
  const alternate = unit !== selected && unit === systemdGatewayOwnershipUnits(env, selected)[1];
  let loadedOwner: ServiceOwnershipRefusalError | undefined;
  let unverifiable: ServiceOwnershipRefusalError | undefined;
  try {
    await assertNoSystemSystemdOwnership(unit, timeoutMs, ...(options ? [options] : []));
  } catch (error) {
    if (
      !alternate ||
      !isSystemSystemdOwnershipError(error) ||
      error.ownership.status === "installed"
    ) {
      throw error;
    }
    if (error.ownership.status === "loaded") {
      loadedOwner = error;
    } else {
      unverifiable = error;
    }
  }
  if (!alternate) {
    return;
  }
  const user = await findSystemdGatewayScope({ ...env, OPENCLAW_SYSTEMD_UNIT: selected }, "user");
  const seen = new Set<string>();
  const system =
    user &&
    (await findCompetingSystemGateway(
      env,
      user,
      { ...options, requireExclusiveState: true },
      deadline,
      seen,
    ));
  if (loadedOwner && (!seen.has(unit) || system?.unitName === unit)) {
    throw loadedOwner;
  }
  if (system) {
    throw new ServiceOwnershipRefusalError("systemd-competing-managers");
  }
  if (unverifiable) {
    throw unverifiable;
  }
}

export async function assertNoSystemGatewayOwnership(
  env: GatewayServiceEnv,
  timeoutMs?: number,
  operation: "write" | "lifecycle" = "write",
): Promise<void> {
  if (env.OPENCLAW_SERVICE_KIND?.trim() === "node") {
    return;
  }
  const now = getServiceInspectionClock();
  const deadline = timeoutMs && timeoutMs > 0 ? now() + timeoutMs : undefined;
  const selected = `${resolveSystemdServiceName(env)}.service`;
  for (const unit of systemdGatewayOwnershipUnits(env, selected, operation)) {
    await assertSystemdGatewayUnitUnowned(
      env,
      selected,
      unit,
      deadline === undefined ? timeoutMs : Math.max(1, deadline - now()),
    );
  }
}

export async function admitUserUnitActivationPastUnverifiableOwnership(
  env: GatewayServiceEnv,
  error: unknown,
  timeoutMs?: number,
): Promise<void> {
  if (!isSystemSystemdOwnershipError(error) || error.ownership.status !== "unverifiable") {
    throw error;
  }
  const { readSystemdDefinitionMutationCapability } =
    await import("./systemd-definition-mutation.js");
  const capability = await readSystemdDefinitionMutationCapability(env, {
    requireLoaded: true,
    operation: systemdLifecycleOperation(),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  }).catch((inspectionError: unknown) => {
    if (hasCommandProcessCleanupError(inspectionError)) {
      throw inspectionError;
    }
    return undefined;
  });
  if (capability?.kind !== "writable") {
    throw error;
  }
}

export async function assertNoSystemGatewayOwnershipForActivation(
  env: GatewayServiceEnv,
  timeoutMs?: number,
): Promise<void> {
  try {
    await assertNoSystemGatewayOwnership(env, timeoutMs, systemdLifecycleOperation());
  } catch (error) {
    await admitUserUnitActivationPastUnverifiableOwnership(env, error, timeoutMs);
  }
}

function unverifiedGatewayState(): ServiceOwnershipRefusalError {
  return new ServiceOwnershipRefusalError(
    "systemd-competing-managers",
    "OpenClaw couldn’t verify that the two Gateways use separate data folders. Check that both folders are readable and each startup script uses its service’s folder, then retry.",
  );
}

type SystemdGatewayCommand = GatewayServiceCommandConfig & {
  environment: GatewayServiceEnv;
  knownLauncher: boolean;
};

async function readSystemdGatewayCommand(
  env: GatewayServiceEnv,
  target: SystemdServiceReadTarget,
  options?: SystemdDiscoveryOptions & GatewayServiceReadOptions,
): Promise<SystemdGatewayCommand | null> {
  let command: GatewayServiceCommandConfig | null;
  const { onAccountMismatch, requireExclusiveState, ...readOptions } = options ?? {};
  const inspectStateIdentity = requireExclusiveState && target.scope === "system";
  try {
    command = await readSystemdServiceExecStart(env, {
      ...readOptions,
      systemdReadTarget: target,
      inspectStateIdentity,
      requireEffective: !inspectStateIdentity,
    });
  } catch (error) {
    if (findServiceOwnershipRefusal(error)?.reason === "systemd-account-refused") {
      const mismatch = findSystemdServiceAccountMismatch(error);
      if (mismatch) {
        onAccountMismatch?.(mismatch);
      }
      if (!requireExclusiveState) {
        return null;
      }
      command = null;
    } else {
      throw error;
    }
  }
  if (
    requireExclusiveState &&
    (!command ||
      command.stateIdentityUnverified ||
      (inspectStateIdentity &&
        target.unitPath.endsWith("@.service") &&
        command.sourcePath !== target.unitPath))
  ) {
    throw unverifiedGatewayState();
  }
  if (!command) {
    return null;
  }
  const serviceEnv = { ...command.environment };
  const accountHome = () => os.userInfo().homedir;
  const cwd = command.workingDirectory || (target.scope === "system" ? "/" : accountHome());
  for (const key of [
    "HOME",
    "USERPROFILE",
    "OPENCLAW_HOME",
    "OPENCLAW_STATE_DIR",
    "OPENCLAW_CONFIG_PATH",
  ]) {
    const value =
      key === "OPENCLAW_STATE_DIR" || key === "OPENCLAW_CONFIG_PATH"
        ? serviceEnv[key]?.trim()
        : normalizeHomeDirValue(serviceEnv[key]);
    if (value && !path.isAbsolute(value) && !/^~(?:$|[\\/])/.test(value)) {
      serviceEnv[key] = path.resolve(cwd, value);
    }
  }
  const kind = serviceEnv.OPENCLAW_SERVICE_KIND?.trim();
  if (kind && kind !== GATEWAY_SERVICE_KIND) {
    return null;
  }
  const executable = command.programArguments[0] ?? "";
  const runtime = isNodeRuntime(executable) || isBunRuntime(executable);
  const profile = parseCliProfileArgs(
    buildParseArgv(command.programArguments, runtime ? "openclaw" : executable),
  );
  if (!profile.ok) {
    if (requireExclusiveState) {
      throw unverifiedGatewayState();
    }
    throw new Error("Systemd Gateway profile could not be inspected. Set OPENCLAW_SYSTEMD_UNIT.");
  }
  if (profile.profile) {
    applyCliProfileEnv({ profile: profile.profile, env: serviceEnv, homedir: accountHome });
  }
  const programArguments = runtime ? profile.argv : [executable, ...profile.argv.slice(2)];
  options?.checkDeadline?.();
  const entrypointIndex = resolveServiceEntrypointIndex(programArguments);
  options?.checkDeadline?.();
  if (entrypointIndex !== undefined && programArguments[entrypointIndex + 1] === "node") {
    return null;
  }
  return {
    ...command,
    programArguments,
    environment: serviceEnv,
    knownLauncher: runtime || entrypointIndex === 0,
  };
}

async function inspectSystemdGatewayCommandLayout(
  command: SystemdGatewayCommand,
  failureMessage?: string,
  checkDeadline?: () => void,
): Promise<string> {
  if (
    !command.knownLauncher ||
    !(await resolveGatewayServicePackage(command, checkDeadline))?.packageRoot
  ) {
    throw new Error(
      failureMessage ?? "Systemd Gateway launcher identity is unknown. Set OPENCLAW_SYSTEMD_UNIT.",
    );
  }
  if (!command.sourcePath) {
    throw new Error(
      failureMessage ??
        "Systemd Gateway definition could not be inspected. Set OPENCLAW_SYSTEMD_UNIT.",
    );
  }
  return command.sourcePath;
}

export async function resolveLegacySystemdUninstallTarget(
  env: GatewayServiceEnv,
  unitName: string,
): Promise<SystemdServiceReadTarget | "running" | "kept" | undefined> {
  const defaultGateway = unitName === "openclaw.service";
  const selector = /^(?:OPENCLAW|CLAWDBOT)_(?:HOME|STATE_DIR|PROFILE|CONFIG_PATH)=/u;
  const result = await execSystemctlUser(
    env,
    [
      "show",
      unitName,
      "--all",
      "--property=FragmentPath,ConsistsOf,RequiredBy,RequisiteOf,BoundBy,PropagatesStopTo,OnSuccess,SuccessAction,FailureAction",
      "--property=ActiveState,SubState,MainPID,EnvironmentFiles,OnFailure,ExecStop,ExecStopPost",
      ...(defaultGateway
        ? [
            `--property=PAMName,${Object.keys(SYSTEMD_FILESYSTEM_MAPPINGS).join(",")},PrivateTmp,ProtectHome,PassEnvironment`,
          ]
        : []),
    ],
    5000,
  );
  const inspectionFailed = `Could not check ${unitName}. Check its status with systemctl --user status ${unitName} and retry uninstall.`;
  if (result.termination !== "exit" || result.code !== 0) {
    if (result.termination === "exit" && isSystemdUnitMissingDetail(readSystemctlDetail(result))) {
      return undefined;
    }
    throw new Error(inspectionFailed);
  }
  const unit = parseKeyValueOutput(result.stdout, "=");
  const unitPath = unit.fragmentpath;
  const pid = parseStrictPositiveInteger(unit.mainpid);
  const retained =
    unit.substate === "running" ||
    pid ||
    (unit.activestate !== "inactive" && unit.activestate !== "failed")
      ? "running"
      : "kept";
  if (!unitPath && retained !== "running") {
    return undefined;
  }
  if (
    !unitPath?.endsWith(path.join(path.sep, "systemd", "user", unitName)) ||
    unit.consistsof !== "" ||
    unit.requiredby !== "" ||
    unit.requisiteof !== "" ||
    unit.boundby !== "" ||
    unit.propagatesstopto ||
    unit.onsuccess ||
    (unit.environmentfiles && (defaultGateway || unit.activestate !== "inactive")) ||
    unit.onfailure ||
    unit.execstop ||
    unit.execstoppost ||
    unit.successaction !== "none" ||
    unit.failureaction !== "none" ||
    (defaultGateway &&
      (unit.pamname !== "" ||
        Object.keys(SYSTEMD_FILESYSTEM_MAPPINGS).some((name) => {
          const value = unit[name.toLowerCase()];
          return ["MountImages", "ExtensionImages", "ExtensionDirectories"].includes(name)
            ? Boolean(value)
            : value !== "";
        }) ||
        unit.privatetmp !== "no" ||
        (unit.protecthome !== "no" && unit.protecthome !== "read-only") ||
        unit.passenvironment === undefined ||
        unit.passenvironment
          .split(/\s+/u)
          .some((name) => name === "HOME" || name === "USERPROFILE" || selector.test(`${name}=`))))
  ) {
    return retained;
  }

  const home = os.userInfo().homedir;
  const outsideHome = !isPathInside(home, unitPath);
  const legacyUnit = resolveGatewayProfileSuffix(env.OPENCLAW_PROFILE)
    ? resolveLegacyGatewayProfileUnit(env.OPENCLAW_PROFILE)
    : "openclaw.service";
  if (outsideHome && unitName !== legacyUnit) {
    return retained;
  }
  const manager = await execSystemctlUser(env, ["show-environment"], 5000);
  if (manager.termination !== "exit" || manager.code !== 0) {
    throw new Error(inspectionFailed);
  }
  if (outsideHome) {
    const value = manager.stdout.match(/^XDG_CONFIG_HOME=(.*)$/mu)?.[1];
    const configHome = value && decodeShellText(value, "ansi-c");
    if (!configHome || path.join(configHome, "systemd", "user", unitName) !== unitPath) {
      return retained;
    }
  }
  const definition = await fs.lstat(unitPath).catch(ignoreMissingPath);
  if (
    !definition?.isFile() ||
    (await fs.realpath(path.dirname(unitPath))) !==
      (outsideHome
        ? path.resolve(path.dirname(unitPath))
        : path.resolve(await fs.realpath(home), path.relative(home, path.dirname(unitPath))))
  ) {
    return retained;
  }

  const target: SystemdServiceReadTarget = { scope: "user", unitName, unitPath };
  let effectiveExecutable: string | undefined;
  const command = await readSystemdGatewayCommand(
    env,
    target,
    defaultGateway
      ? {
          onEffectiveExecutable: (executable) => {
            effectiveExecutable = executable;
          },
        }
      : undefined,
  );
  if (
    command?.sourcePath !== unitPath ||
    command.stateIdentityUnverified ||
    (defaultGateway && effectiveExecutable !== command.programArguments[0]) ||
    hasGatewayServiceLauncherOverride(command) ||
    (defaultGateway &&
      ((!normalizeHomeDirValue(command.environment?.HOME) &&
        normalizeHomeDirValue(command.environment?.USERPROFILE)) ||
        command.environment?.NODE_OPTIONS?.trim()))
  ) {
    return retained;
  }
  const { programArguments, workingDirectory } = command;
  const entry = resolveServiceEntrypointIndex(programArguments);
  if (
    entry === undefined ||
    (defaultGateway &&
      (isBunRuntime(programArguments[0] ?? "") ||
        resolveRuntimeScriptPosition(programArguments).operands.some((operand) => operand.module) ||
        programArguments
          .slice(0, entry)
          .some((arg) => /^--env-file(?:-if-exists)?(?:=|$)/u.test(arg)))) ||
    !isForegroundGatewayRunArgv(["node", ...programArguments.slice(entry)])
  ) {
    return retained;
  }
  const identity = classifyOpenClawArgv(programArguments, {
    command: "gateway",
    cwd: workingDirectory,
    requirePackageIdentity: true,
  });
  const serviceEnv: GatewayServiceEnv = { HOME: home, ...command.environment };
  if (identity.kind !== "openclaw") {
    const script = programArguments[entry];
    const runtime = programArguments[0] ?? "";
    if (
      (!isNodeRuntime(runtime) && !isBunRuntime(runtime)) ||
      !script ||
      !path.isAbsolute(script) ||
      !(await fs.stat(script).catch(ignoreMissingPath))?.isFile() ||
      (await detectGatewayLauncherMarker("linux", programArguments, workingDirectory)) !==
        "clawdbot" ||
      Object.keys(serviceEnv).some((key) => selector.test(`${key}=`))
    ) {
      return retained;
    }
    const serviceHome = () => serviceEnv.HOME ?? home;
    const [legacy] = resolveLegacyStateDirs(serviceHome);
    const migrated = legacy && (await fs.realpath(legacy).catch(ignoreMissingPath));
    const current = await fs.realpath(resolveNewStateDir(serviceHome)).catch(ignoreMissingPath);
    if (!migrated || migrated !== current) {
      return retained;
    }
  }
  if (
    (await resolveGatewayServiceInstallationIdentity(serviceEnv)) !==
    (await resolveGatewayServiceInstallationIdentity(env))
  ) {
    return retained;
  }
  if (defaultGateway) {
    const accountHome = () => home;
    const stateEnvPath = path.join(resolveStateDir(serviceEnv, accountHome), ".env");
    const trustedEnvPaths = new Set([
      stateEnvPath,
      path.join(resolveConfigDir(serviceEnv, accountHome), ".env"),
      resolveGatewayDotEnvPath(stateEnvPath, home),
    ]);
    for (const filePath of trustedEnvPaths) {
      if (!filePath || !(await fs.lstat(filePath).catch(ignoreMissingPath))) {
        continue;
      }
      const parsed = await readDotEnvFileAsync({ filePath });
      if (
        !parsed ||
        parsed.entries.some(
          ({ key }) =>
            GATEWAY_CONFIG_SELECTION_ENV_KEYS.has(key.toUpperCase()) ||
            selector.test(`${key.toUpperCase()}=`),
        )
      ) {
        return retained;
      }
    }
  }
  let startedAt: number | undefined;
  if (unit.activestate !== "inactive") {
    const launch =
      pid && (await fs.readFile(`/proc/${pid}/environ`, "utf8").catch(() => undefined));
    if (!launch) {
      return retained;
    }
    for (const assignment of launch.split("\0")) {
      const key = assignment.slice(0, assignment.indexOf("="));
      if (defaultGateway && key === "NODE_OPTIONS" && assignment.slice(key.length + 1).trim()) {
        return retained;
      }
      if (
        (key === "HOME" || key === "USERPROFILE" || selector.test(assignment)) &&
        assignment.slice(key.length + 1) !== serviceEnv[key]
      ) {
        return retained;
      }
    }
    const started = await execSystemctlUser(
      { ...env, LC_ALL: "C" },
      ["show", unitName, "--property=ExecMainStartTimestamp", "--value", "--timestamp=us+utc"],
      5000,
    );
    if (started.termination !== "exit" || started.code !== 0) {
      throw new Error(inspectionFailed);
    }
    startedAt = Date.parse(started.stdout.trim());
  }
  for (const file of command.definitionPaths ?? [unitPath]) {
    if (startedAt !== undefined) {
      const changedAt = file === unitPath ? definition.ctimeMs : (await fs.stat(file)).ctimeMs;
      if (!(startedAt > changedAt)) {
        return retained;
      }
    }
    const lines = splitSystemdLogicalLines(await fs.readFile(file, "utf8"));
    if (lines.some((line) => /^\s*Also\s*=\s*\S/u.test(line))) {
      return retained;
    }
  }
  if (
    manager.stdout
      .split("\n")
      .some(
        (line) =>
          selector.test(line) ||
          (defaultGateway &&
            (line.startsWith("NODE_OPTIONS=") ||
              (!normalizeHomeDirValue(command.environment.HOME) &&
                line.startsWith("USERPROFILE=")))) ||
          (!command.environment.HOME && line.startsWith("HOME=") && line !== `HOME=${home}`),
      )
  ) {
    return retained;
  }
  return target;
}

export async function resolveSystemdManagedDefinitionTarget(
  env: GatewayServiceEnv,
  sourcePath?: string,
  options?: SystemdDiscoveryOptions,
): Promise<SystemdServiceReadTarget> {
  const expected: SystemdServiceReadTarget = {
    scope: "user",
    unitName: `${resolveSystemdServiceName(env)}.service`,
    unitPath: resolveSystemdUnitPath(env),
  };
  if (
    !sourcePath ||
    path.resolve(sourcePath) === path.resolve(expected.unitPath) ||
    !resolveInstalledSystemdServiceNameCandidates(env).some(
      (name) => path.basename(sourcePath) === name + ".service",
    )
  ) {
    return expected;
  }
  const selected = await inspectSystemdInstallUnit(env, options);
  return selected?.managed && path.resolve(selected.target.unitPath) === path.resolve(sourcePath)
    ? selected.target
    : expected;
}

export async function resolveSystemdInstallUnit(
  env: GatewayServiceEnv,
  options?: SystemdDiscoveryOptions,
): Promise<SystemdServiceReadTarget | undefined> {
  const selected = await inspectSystemdInstallUnit(env, options);
  if (
    !selected &&
    !isNodeSystemdEnvironment(env) &&
    `${resolveSystemdServiceName(env)}.service` ===
      resolveLegacyGatewayProfileUnit(env.OPENCLAW_PROFILE)
  ) {
    throw new Error(
      "The selected service is missing. Try again without specifying a service name.",
    );
  }
  if (selected && !selected.managed) {
    throw new Error(
      "The selected service is not a managed user configuration file. Manage it through its owner.",
    );
  }
  return selected?.target;
}

async function inspectSystemdInstallUnit(
  env: GatewayServiceEnv,
  options?: SystemdDiscoveryOptions,
): Promise<{ target: SystemdServiceReadTarget; managed: boolean } | undefined> {
  const legacy = isNodeSystemdEnvironment(env)
    ? undefined
    : resolveLegacyGatewayProfileUnit(env.OPENCLAW_PROFILE);
  const selected = `${resolveSystemdServiceName(env)}.service`;
  const now = getServiceInspectionClock();
  const deadline = now() + (options?.timeoutMs ?? 5000);
  const remaining = () => {
    const left = Math.min(deadline - now(), options?.checkDeadline?.() ?? Infinity);
    if (left <= 0) {
      throw new SystemdInspectionTimeout("service install discovery");
    }
    return left;
  };
  let directories: string[] | undefined;
  let target: SystemdServiceReadTarget | null;
  try {
    directories = await readSystemdUserUnitDirectories(env, {
      ...options,
      checkDeadline: remaining,
    });
    target = await findSystemdGatewayScope(env, "user", {
      ...options,
      checkDeadline: remaining,
      userUnitDirectories: directories ?? [undefined],
    });
  } catch (error) {
    assertServiceInspectionFallbackAllowed(error);
    if (
      error instanceof ServiceInspectionError ||
      error instanceof ServiceStartRefusalError ||
      error instanceof GatewayServiceAuthorityError
    ) {
      throw error;
    }
    throw new Error(
      "SERVICE_DEFINITION_UNKNOWN: The installed service could not be inspected. Check service permissions and try again.",
      { cause: error },
    );
  }
  if (!target || (target.unitName !== selected && target.unitName !== legacy)) {
    return undefined;
  }
  const selectedEnv = { ...env, OPENCLAW_SYSTEMD_UNIT: target.unitName };
  if (path.resolve(target.unitPath) !== path.resolve(resolveSystemdUnitPath(selectedEnv))) {
    const runtimes = directories
      ?.filter(
        (dir) =>
          dir.endsWith("/systemd/transient") &&
          ["user.control", "generator.early"].every((name) =>
            directories?.includes(path.posix.join(path.posix.dirname(dir), name)),
          ),
      )
      .map((dir) => path.posix.dirname(dir));
    const configurations =
      runtimes?.length === 1
        ? directories?.filter(
            (control) =>
              control.endsWith("/systemd/user.control") &&
              path.posix.dirname(control) !== runtimes[0] &&
              directories?.includes(control.slice(0, -8)),
          )
        : undefined;
    const config = configurations?.length === 1 ? configurations[0]?.slice(0, -8) : undefined;
    return {
      target,
      managed: Boolean(
        config && path.resolve(target.unitPath) === path.resolve(config, target.unitName),
      ),
    };
  }
  return { target, managed: true };
}

export function assertLegacySystemdLauncher(command: GatewayServiceCommandConfig) {
  if (command.reloadPending) {
    throw new SystemdProfileConflictError(
      "Systemd hasn’t loaded the latest changes to this profile’s service file.",
      "Run `systemctl --user daemon-reload` and try again.",
    );
  }
  if (hasGatewayServiceLauncherOverride(command, { includeWorkingDirectory: false })) {
    throw new SystemdProfileConflictError(
      "A systemd drop-in replaces this profile’s startup command. The service was left unchanged.",
      "Check the ExecStart override before updating.",
    );
  }
}

export async function resolveLegacySystemdInstallEnvironment(
  target: SystemdServiceReadTarget,
  env: GatewayServiceEnv,
  environment: GatewayServiceEnv | undefined,
  stagedUnit: string | undefined,
) {
  const unitPath = target.unitPath;
  const command = await readSystemdGatewayCommand(env, target);
  const entry = command ? resolveServiceEntrypointIndex(command.programArguments) : undefined;
  const unverified =
    "OpenClaw couldn’t verify how this service starts. Check the service command and try again.";
  if (!command?.sourcePath || entry === undefined) {
    throw new Error(unverified);
  }
  if (command.sourcePath !== unitPath) {
    const status = formatCliCommand("openclaw gateway status", env);
    throw new Error(
      `A different service file is in use. OpenClaw left this file unchanged. Run ${status} to see the active file.`,
    );
  }
  if (stagedUnit) {
    assertLegacySystemdLauncher(command);
  }
  if (!isForegroundGatewayRunArgv(["node", ...command.programArguments.slice(entry)])) {
    throw new Error("The service was left unchanged because its command doesn’t start a Gateway.");
  }
  if (
    (await resolveGatewayServiceInstallationIdentity(command.environment)) !==
    (await resolveGatewayServiceInstallationIdentity({ ...env, ...environment }))
  ) {
    throw new Error("The service was left unchanged. Check the selected profile and try again.");
  }
  const executable = command.programArguments[0] ?? "";
  const standalone = entry === 0 && resolveStandaloneSidecarRoot(executable);
  if (!standalone) {
    await inspectSystemdGatewayCommandLayout(command, unverified);
  } else {
    const runtime = await fs.stat(standalone).catch(ignoreMissingPath);
    const file = await fs.stat(executable).catch(ignoreMissingPath);
    if (!runtime?.isDirectory() || !file?.isFile()) {
      throw new Error(
        "The standalone installation is incomplete. Reinstall OpenClaw and try again.",
      );
    }
    await fs.access(executable, fs.constants.X_OK);
  }
  const saved = command.managedDefinition?.environment ?? command.environment;
  return {
    ...environment,
    OPENCLAW_SYSTEMD_UNIT:
      `${resolveSystemdServiceName(saved)}.service` === target.unitName
        ? saved.OPENCLAW_SYSTEMD_UNIT
        : undefined,
  };
}

function systemdGatewayCommandPort(command: GatewayServiceCommandConfig): number | null {
  const port = parseTcpPortFromArgs(command.programArguments);
  const envPort = command.environment?.OPENCLAW_GATEWAY_PORT?.trim();
  if (
    command.programArguments.some((arg) => arg === "--port" || arg.startsWith("--port=")) &&
    port === null
  ) {
    throw new Error("Systemd Gateway port could not be inspected.");
  }
  return port ?? parseGatewayPortEnvValue(envPort);
}

async function gatewaysShareDatabase(
  env: GatewayServiceEnv,
  system: SystemdServiceReadTarget,
  systemEnv: GatewayServiceEnv,
  userEnv: GatewayServiceEnv,
  remaining: () => number | undefined,
): Promise<boolean> {
  const database = (serviceEnv: GatewayServiceEnv) =>
    readDatabasePathIdentity(resolveOpenClawStateSqlitePath(serviceEnv)).catch(() => {
      throw unverifiedGatewayState();
    });
  const [peer, user] = await Promise.all([database(systemEnv), database(userEnv)]);
  if (peer.key === user.key) {
    return true;
  }
  if (!peer.key.startsWith("file:") || !user.key.startsWith("file:")) {
    throw unverifiedGatewayState();
  }
  const runtime = await readLoadedSystemdServiceRuntime(
    env,
    remaining(),
    undefined,
    undefined,
    system,
  );
  if (runtime.status !== "running") {
    throw unverifiedGatewayState();
  }
  const timeoutMs = remaining();
  const owner = await readActiveGatewayLockIdentity({
    env: systemEnv,
    requireInspection: true,
    timeoutMs,
    signal: timeoutMs === undefined ? undefined : AbortSignal.timeout(timeoutMs),
  }).catch((error: unknown) => {
    if (hasCommandProcessCleanupError(error)) {
      throw error;
    }
    throw unverifiedGatewayState();
  });
  const group = runtime.systemd?.controlGroup;
  if (
    !owner?.stateDir ||
    (owner.pid !== runtime.pid &&
      (!group || inspectSystemdProcessMembershipSync(owner.pid, group) !== "inside")) ||
    (await database({ OPENCLAW_STATE_DIR: owner.stateDir })).key !== peer.key
  ) {
    throw unverifiedGatewayState();
  }
  return false;
}

async function systemdUnitsShareInstallation(
  env: GatewayServiceEnv,
  user: SystemdServiceReadTarget,
  system: SystemdServiceReadTarget,
  options: SystemdDiscoveryOptions | undefined,
  deadline: number | undefined,
): Promise<boolean> {
  const now = getServiceInspectionClock();
  const inspection = options?.loadForInspection;
  const assertInspectionCurrent = inspection?.assertReadCurrent ?? inspection?.assertCurrent;
  const remaining = () => {
    runServiceInspectionGuard(assertInspectionCurrent);
    if (deadline === undefined) {
      return undefined;
    }
    const ms = Math.ceil(deadline - now());
    if (ms <= 0) {
      throw new SystemdInspectionTimeout("user/system installation comparison");
    }
    return ms;
  };
  const read = async (target: SystemdServiceReadTarget) => {
    const command = await readSystemdGatewayCommand(env, target, {
      requireExclusiveState: options?.requireExclusiveState,
      requireLoaded: true,
      ...(target.scope === "user" && inspection ? { loadForInspection: inspection } : {}),
      timeoutMs: remaining(),
    });
    remaining();
    return command;
  };
  if (options?.requireExclusiveState) {
    const peer = await read(system);
    const selected = peer && (await read(user));
    if (!peer || !selected) {
      return false;
    }
    const shared = await gatewaysShareDatabase(
      env,
      system,
      peer.environment,
      selected.environment,
      remaining,
    );
    remaining();
    return shared;
  }
  remaining();
  const selected = await resolveGatewayServiceInstallationIdentity(env);
  remaining();
  let port: number | null | undefined;
  for (const target of [system, user]) {
    const command = await read(target);
    if (!command) {
      return false;
    }
    const identity = await resolveGatewayServiceInstallationIdentity(command.environment);
    remaining();
    if (identity !== selected) {
      return false;
    }
    await inspectSystemdGatewayCommandLayout(command);
    remaining();
    const commandPort = systemdGatewayCommandPort(command);
    if (port !== undefined && port !== commandPort) {
      return false;
    }
    port = commandPort;
  }
  return true;
}

async function readLegacySystemdGatewayTarget(
  env: GatewayServiceEnv,
  target: SystemdServiceReadTarget,
  options?: SystemdDiscoveryOptions,
): Promise<SystemdServiceReadTarget | null> {
  const timeoutMs = options?.checkDeadline?.() ?? options?.timeoutMs ?? 5000;
  const now = getServiceInspectionClock();
  const deadline = now() + timeoutMs;
  const location = await readSystemdServiceCommandLocation(
    env,
    target,
    timeoutMs,
    Boolean(options?.requireLoaded),
  ).catch(async (error: unknown) => {
    if (
      options?.requireLoaded ||
      !(error instanceof ServiceInspectionError) ||
      !["systemd-busctl-unavailable", "service-manager-unavailable"].includes(error.reason ?? "")
    ) {
      throw error;
    }
    const remaining = Math.min(options?.checkDeadline?.() ?? timeoutMs, deadline - now());
    if (
      remaining <= 0 ||
      (await execSystemctl(["--version"], env, remaining)).errorCode !== "ENOENT"
    ) {
      throw error;
    }
    return { kind: "not-loaded" as const };
  });
  const command = location.kind === "command" ? location.command : undefined;
  const unitPath = command ? command.sourcePath : target.unitPath;
  if (
    !unitPath ||
    !path.posix.isAbsolute(unitPath) ||
    path.posix.basename(unitPath) !== path.posix.basename(target.unitPath)
  ) {
    return null;
  }
  options?.checkDeadline?.();
  const contents = await fs.readFile(unitPath, "utf8");
  const environment = parseSystemdInlineEnvironment(contents);
  const kind = environment.OPENCLAW_SERVICE_KIND?.trim();
  const execStart = splitSystemdLogicalLines(contents)
    .map((line) => line.trim())
    .findLast((line) => {
      const separator = line.indexOf("=");
      return separator >= 0 && line.slice(0, separator).trim() === "ExecStart";
    });
  const localArguments = parseSystemdExecStart(
    execStart?.slice(execStart.indexOf("=") + 1).trim() ?? "",
  );
  const programArguments = command?.programArguments ?? localArguments;
  if (kind && kind !== GATEWAY_SERVICE_KIND) {
    return null;
  }
  const marked = hasGatewayServiceMarker(environment);
  const invocation = resolveGatewayCommand(programArguments);
  if (
    !invocation ||
    !isForegroundGatewayRunArgv(invocation.argv) ||
    (!marked &&
      (await detectGatewayLauncherMarker("linux", programArguments, command?.workingDirectory)) !==
        "openclaw")
  ) {
    if (marked || (await detectGatewayLauncherMarker("linux", localArguments)) === "openclaw") {
      throw new Error(
        "The service was left unchanged because OpenClaw could not verify that its command starts a Gateway.",
      );
    }
    return null;
  }
  return { ...target, unitPath };
}

async function findMarkerOwnedSystemSystemdUnit(
  env: GatewayServiceEnv,
  options: SystemdDiscoveryOptions | undefined,
  discoverCustom: boolean,
): Promise<SystemdServiceReadTarget | null> {
  const now = getServiceInspectionClock();
  const deadline =
    options?.timeoutMs && options.timeoutMs > 0 ? now() + options.timeoutMs : undefined;
  const allowedNames = new Set(resolveInstalledSystemdServiceNameCandidates(env));
  const legacyNames = new Set([...allowedNames].slice(1));
  const explicitUnit = Boolean(env.OPENCLAW_SYSTEMD_UNIT?.trim());
  const matchesIdentity = (label: string) =>
    systemdUnitMatchesIdentity(label, allowedNames, explicitUnit);
  const matchesDefault = (candidate: GatewayServiceEnv) =>
    !isNamedProfile(candidate) &&
    isDefaultInstallIdentity(candidate, undefined, undefined, options?.checkDeadline);
  const allowCustom = discoverCustom && !explicitUnit && matchesDefault(env);
  const custom = new Map<string, SystemdServiceReadTarget>();

  const { findSystemGatewayServices } = await import("./inspect.js");
  const services = await findSystemGatewayServices(
    allowCustom ? undefined : matchesIdentity,
    options?.checkDeadline,
  );
  for (const svc of services) {
    options?.checkDeadline?.();
    if (
      svc.platform !== "linux" ||
      svc.scope !== "system" ||
      svc.marker !== "openclaw" ||
      !svc.label?.endsWith(".service")
    ) {
      continue;
    }
    const unitPath = svc.sourcePath;
    if (unitPath) {
      const target: SystemdServiceReadTarget = {
        scope: "system",
        unitName: resolveSystemdTemplateInstanceName(svc.label, env),
        unitPath,
      };
      if (matchesIdentity(svc.label)) {
        if (!explicitUnit && systemdUnitMatchesIdentity(svc.label, legacyNames, false)) {
          const legacy = await readLegacySystemdGatewayTarget(env, target, options);
          if (!legacy) {
            continue;
          }
          return legacy;
        }
        return target;
      }
      if (allowCustom && !custom.has(target.unitName)) {
        custom.set(target.unitName, target);
      }
    }
  }
  let found: SystemdServiceReadTarget | null = null;
  for (const target of custom.values()) {
    const remaining = deadline === undefined ? undefined : deadline - now();
    if (remaining !== undefined && remaining <= 0) {
      throw new SystemdInspectionTimeout(
        `custom unit discovery for ${target.scope} ${target.unitName}`,
      );
    }
    const command = await readSystemdGatewayCommand(env, target, {
      ...options,
      timeoutMs: remaining ?? options?.timeoutMs,
    });
    if (!command || !matchesDefault(command.environment)) {
      continue;
    }
    options?.checkDeadline?.();
    const sourcePath = await inspectSystemdGatewayCommandLayout(
      command,
      undefined,
      options?.checkDeadline,
    );
    if (found) {
      throw new Error(
        "Multiple systemd Gateway units use this installation. Set OPENCLAW_SYSTEMD_UNIT.",
      );
    }
    found = { ...target, unitPath: sourcePath };
  }
  return found;
}

async function readSystemdUserUnitDirectories(
  env: GatewayServiceEnv,
  options?: SystemdDiscoveryOptions,
): Promise<string[] | undefined> {
  if (await areSystemdServicePathsAbsent(env, options?.checkDeadline)) {
    return undefined;
  }
  const loadForInspection = options?.loadForInspection;
  const checkDeadline = () => {
    runServiceInspectionGuard(
      loadForInspection?.assertReadCurrent ?? loadForInspection?.assertCurrent,
    );
    return options?.checkDeadline?.() ?? Infinity;
  };
  const unavailable = () => new Error("Systemd user unit search paths could not be inspected.");
  try {
    const { query, destination, close } = await createSystemdCommandQuery(
      env,
      `${resolveSystemdServiceName(env)}.service`,
      { timeoutMs: options?.timeoutMs, checkDeadline, noAutoStart: true },
      unavailable,
    );
    try {
      const properties = await query(
        [
          "get-property",
          destination,
          "/org/freedesktop/systemd1",
          "org.freedesktop.systemd1.Manager",
          "UnitPath",
        ],
        ["as"],
      );
      checkDeadline();
      const directories = properties?.[0];
      if (!isStringArray(directories) || directories.some((dir) => !path.posix.isAbsolute(dir))) {
        throw unavailable();
      }
      return directories;
    } finally {
      await close();
    }
  } catch (error) {
    assertServiceInspectionFallbackAllowed(error);
    if (
      error instanceof ServiceInspectionError &&
      (error.reason === "systemd-user-bus-unavailable" ||
        error.reason === "systemd-busctl-unavailable" ||
        error.reason === "service-manager-unavailable")
    ) {
      return undefined;
    }
    throw error;
  }
}

export async function readSystemdUserGatewayCommand(env: GatewayServiceEnv) {
  const target = await findSystemdGatewayScope(env, "user");
  if (!target) {
    return null;
  }
  const command = await readSystemdServiceExecStart(env, {
    requireEffective: true,
    systemdReadTarget: target,
  });
  return command && { unitName: target.unitName, command };
}

export async function findSystemdGatewayScope(
  env: GatewayServiceEnv,
  scope: "user" | "system",
  options?: SystemdDiscoveryOptions,
  discoverCustom = true,
): Promise<SystemdServiceReadTarget | null> {
  const candidates = resolveInstalledSystemdServiceNameCandidates(env);
  const names = scope === "system" ? systemdInstalledNameProbes(candidates) : candidates;
  const directories: (string | undefined)[] =
    scope === "system"
      ? [...DEFAULT_SYSTEMD_SYSTEM_UNIT_DIRS]
      : (options?.userUnitDirectories ??
        (await readSystemdUserUnitDirectories(env, options)) ?? [undefined]);
  for (const name of names) {
    const unitName = `${name}.service`;
    for (const dir of directories) {
      options?.checkDeadline?.();
      const unitPath =
        dir === undefined
          ? resolveSystemdUnitPathForName(env, name)
          : path.posix.join(dir, unitName);
      try {
        await fs.access(unitPath);
      } catch (error) {
        if (!hasErrnoCode(error, "ENOENT")) {
          throw error;
        }
        continue;
      }
      options?.checkDeadline?.();
      const target: SystemdServiceReadTarget = {
        scope,
        unitName: scope === "system" ? resolveSystemdTemplateInstanceName(unitName, env) : unitName,
        unitPath,
      };
      if (!env.OPENCLAW_SYSTEMD_UNIT?.trim() && name !== candidates[0]) {
        const legacy = await readLegacySystemdGatewayTarget(env, target, options);
        if (!legacy) {
          continue;
        }
        return legacy;
      }
      return target;
    }
  }
  if (scope === "user" || env.OPENCLAW_SERVICE_KIND?.trim() === "node") {
    return null;
  }
  options?.checkDeadline?.();
  return await findMarkerOwnedSystemSystemdUnit(env, options, discoverCustom);
}

async function findCompetingSystemGateway(
  env: GatewayServiceEnv,
  user: SystemdServiceReadTarget,
  options: SystemdDiscoveryOptions,
  deadline: number | undefined,
  seen?: Set<string>,
): Promise<SystemdServiceReadTarget | null> {
  const candidates = resolveGatewaySystemdServiceNameCandidates(env.OPENCLAW_PROFILE);
  const account = os.userInfo().username;
  const names = new Set([
    ...candidates,
    ...candidates.flatMap((name) => [`${name}@gateway`, `${name}@${account}`]),
  ]);
  const { systemDirs } = resolveSystemdUnitLoadDirectories(env, resolveDaemonHomeDir(env));
  const findFile = async (unitName: string) => {
    for (const dir of systemDirs) {
      options.checkDeadline?.();
      const file = path.posix.join(dir, unitName);
      try {
        await fs.access(file);
        return file;
      } catch (error) {
        if (!hasErrnoCode(error, "ENOENT")) {
          throw unverifiedGatewayState();
        }
      }
    }
    return undefined;
  };
  const now = getServiceInspectionClock();
  for (const name of names) {
    const unitName = `${name}.service`;
    let unitPath = await findFile(unitName);
    if (!unitPath) {
      const remaining = deadline === undefined ? undefined : deadline - now();
      if (remaining !== undefined && remaining <= 0) {
        throw new SystemdInspectionTimeout("system Gateway ownership");
      }
      try {
        await assertNoSystemSystemdOwnership(unitName, remaining, { requireLoaded: true });
        continue;
      } catch (error) {
        if (!isSystemSystemdOwnershipError(error)) {
          throw error;
        }
        if (error.ownership.status !== "loaded") {
          throw unverifiedGatewayState();
        }
      }
      const instance = systemdTemplatePrefix(name);
      unitPath = instance ? await findFile(`${instance.template}@.service`) : undefined;
      if (!unitPath) {
        throw new ServiceOwnershipRefusalError(
          "systemd-competing-managers",
          `The system still has ${unitName} loaded, but OpenClaw couldn't find its service file. Ask the administrator to restore the file or retire the service before retrying.`,
        );
      }
    }
    const system: SystemdServiceReadTarget = { scope: "system", unitName, unitPath };
    const competing = await systemdUnitsShareInstallation(env, user, system, options, deadline);
    seen?.add(unitName);
    if (competing) {
      return system;
    }
  }
  return null;
}

export async function findSystemdGatewayInstallation(
  env: GatewayServiceEnv,
  options?: SystemdDiscoveryOptions,
): Promise<SystemdGatewayInstallation> {
  return await withServiceInspectionBudget<Promise<SystemdGatewayInstallation>>(
    async (inspectionBudget) => {
      const deadline =
        options?.timeoutMs && options.timeoutMs > 0
          ? inspectionBudget.now() + options.timeoutMs
          : undefined;
      const discoveryOptions = {
        ...options,
        checkDeadline:
          deadline === undefined && !options?.checkDeadline
            ? undefined
            : () => {
                const remaining =
                  deadline === undefined ? undefined : deadline - inspectionBudget.now();
                if (remaining !== undefined && remaining <= 0) {
                  throw new SystemdInspectionTimeout("Gateway installation discovery");
                }
                return Math.min(remaining ?? Infinity, options?.checkDeadline?.() ?? Infinity);
              },
      };
      const user = await findSystemdGatewayScope(env, "user", discoveryOptions);
      if (
        user &&
        discoveryOptions.requireExclusiveState &&
        systemdGatewayOwnershipUnits(env, user.unitName).length > 1
      ) {
        const system = await findCompetingSystemGateway(env, user, discoveryOptions, deadline);
        return system ? { kind: "dueling", user, system } : { kind: "user", user };
      }
      const ordinary = discoveryOptions.requireExclusiveState
        ? { ...discoveryOptions, requireExclusiveState: false }
        : discoveryOptions;
      const system = await findSystemdGatewayScope(env, "system", ordinary, !user);
      if (user) {
        if (
          system &&
          (await systemdUnitsShareInstallation(env, user, system, ordinary, deadline))
        ) {
          return { kind: "dueling", user, system };
        }
        return { kind: "user", user };
      }
      if (system) {
        return { kind: "system", system };
      }
      return { kind: "none" };
    },
  );
}

export async function findInstalledSystemdGatewayScope(
  env: GatewayServiceEnv,
  options?: SystemdDiscoveryOptions,
): Promise<SystemdServiceReadTarget | null> {
  return await withServiceInspectionBudget<Promise<SystemdServiceReadTarget | null>>(async () => {
    const user = await findSystemdGatewayScope(env, "user", options);
    if (user) {
      return user;
    }
    return await findSystemdGatewayScope(env, "system", options, true);
  });
}

export async function isSystemUnitActiveAndEnabled(
  env: GatewayServiceEnv,
  unitName: string,
): Promise<boolean> {
  const active = await isSystemdUnitActive(env, unitName, "system");
  if (!active.ok || !active.value) {
    return false;
  }
  const res = await execSystemctl(["is-enabled", unitName], env);
  if (res.code !== 0) {
    return false;
  }
  return normalizeLowercaseStringOrEmpty(res.stdout) === "enabled";
}

export function formatDuelingScopesWarning(
  installation: SystemdGatewayInstallation,
  port: number,
): string | null {
  if (installation.kind !== "dueling") {
    return null;
  }
  const { user, system } = installation;
  return (
    `detected BOTH a user-scope (${user.unitPath}) and a system-scope (${system.unitPath}) ` +
    `gateway unit bound to port ${port}; they will SIGTERM each other in a restart loop. ` +
    `Run \`openclaw doctor\` interactively to inspect both scopes and review supported cleanup.`
  );
}
