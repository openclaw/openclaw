import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { normalizeHomeDirValue } from "@openclaw/normalization-core/home-dir";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { buildParseArgv } from "../cli/argv.js";
import { isForegroundGatewayRunArgv } from "../cli/gateway-run-argv.js";
import { isValidProfileName, normalizeProfileName } from "../cli/profile-utils.js";
import { applyCliProfileEnv, parseCliProfileArgs } from "../cli/profile.js";
import {
  isDefaultInstallIdentity,
  isNamedProfile,
  parseGatewayPortEnvValue,
  resolveConfigPathCandidate,
  resolveStateDir,
} from "../config/paths.js";
import { hasErrnoCode } from "../infra/errno.js";
import { classifyOpenClawArgv } from "../infra/gateway-process-argv.js";
import { resolveRequiredHomeDir } from "../infra/home-dir.js";
import { parseTcpPortFromArgs } from "../infra/tcp-port.js";
import { hasCommandProcessCleanupError } from "../process/exec-result.js";
import { GATEWAY_SERVICE_KIND, isGatewayServiceEnv } from "./constants.js";
import { hasGatewayServiceMarker, resolveGatewayCommand } from "./inspect-markers.js";
import { resolveDaemonHomeDir } from "./paths.js";
import { isBunRuntime, isNodeRuntime } from "./runtime-binary.js";
import {
  getServiceInspectionClock,
  runServiceInspectionGuard,
  withServiceInspectionBudget,
} from "./service-inspection-budget.js";
import {
  ServiceInspectionError,
  findServiceOwnershipRefusal,
  findSystemdServiceAccountMismatch,
  SystemdInspectionTimeout,
  type SystemdServiceAccountMismatch,
} from "./service-inspection-error.js";
import { resolveServiceEntrypointIndex, summarizeGatewayServiceLayout } from "./service-layout.js";
import type {
  GatewayServiceCommandConfig,
  GatewayServiceEnv,
  GatewayServiceReadOptions,
  SystemdGatewayInstallation,
  SystemdServiceReadTarget,
} from "./service-types.js";
import { execSystemctl, isSystemdUnitActive } from "./systemd-exec.js";
import {
  readSystemdServiceExecStart,
  readSystemdServiceCommandLocation,
  resolveInstalledSystemdServiceNameCandidates,
  resolveSystemdServiceName,
  resolveSystemdUnitPathForName,
} from "./systemd-service-files.js";
import { assertNoSystemSystemdOwnership, isSystemSystemdOwnershipError } from "./systemd-system.js";
import {
  DEFAULT_SYSTEMD_SYSTEM_UNIT_DIRS,
  resolveSystemdUnitLoadPaths,
} from "./systemd-unit-load-paths.js";
import {
  parseSystemdExecStart,
  parseSystemdInlineEnvironment,
  splitSystemdLogicalLines,
} from "./systemd-unit.js";

type SystemdDiscoveryOptions = Pick<
  GatewayServiceReadOptions,
  "requireLoaded" | "loadForInspection" | "timeoutMs"
> & {
  /** Custom units skipped because they run as another account; discovery still skips them. */
  onAccountMismatch?: (mismatch: SystemdServiceAccountMismatch) => void;
};

/** Proves service absence without interpreting failed manager commands as absence. */
export async function isSystemdServiceAbsent(
  env: GatewayServiceEnv,
  opts?: { timeoutMs?: number; strictCommandAbsent?: true },
): Promise<boolean> {
  if (opts?.strictCommandAbsent) {
    // The caller just proved user-unit absence without loading it. System
    // ownership needs its own live manager and complete unit-path inspection.
    try {
      await assertNoSystemSystemdOwnership(
        `${resolveSystemdServiceName(env)}.service`,
        opts.timeoutMs,
        { requireLoaded: true },
      );
    } catch (error) {
      // A present or unverifiable system owner prevents absence proof; it is
      // not a refusal of this read-only inspection's admitted manager binding.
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
  // sd_booted() uses /run/systemd/system; user managers own runtime/systemd/private.
  // Require the complete runtime directory absent so transient/generated units cannot hide.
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
    try {
      await fs.lstat(candidate);
      return false;
    } catch (error) {
      if (!hasErrnoCode(error, "ENOENT")) {
        return false;
      }
    }
  }
  return (await findInstalledSystemdGatewayScope(env)) === null;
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
  // Default-profile system templates such as openclaw@.service / openclaw@gateway.service.
  if (!explicit && allowedNames.has(template) && (instance === "" || instance === "gateway")) {
    return true;
  }
  // Explicit OPENCLAW_SYSTEMD_UNIT=openclaw@gateway.service may only have the
  // backing template installed; keep the requested instance for inspection.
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

export async function assertNoSystemGatewayOwnership(
  env: GatewayServiceEnv,
  timeoutMs?: number,
): Promise<void> {
  if (env.OPENCLAW_SERVICE_KIND?.trim() === "node") {
    return;
  }
  await assertNoSystemSystemdOwnership(`${resolveSystemdServiceName(env)}.service`, timeoutMs);
}

/**
 * Activation admission after the system-scope probe refused. An unverifiable
 * probe cannot make a loaded user unit whose artifacts this account owns a
 * competing manager; a proven system owner and an unloaded or foreign user unit
 * still refuse with the original error.
 */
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
    await assertNoSystemGatewayOwnership(env, timeoutMs);
  } catch (error) {
    await admitUserUnitActivationPastUnverifiableOwnership(env, error, timeoutMs);
  }
}

