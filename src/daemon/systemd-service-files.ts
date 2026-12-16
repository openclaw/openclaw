import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { sameFileIdentity } from "@openclaw/fs-safe/advanced";
import { isStringArray } from "@openclaw/normalization-core/record-coerce";
import { hasErrnoCode } from "../infra/errno.js";
import { hasCommandProcessCleanupError } from "../process/exec-result.js";
import {
  resolveGatewaySystemdServiceName,
  resolveGatewaySystemdServiceNameCandidates,
} from "./constants.js";
import { normalizeWindowsPathSeparators } from "./output.js";
import { resolveDaemonHomeDir } from "./paths.js";
import {
  getServiceInspectionClock,
  withServiceInspectionBudget,
} from "./service-inspection-budget.js";
import {
  ServiceDefinitionInspectionError,
  ServiceStartRefusalError,
  ServiceOwnershipRefusalError,
  SystemdInspectionTimeout,
  findServiceOwnershipRefusal,
} from "./service-inspection-error.js";
import { resolveSystemdServiceStartRefusal } from "./service-runtime.js";
import type {
  GatewayServiceCommandConfig,
  GatewayServiceCommandSnapshot,
  GatewayServiceEnv,
  GatewayServiceManagedOverrides,
  GatewayServiceReadOptions,
  SystemdServiceReadTarget,
} from "./service-types.js";
import { systemdUnitCallArgs } from "./systemd-bus-query.js";
import { createSystemdCommandQuery } from "./systemd-command-query.js";
import { readSystemdDropInOverrides } from "./systemd-drop-in-overrides.js";
import {
  buildSystemdCommandSnapshot,
  expandSystemdSpecifier,
  parseSystemdEnvironmentFileSpec,
  type SystemdEnvironmentFileSpec,
} from "./systemd-environment-files.js";
import { assertSystemdServiceAccount } from "./systemd-service-identity.js";
import {
  SYSTEMD_FILESYSTEM_MAPPINGS,
  canResolveSystemdStateFromHost,
  readSystemdAccountHome,
  usesHostFilesystem,
} from "./systemd-state-identity.js";
import {
  parseSystemdEnvAssignments,
  parseSystemdExecStart,
  splitSystemdLogicalLines,
  splitSystemdEnvironmentWords,
} from "./systemd-unit.js";

const SYSTEMD_GATEWAY_DOTENV_FILENAME = "gateway.systemd.env";
const SYSTEMD_NODE_DOTENV_FILENAME = "node.systemd.env";

export function resolveSystemdUnitPathForName(env: GatewayServiceEnv, name: string): string {
  const home = normalizeWindowsPathSeparators(resolveDaemonHomeDir(env));
  const configHome =
    env.XDG_CONFIG_HOME && path.posix.isAbsolute(env.XDG_CONFIG_HOME)
      ? env.XDG_CONFIG_HOME
      : path.posix.join(home, ".config");
  return path.posix.join(configHome, "systemd", "user", `${name}.service`);
}

export function resolveSystemdServiceName(env: GatewayServiceEnv): string {
  const override = env.OPENCLAW_SYSTEMD_UNIT?.trim();
  if (override) {
    return override.endsWith(".service") ? override.slice(0, -".service".length) : override;
  }
  return resolveGatewaySystemdServiceName(env.OPENCLAW_PROFILE);
}

export function resolveInstalledSystemdServiceNameCandidates(env: GatewayServiceEnv): string[] {
  const override = env.OPENCLAW_SYSTEMD_UNIT?.trim();
  if (override) {
    return [override.endsWith(".service") ? override.slice(0, -".service".length) : override];
  }
  return resolveGatewaySystemdServiceNameCandidates(env.OPENCLAW_PROFILE);
}

export function resolveSystemdUnitPath(env: GatewayServiceEnv): string {
  return resolveSystemdUnitPathForName(env, resolveSystemdServiceName(env));
}

const UNKNOWN_SYSTEMD_OVERRIDES = {
  launcher: "command",
  environment: true,
} satisfies GatewayServiceManagedOverrides;