async function readSystemdGatewayCommand(
  env: GatewayServiceEnv,
  target: SystemdServiceReadTarget,
  options?: SystemdDiscoveryOptions,
): Promise<(GatewayServiceCommandConfig & { environment: GatewayServiceEnv }) | null> {
  let command: GatewayServiceCommandConfig | null;
  const { onAccountMismatch, ...readOptions } = options ?? {};
  try {
    command = await readSystemdServiceExecStart(env, {
      ...readOptions,
      systemdReadTarget: target,
      requireEffective: true,
    });
  } catch (error) {
    if (findServiceOwnershipRefusal(error)?.reason === "systemd-account-refused") {
      const mismatch = findSystemdServiceAccountMismatch(error);
      if (mismatch) {
        onAccountMismatch?.(mismatch);
      }
      return null;
    }
    throw error;
  }
  if (!command) {
    return null;
  }
  // Resolve selectors in the service's environment and cwd, never the inspecting CLI's.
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
    throw new Error("Systemd Gateway profile could not be inspected. Set OPENCLAW_SYSTEMD_UNIT.");
  }
  if (profile.profile) {
    applyCliProfileEnv({ profile: profile.profile, env: serviceEnv, homedir: accountHome });
  }
  const programArguments = runtime ? profile.argv : [executable, ...profile.argv.slice(2)];
  const entrypointIndex = resolveServiceEntrypointIndex(programArguments);
  if (entrypointIndex !== undefined && programArguments[entrypointIndex + 1] === "node") {
    return null;
  }
  return { ...command, programArguments, environment: serviceEnv };
}

async function inspectSystemdGatewayCommandLayout(
  command: GatewayServiceCommandConfig,
): Promise<string> {
  const executable = command.programArguments[0] ?? "";
  const runtime = isNodeRuntime(executable) || isBunRuntime(executable);
  const entrypointIndex = resolveServiceEntrypointIndex(command.programArguments);
  const layout = await summarizeGatewayServiceLayout(command);
  if (!layout?.packageRoot || (!runtime && entrypointIndex !== 0)) {
    throw new Error("Systemd Gateway launcher identity is unknown. Set OPENCLAW_SYSTEMD_UNIT.");
  }
  if (!command.sourcePath) {
    throw new Error(
      "Systemd Gateway definition could not be inspected. Set OPENCLAW_SYSTEMD_UNIT.",
    );
  }
  return command.sourcePath;
}