async function isSameRegularFileDirectoryAlias(
  candidate: string,
  target: string,
  checkDeadline?: () => void,
): Promise<boolean> {
  if (candidate === target) {
    return true;
  }
  if (path.posix.basename(candidate) !== path.posix.basename(target)) {
    return false;
  }
  checkDeadline?.();
  try {
    const [candidateStat, targetStat] = await Promise.all([
      fs.lstat(candidate, { bigint: true }),
      fs.lstat(target, { bigint: true }),
    ]);
    if (
      !candidateStat.isFile() ||
      !targetStat.isFile() ||
      !sameFileIdentity(candidateStat, targetStat)
    ) {
      return false;
    }
    checkDeadline?.();
    const [candidateDir, targetDir] = await Promise.all([
      fs.realpath(path.posix.dirname(candidate)),
      fs.realpath(path.posix.dirname(target)),
    ]);
    return candidateDir === targetDir;
  } catch {
    return false;
  }
}

type SystemdCommandOptions = GatewayServiceReadOptions & { requireHostLauncher?: boolean };

async function readSystemdManagerCommand(
  env: GatewayServiceEnv,
  localDefinition: GatewayServiceCommandSnapshot | null,
  managedUnsetEnvironment: string[],
  opts?: SystemdCommandOptions,
  locationOnly = false,
  expectedServiceAccount?: string,
): Promise<GatewayServiceCommandConfig | null | "not-loaded"> {
  const manager = "org.freedesktop.systemd1";
  const target = opts?.systemdReadTarget;
  const unitName = target?.unitName ?? `${resolveSystemdServiceName(env)}.service`;
  const systemScope = target?.scope === "system";
  const unavailable = () => new Error("Effective systemd service command could not be inspected.");
  const inspection = opts?.requireLoaded ? opts.loadForInspection : undefined;
  opts?.checkDeadline?.();
  const { query, binding, destination, close } = await createSystemdCommandQuery(
    env,
    unitName,
    opts,
    unavailable,
  );
  let effectiveExecutable: string | undefined;
  try {
    const assertAbsentWithoutLoading = async (): Promise<null> => {
      const fileState = await query(
        systemdUnitCallArgs(destination, unitName, "GetUnitFileState"),
        ["s"],
      );
      const value = fileState?.[0];
      const refusal = resolveSystemdServiceStartRefusal({
        unit: unitName,
        scope: target?.scope,
        unitFileState: Array.isArray(value) && typeof value[0] === "string" ? value[0] : undefined,
      });
      if (refusal) {
        throw new ServiceStartRefusalError(refusal);
      }
      if (fileState !== null || localDefinition) {
        throw unavailable();
      }
      return null;
    };
    const loaded = await query(
      systemdUnitCallArgs(
        destination,
        unitName,
        opts?.requireLoaded && !inspection ? "GetUnit" : "LoadUnit",
      ),
      ["o"],
    );
    if (!loaded) {
      if (locationOnly && opts?.requireLoaded) {
        await binding?.verify();
        return "not-loaded";
      }
      return opts?.requireLoaded ? await assertAbsentWithoutLoading() : null;
    }
    const loadedUnit = loaded[0];
    const unitPath = Array.isArray(loadedUnit) && loadedUnit.length === 1 ? loadedUnit[0] : null;
    if (typeof unitPath !== "string" || !unitPath) {
      throw unavailable();
    }
    const readProperties = (scope: "Unit" | "Service", names: string[], signatures: string[]) =>
      query(["get-property", destination, unitPath, `${manager}.${scope}`, ...names], signatures);
    const unitProperties = await readProperties(
      "Unit",
      [
        "FragmentPath",
        "DropInPaths",
        "NeedDaemonReload",
        "LoadState",
        "UnitFileState",
        "ActiveState",
        "CanStart",
        "RefuseManualStart",
      ],
      ["s", "as", "b", "s", "s", "s", "b", "b"],
    );
    const [
      sourcePath,
      dropInPaths,
      reloadPending,
      loadState,
      unitFileState,
      activeState,
      canStart,
      refuseManualStart,
    ] = unitProperties ?? [];
    const startRefusal = resolveSystemdServiceStartRefusal({
      unit: unitName,
      scope: target?.scope,
      loadState: typeof loadState === "string" ? loadState : undefined,
      unitFileState: typeof unitFileState === "string" ? unitFileState : undefined,
      activeState: typeof activeState === "string" ? activeState : undefined,
      canStart: typeof canStart === "boolean" ? canStart : undefined,
      refuseManualStart: refuseManualStart === true,
    });
    if (startRefusal && loadState === "masked") {
      throw new ServiceStartRefusalError(startRefusal);
    }
    if (loadState === "not-found") {
      return opts?.requireLoaded ? await assertAbsentWithoutLoading() : null;
    }
    if (
      loadState !== "loaded" ||
      typeof sourcePath !== "string" ||
      !sourcePath ||
      !isStringArray(dropInPaths) ||
      dropInPaths.some((pathname) => !pathname) ||
      typeof reloadPending !== "boolean"
    ) {
      if (startRefusal) {
        throw new ServiceStartRefusalError(startRefusal);
      }
      throw unavailable();
    }
    const properties = await readProperties(
      "Service",
      [
        "ExecStart",
        "WorkingDirectory",
        ...(locationOnly ? [] : ["Environment", "EnvironmentFiles", "UnsetEnvironment"]),
        ...(systemScope && !locationOnly ? ["User"] : []),
        ...(opts?.requireHostLauncher ? Object.keys(SYSTEMD_FILESYSTEM_MAPPINGS) : []),
      ],
      [
        "a(sasbttttuii)",
        "s",
        ...(locationOnly ? [] : ["as", "a(sb)", "as"]),
        ...(systemScope && !locationOnly ? ["s"] : []),
        ...(opts?.requireHostLauncher ? Object.values(SYSTEMD_FILESYSTEM_MAPPINGS) : []),
      ],
    );
    const [executions, workingDirectory, ...details] = properties ?? [];
    opts?.checkDeadline?.();
    const [assignments, fileSpecs, unset, user] = locationOnly ? [[], [], [], details[0]] : details;
    const execution = Array.isArray(executions) && executions.length === 1 ? executions[0] : null;
    const programArguments = Array.isArray(execution) ? execution[1] : null;
    if (
      (opts?.requireHostLauncher && !usesHostFilesystem(details.slice(systemScope ? 4 : 3))) ||
      !Array.isArray(execution) ||
      execution.length !== 10 ||
      typeof execution[0] !== "string" ||
      execution[0].length === 0 ||
      typeof execution[2] !== "boolean" ||
      !execution
        .slice(3, 7)
        .every((value) => typeof value === "bigint" || Number.isInteger(value)) ||
      !execution.slice(7).every(Number.isInteger) ||
      !isStringArray(programArguments) ||
      programArguments.length === 0 ||
      typeof workingDirectory !== "string" ||
      !isStringArray(assignments) ||
      !Array.isArray(fileSpecs) ||
      !fileSpecs.every(
        (spec): spec is [string, boolean] =>
          Array.isArray(spec) &&
          spec.length === 2 &&
          typeof spec[0] === "string" &&
          path.posix.isAbsolute(spec[0]) &&
          typeof spec[1] === "boolean",
      ) ||
      !isStringArray(unset) ||
      unset.some((assignment) => !assignment || assignment.startsWith("="))
    ) {
      if (startRefusal) {
        throw new ServiceStartRefusalError(startRefusal);
      }
      throw unavailable();
    }
    const inlineEnvironment: Record<string, string> = {};
    for (const assignment of assignments) {
      const separator = assignment.indexOf("=");
      if (separator <= 0) {
        throw unavailable();
      }
      inlineEnvironment[assignment.slice(0, separator)] = assignment.slice(separator + 1);
    }
    if (systemScope && !locationOnly && typeof user !== "string") {
      throw unavailable();
    }
    if (expectedServiceAccount !== undefined && user !== expectedServiceAccount) {
      throw new ServiceOwnershipRefusalError("systemd-account-refused");
    }
    const account =
      systemScope &&
      !locationOnly &&
      typeof user === "string" &&
      expectedServiceAccount === undefined
        ? opts?.requireEffective
          ? assertSystemdServiceAccount(user, () => ({
              unitName,
              unitPath: sourcePath,
              serviceUser: user,
              programArguments,
              workingDirectory: workingDirectory.replace(/^!/, ""),
            }))
          : os.userInfo()
        : undefined;
    const sameAccount =
      account &&
      (user === account.username ||
        user === String(account.uid) ||
        (user === "" && account.uid === 0));
    const foreignServiceAccount =
      account && !sameAccount && account.uid !== 0 && typeof user === "string"
        ? user || "root"
        : undefined;

    await binding?.verify();
    const expectedUnitPath = systemScope
      ? undefined
      : (target?.unitPath ?? resolveSystemdUnitPath(env));
    const effectiveSourcePath =
      expectedUnitPath &&
      (await isSameRegularFileDirectoryAlias(sourcePath, expectedUnitPath, opts?.checkDeadline))
        ? expectedUnitPath
        : sourcePath;
    if (locationOnly) {
      return {
        programArguments,
        workingDirectory: workingDirectory.replace(/^!/, ""),
        sourcePath: effectiveSourcePath,
      };
    }
    const effectiveDropInPaths =
      effectiveSourcePath === expectedUnitPath && sourcePath !== expectedUnitPath
        ? await Promise.all(
            dropInPaths.map(async (dropInPath) => {
              const candidate = path.posix.join(
                `${expectedUnitPath}.d`,
                path.posix.basename(dropInPath),
              );
              return (await isSameRegularFileDirectoryAlias(
                dropInPath,
                candidate,
                opts?.checkDeadline,
              ))
                ? candidate
                : dropInPath;
            }),
          )
        : dropInPaths;
    const managedDefinition = effectiveSourcePath === expectedUnitPath ? localDefinition : null;
    const managedOverrides =
      !reloadPending && managedDefinition
        ? await readSystemdDropInOverrides(
            effectiveDropInPaths,
            managedUnsetEnvironment,
            env,
            fileSpecs,
            opts?.checkDeadline,
          ).catch(() => UNKNOWN_SYSTEMD_OVERRIDES)
        : UNKNOWN_SYSTEMD_OVERRIDES;
    const snapshot = await buildSystemdCommandSnapshot({
      programArguments,
      workingDirectory: workingDirectory.replace(/^!/, ""),
      inlineEnvironment,
      environmentFileSpecs: fileSpecs,
      checkDeadline: opts?.checkDeadline,
      unsetEnvironment: unset,
      failOnUnavailable: opts?.requireEffective,
    });
    const remaining = opts?.checkDeadline?.();
    if (
      systemScope &&
      typeof user === "string" &&
      !Object.hasOwn(snapshot.environment ?? {}, "HOME")
    ) {
      const home = sameAccount ? account.homedir : await readSystemdAccountHome(user, remaining);
      if (
        !home ||
        unset.some((assignment) => assignment === "HOME" || assignment === `HOME=${home}`)
      ) {
        snapshot.stateIdentityUnverified = true;
      } else {
        snapshot.environment = { ...snapshot.environment, HOME: home };
      }
    }
    if (systemScope && opts?.inspectStateIdentity && !snapshot.stateIdentityUnverified) {
      snapshot.stateIdentityUnverified =
        !(await canResolveSystemdStateFromHost(query, destination, unitPath)) || undefined;
    }
    effectiveExecutable = execution[0];
    return {
      ...snapshot,
      ...(managedDefinition && managedOverrides ? { managedDefinition, managedOverrides } : {}),
      sourcePath: effectiveSourcePath,
      definitionPaths: [effectiveSourcePath, ...effectiveDropInPaths],
      ...(reloadPending ? { reloadPending: true } : {}),
      ...(foreignServiceAccount !== undefined ? { foreignServiceAccount } : {}),
    };
  } finally {
    await close();
    if (effectiveExecutable) {
      opts?.onEffectiveExecutable?.(effectiveExecutable);
    }
  }
}