async function systemdInstallationIdentity(env: GatewayServiceEnv): Promise<string> {
  const profile = env.OPENCLAW_PROFILE?.trim();
  if (profile && !isValidProfileName(profile)) {
    throw new Error("Systemd Gateway profile could not be inspected.");
  }
  const home = () => os.userInfo().homedir;
  const paths = await Promise.all(
    [
      resolveRequiredHomeDir(env, home),
      resolveStateDir(env, home),
      resolveConfigPathCandidate(env, home),
    ].map(async (pathname) => {
      try {
        return await fs.realpath(pathname);
      } catch (error) {
        if (!hasErrnoCode(error, "ENOENT")) {
          throw error;
        }
        return path.resolve(pathname);
      }
    }),
  );
  return JSON.stringify([normalizeProfileName(profile), ...paths]);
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
  const assertCurrent = () => {
    runServiceInspectionGuard(assertInspectionCurrent);
    if (deadline !== undefined && now() >= deadline) {
      throw new SystemdInspectionTimeout("user/system installation comparison");
    }
  };
  assertCurrent();
  const selected = await systemdInstallationIdentity(env);
  assertCurrent();
  let port: number | null | undefined;
  for (const target of [system, user]) {
    assertCurrent();
    const remaining = deadline === undefined ? undefined : deadline - now();
    if (remaining !== undefined && remaining <= 0) {
      throw new SystemdInspectionTimeout(
        `installation comparison for ${target.scope} ${target.unitName}`,
      );
    }
    // Duplicate proof cannot transfer one manager's LoadUnit grant to its peer.
    const command = await readSystemdGatewayCommand(env, target, {
      requireLoaded: true,
      timeoutMs: remaining,
    });
    assertCurrent();
    if (!command) {
      return false;
    }
    const identity = await systemdInstallationIdentity(command.environment);
    assertCurrent();
    if (identity !== selected) {
      return false;
    }
    await inspectSystemdGatewayCommandLayout(command);
    assertCurrent();
    const commandPort = systemdGatewayCommandPort(command);
    // An explicit port and an unspecified config port are not proven equivalent.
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
  const timeoutMs = options?.timeoutMs ?? 5000;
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
    const remaining = Math.min(timeoutMs, deadline - now());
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
    (!marked && classifyOpenClawArgv(invocation.args, { command: "gateway" }).kind !== "openclaw")
  ) {
    if (
      marked ||
      classifyOpenClawArgv(localArguments, { command: "gateway" }).kind === "openclaw"
    ) {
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
  const allowCustom =
    discoverCustom &&
    !env.OPENCLAW_SYSTEMD_UNIT?.trim() &&
    !isNamedProfile(env) &&
    isDefaultInstallIdentity(env);
  const custom = new Map<string, SystemdServiceReadTarget>();

  const { findSystemGatewayServices } = await import("./inspect.js");
  const services = await findSystemGatewayServices();
  for (const svc of services) {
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
      if (
        systemdUnitMatchesIdentity(
          svc.label,
          allowedNames,
          Boolean(env.OPENCLAW_SYSTEMD_UNIT?.trim()),
        )
      ) {
        if (
          !env.OPENCLAW_SYSTEMD_UNIT?.trim() &&
          systemdUnitMatchesIdentity(svc.label, legacyNames, false)
        ) {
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
    if (
      !command ||
      isNamedProfile(command.environment) ||
      !isDefaultInstallIdentity(command.environment)
    ) {
      continue;
    }
    const sourcePath = await inspectSystemdGatewayCommandLayout(command);
    if (found) {
      throw new Error(
        "Multiple systemd Gateway units use this installation. Set OPENCLAW_SYSTEMD_UNIT.",
      );
    }
    found = { ...target, unitPath: sourcePath };
  }
  return found;
}

export async function findSystemdGatewayScope(
  env: GatewayServiceEnv,
  scope: "user" | "system",
  options?: SystemdDiscoveryOptions,
  discoverCustom = true,
): Promise<SystemdServiceReadTarget | null> {
  const candidates = resolveInstalledSystemdServiceNameCandidates(env);
  const names = scope === "system" ? systemdInstalledNameProbes(candidates) : candidates;
  const directories = scope === "system" ? DEFAULT_SYSTEMD_SYSTEM_UNIT_DIRS : [undefined];
  for (const name of names) {
    const unitName = `${name}.service`;
    for (const dir of directories) {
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
      // A legacy Gateway for profile node-<x> shares its name with profile <x>'s node.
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
  // System-scope installs may use a non-canonical unit name for the default
  // profile; fall back to a marker-owned lookup. Profile-scoped installs only
  // accept units that match their candidate names (never an unrelated agent).
  return await findMarkerOwnedSystemSystemdUnit(env, options, discoverCustom);
}

/** Keep matching user/system units visible so Doctor can diagnose dueling managers. */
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
      const user = await findSystemdGatewayScope(env, "user", options);
      // With a user unit present, only this profile's known system aliases compete.
      const system = await findSystemdGatewayScope(env, "system", options, !user);
      if (user) {
        if (system && (await systemdUnitsShareInstallation(env, user, system, options, deadline))) {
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

/** Lifecycle stays user-first; Doctor separately resolves matching dueling units. */
export async function findInstalledSystemdGatewayScope(
  env: GatewayServiceEnv,
  options?: SystemdDiscoveryOptions,
): Promise<SystemdServiceReadTarget | null> {
  return await withServiceInspectionBudget<Promise<SystemdServiceReadTarget | null>>(async () => {
    const user = await findSystemdGatewayScope(env, "user");
    if (user) {
      return user;
    }
    return await findSystemdGatewayScope(env, "system", options, true);
  });
}

/** Doctor may remove a duplicate only when the system unit runs now and survives reboot. */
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
  // `is-enabled` also exits 0 for enabled-runtime, alias, static, indirect,
  // generated, and transient (systemctl(1) Table 3). Only a plain `enabled`
  // symlink survives a reboot, so anything else must not authorize deleting
  // the user unit.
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
  // Deliberately no copy-paste removal command: this formatter has no ownership
  // evidence, and blindly deleting the user unit can remove the only working
  // gateway. Guided Doctor decides that behind the active+enabled probe.
  return (
    `detected BOTH a user-scope (${user.unitPath}) and a system-scope (${system.unitPath}) ` +
    `gateway unit bound to port ${port}; they will SIGTERM each other in a restart loop. ` +
    `Run \`openclaw doctor\` interactively to inspect both scopes and review supported cleanup.`
  );
}