export async function readSystemdServiceExecStart(
  env: GatewayServiceEnv,
  options?: SystemdCommandOptions,
): Promise<GatewayServiceCommandConfig | null> {
  const command = await withServiceInspectionBudget(() => readSystemdServiceCommand(env, options));
  if (command === "not-loaded") {
    throw new Error("Full service inspection cannot use a location-only observation.");
  }
  return command;
}

export async function readSystemdServiceExecStartAsRoot(
  env: GatewayServiceEnv,
  target: SystemdServiceReadTarget,
  expectedServiceAccount: string,
  loadForInspection?: GatewayServiceReadOptions["loadForInspection"],
): Promise<GatewayServiceCommandConfig | null> {
  if (
    process.geteuid?.() !== 0 ||
    target.scope !== "system" ||
    !expectedServiceAccount ||
    expectedServiceAccount === "root" ||
    expectedServiceAccount === "0"
  ) {
    throw new ServiceOwnershipRefusalError("systemd-account-refused");
  }
  const command = await withServiceInspectionBudget(() =>
    readSystemdServiceCommand(
      env,
      { systemdReadTarget: target, requireEffective: true, requireLoaded: true, loadForInspection },
      false,
      expectedServiceAccount,
    ),
  );
  if (command === "not-loaded") {
    throw new Error("Full service inspection cannot use a location-only observation.");
  }
  return command;
}

export async function readSystemdServiceCommandLocation(
  env: GatewayServiceEnv,
  systemdReadTarget?: GatewayServiceReadOptions["systemdReadTarget"],
  inspectionTimeoutMs = 5000,
  requireLoaded = true,
): Promise<
  | { kind: "not-loaded" }
  | {
      kind: "command";
      command: Pick<
        GatewayServiceCommandConfig,
        "programArguments" | "workingDirectory" | "sourcePath"
      >;
    }
> {
  return await withServiceInspectionBudget(async (inspectionBudget) => {
    const deadline = inspectionBudget.now() + inspectionTimeoutMs;
    const target =
      systemdReadTarget ??
      (await (
        await import("./systemd-scope.js")
      ).findInstalledSystemdGatewayScope(env, {
        requireLoaded,
        timeoutMs: inspectionTimeoutMs,
      })) ??
      undefined;
    const read = (systemdReadBinding?: GatewayServiceReadOptions["systemdReadBinding"]) => {
      const timeoutMs = deadline - inspectionBudget.now();
      if (timeoutMs <= 0) {
        throw new Error("Service location inspection deadline expired.");
      }
      return readSystemdServiceCommand(
        env,
        {
          requireEffective: true,
          requireLoaded,
          systemdReadTarget: target,
          systemdReadBinding,
          timeoutMs,
        },
        true,
      );
    };
    let command: Awaited<ReturnType<typeof read>>;
    if (target?.scope === "system" || !requireLoaded) {
      command = await read();
    } else {
      const [{ withSystemdServiceReadBinding }, { admitSystemdServiceReadBinding }] =
        await Promise.all([import("./service-operation-lock.js"), import("./systemd-peer.js")]);
      command = await withSystemdServiceReadBinding(
        env,
        () => admitSystemdServiceReadBinding(env, deadline, target?.unitName),
        read,
        deadline,
      );
    }
    return command === "not-loaded" || command === null
      ? { kind: "not-loaded" as const }
      : { kind: "command" as const, command };
  });
}

async function readSystemdServiceCommand(
  env: GatewayServiceEnv,
  initialOptions?: SystemdCommandOptions,
  locationOnly = false,
  expectedServiceAccount?: string,
): Promise<GatewayServiceCommandConfig | null | "not-loaded"> {
  let options = initialOptions;
  try {
    const timeoutMs = options?.timeoutMs;
    if (timeoutMs && Number.isFinite(timeoutMs) && timeoutMs > 0) {
      const now = getServiceInspectionClock();
      const deadline = now() + timeoutMs;
      const checkDeadline = options?.checkDeadline;
      options = {
        ...options,
        checkDeadline: () => {
          const remaining = deadline - now();
          if (remaining <= 0) {
            throw new SystemdInspectionTimeout("service command");
          }
          return Math.min(remaining, checkDeadline?.() ?? remaining);
        },
      };
    }
    let target = options?.systemdReadTarget;
    if (!target) {
      const scope = await import("./systemd-scope.js");
      target = (await scope.findInstalledSystemdGatewayScope(env, options)) ?? undefined;
      if (
        !target &&
        options?.checkDeadline &&
        (await scope.areSystemdServicePathsAbsent(env, options.checkDeadline))
      ) {
        options.onCommandInspection?.({ kind: "absent" });
        return null;
      }
    }
    const opts = target ? { ...options, systemdReadTarget: target } : options;
    opts?.checkDeadline?.();
    const unitPath = target?.unitPath ?? resolveSystemdUnitPath(env);
    const content =
      locationOnly || !target
        ? null
        : await fs.readFile(unitPath, "utf8").catch((error: unknown) => {
            if (!hasErrnoCode(error, "ENOENT")) {
              throw new ServiceDefinitionInspectionError(unitPath);
            }
            return null;
          });
    if (target?.scope === "system") {
      const command = await readSystemdManagerCommand(
        env,
        content === null ? null : { programArguments: [] },
        [],
        opts,
        locationOnly,
        expectedServiceAccount,
      );
      opts?.onCommandInspection?.(
        command || content !== null
          ? { kind: "present", systemdReadTarget: target }
          : { kind: "absent" },
      );
      return command;
    }
    let execStart = "";
    let workingDirectory = "";
    let inlineEnvironment: Record<string, string> = {};
    const environmentFileSpecs: SystemdEnvironmentFileSpec[] = [];
    const unsetEnvironment: string[] = [];
    let section = "";
    for (const rawLine of splitSystemdLogicalLines(content ?? "")) {
      const line = rawLine.trim();
      const separator = line.indexOf("=");
      if (line.startsWith("[")) {
        section = line;
      }
      if (separator < 0 || line.startsWith("#") || section !== "[Service]") {
        continue;
      }
      const directive = line.slice(0, separator).trim();
      const value = line.slice(separator + 1).trim();
      if (directive === "ExecStart") {
        execStart = value;
      } else if (directive === "WorkingDirectory") {
        const expanded = expandSystemdSpecifier(value.replace(/^-/, ""), env);
        workingDirectory = expanded.endsWith("/.") ? expanded.slice(0, -2) || "/" : expanded;
      } else if (directive === "Environment") {
        if (!value) {
          inlineEnvironment = {};
        }
        for (const parsed of parseSystemdEnvAssignments(value)) {
          inlineEnvironment[parsed.key] = expandSystemdSpecifier(parsed.value, env);
        }
      } else if (directive === "EnvironmentFile" || directive === "UnsetEnvironment") {
        const file = directive === "EnvironmentFile";
        const entries = file ? environmentFileSpecs : unsetEnvironment;
        if (!value) {
          entries.length = 0;
        } else if (file) {
          const spec = parseSystemdEnvironmentFileSpec(value, env);
          if (spec) {
            environmentFileSpecs.push(spec);
          }
        } else {
          unsetEnvironment.push(...splitSystemdEnvironmentWords(value));
        }
      }
    }
    const programArguments = parseSystemdExecStart(execStart).map((argument) =>
      expandSystemdSpecifier(argument, env),
    );
    const managedDefinition = locationOnly
      ? { programArguments, workingDirectory }
      : await buildSystemdCommandSnapshot({
          programArguments,
          workingDirectory,
          inlineEnvironment,
          environmentFileSpecs,
          checkDeadline: opts?.checkDeadline,
          unsetEnvironment,
        });
    const localDefinition = content === null ? null : managedDefinition;
    const manager = await readSystemdManagerCommand(
      env,
      localDefinition,
      unsetEnvironment,
      opts,
      locationOnly,
    )
      .then((command) => {
        opts?.onCommandInspection?.({ kind: command || localDefinition ? "present" : "absent" });
        return command;
      })
      .catch((error: unknown) => {
        if (
          opts?.requireEffective ||
          findServiceOwnershipRefusal(error) ||
          hasCommandProcessCleanupError(error)
        ) {
          throw error;
        }
        opts?.onCommandInspection?.({ kind: "unavailable", error });
        return null;
      });
    if (manager || opts?.requireEffective || !managedDefinition.programArguments.length) {
      return manager;
    }
    return {
      ...managedDefinition,
      managedDefinition,
      managedOverrides: UNKNOWN_SYSTEMD_OVERRIDES,
      sourcePath: unitPath,
    };
  } catch (error) {
    options?.onCommandInspection?.({ kind: "unavailable", error });
    if (
      options?.requireEffective ||
      findServiceOwnershipRefusal(error) ||
      hasCommandProcessCleanupError(error)
    ) {
      throw error;
    }
    return null;
  }
}

export function resolveSystemdEnvironmentFilePath(params: {
  stateDir: string;
  environment?: GatewayServiceEnv;
}): string {
  const serviceKind = params.environment?.OPENCLAW_SERVICE_KIND?.trim();
  const filename =
    serviceKind === "node" ? SYSTEMD_NODE_DOTENV_FILENAME : SYSTEMD_GATEWAY_DOTENV_FILENAME;
  return path.join(params.stateDir, filename);
}

export function resolveLegacyNodeSystemdEnvironmentFilePath(params: {
  stateDir: string;
  environment?: GatewayServiceEnv;
}): string | null {
  if (params.environment?.OPENCLAW_SERVICE_KIND?.trim() !== "node") {
    return null;
  }
  return path.join(params.stateDir, SYSTEMD_GATEWAY_DOTENV_FILENAME);
}

export function isNodeSystemdEnvironment(env: GatewayServiceEnv): boolean {
  return env.OPENCLAW_SERVICE_KIND?.trim() === "node";
}
