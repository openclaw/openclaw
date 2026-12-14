import fs from "node:fs/promises";
import path from "node:path";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { hasNodeStartupHooks, parseNodeOptionsEnvVar } from "../../node-runtime-env.mjs";
import { parseCliContainerArgs } from "../cli/container-target.js";
import {
  resolveConfigPathCandidate,
  resolveLegacyStateDirs,
  resolveNewStateDir,
  resolveStateDir,
} from "../config/paths.js";
import {
  getCommandPositionalsWithRootOptions,
  getRootOptionAwareCommandPath,
} from "../infra/cli-root-options.js";
import {
  isEnvAssignmentToken,
  parseEnvInvocationPrelude,
  resolveCarrierCommandArgv,
} from "../infra/command-carriers.js";
import { hasErrnoCode } from "../infra/errno.js";
import { normalizeExecutableToken } from "../infra/exec-wrapper-tokens.js";
import { classifyOpenClawArgv, readProcessPackageIdentity } from "../infra/gateway-process-argv.js";
import { GIT_RELEASE_LAUNCHER } from "../infra/git-release-paths.js";
import { resolveRequiredHomeDir, withUserPathBaseDirectory } from "../infra/home-dir.js";
import {
  POSIX_INLINE_COMMAND_FLAGS,
  resolveInlineCommandMatch,
} from "../infra/shell-inline-command.js";
import { POSIX_SHELL_WRAPPERS } from "../infra/shell-wrapper-resolution.js";
import { ABSOLUTE_DEADLINE_EXPIRED, awaitWithinDeadline } from "../utils/absolute-deadline.js";
import { splitShellArgs } from "../utils/shell-argv.js";
import { parseCmdSetAssignment } from "./cmd-set.js";
import {
  GATEWAY_SERVICE_KIND,
  GATEWAY_SERVICE_MARKER,
  resolveGatewayWindowsTaskName,
} from "./constants.js";
import { resolveGeneratedEnvWrapperLayout } from "./launchd-plist.js";
import { isBunRuntime, resolveRuntimeScriptPosition } from "./runtime-binary.js";
import { resolveServiceCommandProfile, type ServiceCommandProfile } from "./service-env-merge.js";
import type { GatewayServiceEnv } from "./service-types.js";
import { expandSystemdSpecifier } from "./systemd-environment-files.js";
import { isSystemdHostStateDirectiveSafe } from "./systemd-state-identity.js";
import {
  parseSystemdExecStart,
  parseSystemdInlineEnvironment,
  splitSystemdLogicalLines,
} from "./systemd-unit.js";

export const EXTRA_MARKERS = ["openclaw", "clawdbot"] as const;

export type Marker = (typeof EXTRA_MARKERS)[number];

type SystemdExecution = { path: string; programArguments: readonly string[] };

function hasUnresolvedProfileCarrier(args: string[]): boolean {
  const executable = normalizeExecutableToken(args[0] ?? "");
  const environment = parseEnvInvocationPrelude(args);
  return (
    executable === "sudo" ||
    executable === "doas" ||
    args.some(
      (arg) =>
        isEnvAssignmentToken(arg) &&
        /^(?:HOME|USERPROFILE|(?:OPENCLAW|CLAWDBOT)_(?:HOME|PROFILE|STATE_DIR|CONFIG_PATH)|NODE_OPTIONS)=/.test(
          arg,
        ),
    ) ||
    (executable === "env" && (!environment || environment.usesModifiers))
  );
}

function unwrapGatewayCommandCarriers(args: string[], strict: boolean): string[] | null {
  let command = args;
  while (command.length > 0) {
    if (strict && hasUnresolvedProfileCarrier(command)) {
      return null;
    }
    const carried = resolveCarrierCommandArgv(command);
    if (!carried) {
      return command;
    }
    command = carried;
    if (!strict) {
      break;
    }
  }
  return command;
}

function resolveGatewayCommandArgv(programArguments: string[], strict = false): string[] | null {
  let args = unwrapGatewayCommandCarriers(programArguments, strict);
  if (!args) {
    return null;
  }
  if (POSIX_SHELL_WRAPPERS.has(path.posix.basename(args[0] ?? "").toLowerCase())) {
    if (strict) {
      return null;
    }
    const { command } = resolveInlineCommandMatch(args, POSIX_INLINE_COMMAND_FLAGS, {
      allowCombinedC: true,
    });
    const inner = command ? splitShellArgs(command) : null;
    if (!inner) {
      return null;
    }
    while (inner.length > 0 && isEnvAssignmentToken(inner[0]!)) {
      inner.shift();
    }
    args = unwrapGatewayCommandCarriers(inner, strict);
    if (!args) {
      return null;
    }
  }
  return unwrapGatewayCommandCarriers(args, strict);
}

function classifyGatewayCommand(programArguments: string[]): "run" | "maintenance" | "unknown" {
  const args = resolveGatewayCommandArgv(programArguments);
  if (!args) {
    return "unknown";
  }
  const { position } = resolveRuntimeScriptPosition(args);
  if (typeof position !== "number" && position.kind !== "not-runtime") {
    return "unknown";
  }
  const entryIndex = typeof position === "number" ? position : 0;
  const argv = ["node", ...args.slice(entryIndex)];
  if (getRootOptionAwareCommandPath(argv, 1)[0] !== "gateway") {
    return "unknown";
  }
  const subcommand = getCommandPositionalsWithRootOptions(argv, {
    commandPath: ["gateway"],
    maxPositionals: 1,
    mode: "command-path",
  })?.[0];
  if (subcommand === undefined || subcommand === "run") {
    return "run";
  }
  const identity = classifyOpenClawArgv(args, { command: "gateway" });
  return identity.kind === "openclaw" && identity.entryIndex === entryIndex ? "maintenance" : "run";
}

export function hasGatewaySubcommandArg(programArguments: string[]): boolean {
  return classifyGatewayCommand(programArguments) === "run";
}

function readSystemdExecutionDefinition(contents: string) {
  const commands: string[][] = [];
  let hasEnvironmentFiles = false;
  let hasUnsetEnvironment = false;
  let hasUnverifiedStateIdentity = false;
  let workingDirectory = "";
  let section = "";
  for (const line of splitSystemdLogicalLines(contents)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith(";")) {
      continue;
    }
    if (trimmed.startsWith("[")) {
      section = trimmed;
      continue;
    }
    const assignment = trimmed.indexOf("=");
    if (section !== "[Service]" || assignment <= 0) {
      continue;
    }
    const directive = trimmed.slice(0, assignment).trim();
    const value = trimmed.slice(assignment + 1).trim();
    hasUnverifiedStateIdentity ||= !isSystemdHostStateDirectiveSafe(directive, value);
    if (directive === "WorkingDirectory") {
      workingDirectory = value.replace(/^-/, "");
    } else if (directive === "EnvironmentFile") {
      hasEnvironmentFiles = Boolean(value);
    } else if (directive === "UnsetEnvironment") {
      hasUnsetEnvironment ||= Boolean(value);
    } else if (directive === "ExecStart") {
      if (!value) {
        commands.length = 0;
      } else {
        commands.push(parseSystemdExecStart(value));
      }
    }
  }
  return {
    commands,
    hasEnvironmentFiles,
    hasUnsetEnvironment,
    hasUnverifiedStateIdentity,
    workingDirectory,
  };
}

export function detectMarkerLineWithGateway(contents: string): Marker | null {
  for (const line of splitSystemdLogicalLines(contents)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith(";")) {
      continue;
    }
    const assignment = trimmed.indexOf("=");
    if (assignment > 0) {
      const key = normalizeLowercaseStringOrEmpty(trimmed.slice(0, assignment));
      if (
        key !== "execstart" ||
        !hasGatewaySubcommandArg(parseSystemdExecStart(trimmed.slice(assignment + 1).trim()))
      ) {
        continue;
      }
    }
    const normalized = normalizeLowercaseStringOrEmpty(trimmed);
    if (!normalized.includes("gateway")) {
      continue;
    }
    for (const marker of EXTRA_MARKERS) {
      if (normalized.includes(marker)) {
        return marker;
      }
    }
  }
  return null;
}

export function hasGatewayServiceMarker(value: unknown): boolean {
  const environment = asOptionalRecord(value);
  return (
    environment?.OPENCLAW_SERVICE_MARKER === GATEWAY_SERVICE_MARKER &&
    environment.OPENCLAW_SERVICE_KIND === GATEWAY_SERVICE_KIND
  );
}

export async function detectSelectedSystemdGatewayServiceMarker(
  contents: string,
  inheritedEnvironment: GatewayServiceEnv,
  selectedEnvironment: GatewayServiceEnv,
  options: {
    allowUnresolvedEnvironment?: boolean;
  } = {},
): Promise<Marker | null> {
  const inlineEnvironment = parseSystemdInlineEnvironment(contents);
  if (
    !options.allowUnresolvedEnvironment &&
    Object.values(inlineEnvironment).some((value) => value.replaceAll("%%", "").includes("%"))
  ) {
    return null;
  }
  const environment = {
    ...inheritedEnvironment,
    ...Object.fromEntries(
      Object.entries(inlineEnvironment).map(([key, value]) => [
        key,
        expandSystemdSpecifier(value, inheritedEnvironment),
      ]),
    ),
  };
  const {
    commands: rawCommands,
    hasEnvironmentFiles,
    hasUnsetEnvironment,
    hasUnverifiedStateIdentity,
    workingDirectory,
  } = readSystemdExecutionDefinition(contents);
  const commands = rawCommands.map((command) =>
    command.map((argument) => expandSystemdSpecifier(argument, inheritedEnvironment)),
  );
  if (
    !options.allowUnresolvedEnvironment &&
    (hasEnvironmentFiles ||
      hasUnsetEnvironment ||
      hasUnverifiedStateIdentity ||
      [workingDirectory, ...rawCommands.flat()].some((value) =>
        value.replaceAll("%%", "").includes("%"),
      ))
  ) {
    return null;
  }
  const markers = await Promise.all(
    commands.map((command) =>
      detectGatewayCommandMarker(
        command,
        options.allowUnresolvedEnvironment
          ? { ...environment, NODE_OPTIONS: undefined, OPENCLAW_CONTAINER: undefined }
          : environment,
        { allowMissingEntrypoint: options.allowUnresolvedEnvironment },
      ),
    ),
  );
  const marker =
    markers.length > 0 && markers.every((value) => value !== null) ? markers[0]! : null;
  if (!marker || options.allowUnresolvedEnvironment) {
    return marker;
  }
  return (
    await Promise.all(
      commands.map((programArguments) =>
        isSelectedLegacyGatewayInstance(
          {
            programArguments,
            environment,
            workingDirectory: expandSystemdSpecifier(workingDirectory, inheritedEnvironment),
          },
          selectedEnvironment,
        ),
      ),
    )
  ).every(Boolean)
    ? marker
    : null;
}

export async function resolveLegacyGatewayIdentityEnvironment(command: {
  programArguments: string[];
  environment?: GatewayServiceEnv;
}): Promise<GatewayServiceEnv | null> {
  const environment = command.environment ?? {};
  const marker = await detectGatewayCommandMarker(command.programArguments, environment);
  if (marker === "openclaw") {
    return ["CLAWDBOT_PROFILE", "CLAWDBOT_STATE_DIR", "CLAWDBOT_CONFIG_PATH"].some((key) =>
      environment[key]?.trim(),
    )
      ? null
      : environment;
  }
  if (
    marker !== "clawdbot" ||
    ["OPENCLAW_PROFILE", "OPENCLAW_STATE_DIR", "OPENCLAW_CONFIG_PATH", "OPENCLAW_HOME"].some(
      (key) => environment[key]?.trim(),
    )
  ) {
    return null;
  }
  const home = resolveRequiredHomeDir({
    HOME: environment.HOME,
    USERPROFILE: environment.USERPROFILE,
  });
  const stateDir = environment.CLAWDBOT_STATE_DIR?.trim() || path.join(home, ".clawdbot");
  return {
    ...environment,
    OPENCLAW_HOME: undefined,
    OPENCLAW_PROFILE: environment.CLAWDBOT_PROFILE,
    OPENCLAW_STATE_DIR: stateDir,
    OPENCLAW_CONFIG_PATH:
      environment.CLAWDBOT_CONFIG_PATH?.trim() || path.join(stateDir, "clawdbot.json"),
  };
}

async function canonicalIdentityPath(value: string): Promise<string> {
  try {
    return await fs.realpath(value);
  } catch (error) {
    if (!hasErrnoCode(error, "ENOENT")) {
      throw error;
    }
    return path.resolve(value);
  }
}

export async function isSelectedLegacyGatewayInstance(
  command: {
    programArguments: string[];
    environment?: GatewayServiceEnv;
    workingDirectory?: string;
  },
  selectedEnvironment: GatewayServiceEnv,
): Promise<boolean> {
  if (command.programArguments.some((argument) => argument.includes("$"))) {
    return false;
  }
  const environment = await resolveLegacyGatewayIdentityEnvironment({
    ...command,
    environment: {
      HOME: selectedEnvironment.HOME,
      USERPROFILE: selectedEnvironment.USERPROFILE,
      ...command.environment,
    },
  });
  if (!environment) {
    return false;
  }
  const profile = resolveGatewayCommandProfile({ ...command, environment });
  if (profile.kind !== "resolved" || profile.profile !== "default") {
    return false;
  }
  const selectedHome = resolveRequiredHomeDir(selectedEnvironment);
  const home = () => selectedHome;
  const cwd = command.workingDirectory || selectedEnvironment.HOME || selectedHome;
  if (!path.isAbsolute(cwd) || cwd.includes("%")) {
    return false;
  }
  for (const key of ["HOME", "USERPROFILE", "OPENCLAW_HOME"]) {
    const value = environment[key]?.trim();
    if (value && !path.isAbsolute(value)) {
      return false;
    }
  }
  const selectedState = resolveStateDir(selectedEnvironment, home);
  const selectedConfig = resolveConfigPathCandidate(selectedEnvironment, home);
  const [actualHome, actualState, actualConfig, expectedHome, expectedState, expectedConfig] =
    await Promise.all(
      withUserPathBaseDirectory(cwd, () => [
        resolveRequiredHomeDir(environment, home),
        resolveStateDir(environment, home),
        resolveConfigPathCandidate(environment, home),
        selectedHome,
        selectedState,
        selectedConfig,
      ]).map(canonicalIdentityPath),
    );
  if (actualHome !== expectedHome) {
    return false;
  }
  if (actualState === expectedState && actualConfig === expectedConfig) {
    return true;
  }
  const defaultState = resolveNewStateDir(home);
  if (
    expectedState !== (await canonicalIdentityPath(defaultState)) ||
    expectedConfig !== (await canonicalIdentityPath(path.join(defaultState, "openclaw.json")))
  ) {
    return false;
  }
  for (const stateDir of [defaultState, ...resolveLegacyStateDirs(home)]) {
    if (actualState !== (await canonicalIdentityPath(stateDir))) {
      continue;
    }
    for (const name of ["openclaw.json", "clawdbot.json"]) {
      if (actualConfig === (await canonicalIdentityPath(path.join(stateDir, name)))) {
        return true;
      }
    }
  }
  return false;
}

function resolveGatewayCommandProfile(command: {
  programArguments: string[];
  environment?: GatewayServiceEnv;
}): ServiceCommandProfile {
  const programArguments = resolveGatewayCommandArgv(command.programArguments, true);
  return programArguments
    ? resolveServiceCommandProfile(
        {
          ...command,
          programArguments,
          environment: command.environment,
        },
        "linux",
      )
    : { kind: "unavailable" };
}

export function detectSystemdGatewayExecutionMarker(
  commands: readonly SystemdExecution[],
): Marker | null {
  const commandText = commands
    .map((command) => `${command.path} ${command.programArguments.join(" ")}`)
    .join(" ")
    .toLowerCase();
  return /(?:^|[\s;])gateway(?:[\s;]|$)/.test(commandText)
    ? (EXTRA_MARKERS.find((value) => commandText.includes(value)) ?? null)
    : null;
}

export function areSystemdCommandsMaintenance(commands: readonly SystemdExecution[]): boolean {
  return commands.every(
    (command) =>
      classifyGatewayCommand([command.path, ...command.programArguments.slice(1)]) ===
      "maintenance",
  );
}

export function detectLaunchdGatewayExecutionMarker(plist: Record<string, unknown>): Marker | null {
  const args = plist.ProgramArguments;
  if (!Array.isArray(args) || !args.every((arg): arg is string => typeof arg === "string")) {
    return null;
  }
  if (plist.Program !== undefined && typeof plist.Program !== "string") {
    return null;
  }
  const programArguments =
    typeof plist.Program === "string" ? [plist.Program, ...args.slice(1)] : args;
  const layout = resolveGeneratedEnvWrapperLayout(programArguments);
  const command = layout ? programArguments.slice(layout.commandStartIndex) : programArguments;
  if (!hasGatewaySubcommandArg(command)) {
    return null;
  }
  const launchCommand = normalizeLowercaseStringOrEmpty(command.join("\n"));
  return EXTRA_MARKERS.find((marker) => launchCommand.includes(marker)) ?? null;
}

export async function detectGatewayCommandMarker(
  programArguments: string[],
  environment: GatewayServiceEnv,
  options: { allowMissingEntrypoint?: boolean } = {},
): Promise<Marker | null> {
  const args = resolveGatewayCommandArgv(programArguments, true);
  if (!args || isBunRuntime(args[0] ?? "")) {
    return null;
  }
  const { position, operands } = resolveRuntimeScriptPosition(args);
  if (typeof position !== "number" && position.kind !== "not-runtime") {
    return null;
  }
  const entryIndex = typeof position === "number" ? position : 0;
  const execArgv = typeof position === "number" ? args.slice(1, entryIndex) : [];
  const nodeOptions = parseNodeOptionsEnvVar(environment.NODE_OPTIONS);
  if (
    nodeOptions === null ||
    hasNodeStartupHooks(execArgv, environment.NODE_OPTIONS) ||
    [...execArgv, ...nodeOptions].some((arg) =>
      /^--env-file(?:-if-exists)?(?:=|$)/.test(arg.replaceAll("_", "-")),
    ) ||
    operands.some((operand) => operand.module)
  ) {
    return null;
  }
  const argv = ["node", ...args.slice(entryIndex)];
  const container = parseCliContainerArgs(argv);
  if (
    !container.ok ||
    container.container !== null ||
    environment.OPENCLAW_CONTAINER?.trim() ||
    getRootOptionAwareCommandPath(argv, 1)[0] !== "gateway"
  ) {
    return null;
  }
  const subcommand = getCommandPositionalsWithRootOptions(argv, {
    commandPath: ["gateway"],
    maxPositionals: 1,
    mode: "command-path",
  })?.[0];
  if (subcommand !== undefined && subcommand !== "run") {
    return null;
  }
  if (
    classifyOpenClawArgv(args, { command: "gateway", requirePackageIdentity: true }).kind ===
    "openclaw"
  ) {
    return "openclaw";
  }
  const entrypoint = args[entryIndex]!;
  if (path.basename(entrypoint) === GIT_RELEASE_LAUNCHER) {
    const { isManagedReleaseLauncher } = await import("../update/launcher.js");
    return (await isManagedReleaseLauncher(entrypoint, environment)) ? "openclaw" : null;
  }
  const entry = normalizeLowercaseStringOrEmpty(entrypoint);
  const direct = /(?:^|\/)(openclaw|clawdbot)(?:\.mjs)?$/.exec(entry);
  const packaged =
    /(?:^|\/)(openclaw|clawdbot)\/(?:dist\/(?:entry|index)\.m?js|src\/(?:entry|index)\.ts|scripts\/run-node\.mjs)$/.exec(
      entry,
    );
  const marker = direct?.[1] ?? packaged?.[1];
  if (direct || packaged) {
    if (!path.isAbsolute(entrypoint)) {
      return null;
    }
    let resolved: string;
    try {
      resolved = await fs.realpath(entrypoint);
    } catch (error) {
      return options.allowMissingEntrypoint === true &&
        (hasErrnoCode(error, "ENOENT") || hasErrnoCode(error, "ENOTDIR"))
        ? marker === "openclaw" || marker === "clawdbot"
          ? marker
          : null
        : null;
    }
    const suffix =
      /(?:^|\/)((?:openclaw|clawdbot)\.mjs|dist\/(?:entry|index)\.m?js|src\/(?:entry|index)\.ts|scripts\/run-node\.mjs)$/.exec(
        resolved.replaceAll("\\", "/"),
      )?.[1];
    if (!suffix) {
      return null;
    }
    if (!(await fs.stat(resolved).catch(() => null))?.isFile()) {
      return null;
    }
    const identity = readProcessPackageIdentity(resolved.slice(0, -suffix.length));
    return identity.kind === "package" &&
      (identity.name === "openclaw" || identity.name === "clawdbot")
      ? identity.name
      : null;
  }
  return null;
}

export function isOpenClawGatewayTaskName(name: string): boolean {
  const stripped = normalizeLowercaseStringOrEmpty(name).replace(/^\\+/, "");
  const defaultName = normalizeLowercaseStringOrEmpty(resolveGatewayWindowsTaskName());
  return stripped === defaultName || /^openclaw gateway \(.+\)$/.test(stripped);
}

const WINDOWS_GATEWAY_RECOVERY_ALIAS =
  /^openclaw-gateway-recovery(?:-[a-z0-9](?:[a-z0-9-]{0,13}[a-z0-9])?)?\.exe$/i;

function isWindowsGatewayRecoveryExecutable(command: string): boolean {
  const executable = command.trim().replace(/^"+|"+$/g, "");
  return WINDOWS_GATEWAY_RECOVERY_ALIAS.test(path.win32.basename(executable));
}

export type WindowsRecoveryTaskInspection =
  | { status: "missing"; path: string }
  | { status: "present" }
  | { status: "unreadable" }
  | { status: "unresolved" }
  | { status: "deadline" }
  | { status: "none" };

function isLocalAbsolutePath(executable: string): boolean {
  if (/[%\r\n"]/.test(executable) || executable.startsWith("\\\\") || executable.startsWith("//")) {
    return false;
  }
  return /^[a-z]:[\\/]/i.test(executable) || path.posix.isAbsolute(executable);
}

export async function classifyWindowsRecoveryTask(
  actions: readonly { path: string }[] | undefined,
  options: { deadline?: number } = {},
): Promise<WindowsRecoveryTaskInspection> {
  const recoveryPaths = (actions ?? [])
    .map((action) => action.path.trim().replace(/^"+|"+$/g, ""))
    .filter(isWindowsGatewayRecoveryExecutable);
  if (recoveryPaths.length === 0) {
    return { status: "none" };
  }
  let missingPath: string | undefined;
  let unresolved = false;
  for (const recoveryPath of recoveryPaths) {
    if (!isLocalAbsolutePath(recoveryPath)) {
      unresolved = true;
      continue;
    }
    if (options.deadline !== undefined && performance.now() >= options.deadline) {
      return { status: "deadline" };
    }
    try {
      const accessed = await awaitWithinDeadline(
        () => fs.access(recoveryPath),
        options.deadline,
        () => performance.now(),
      );
      if (accessed === ABSOLUTE_DEADLINE_EXPIRED) {
        return { status: "deadline" };
      }
      return { status: "present" };
    } catch (error) {
      if (hasErrnoCode(error, "ENOENT") || hasErrnoCode(error, "ENOTDIR")) {
        missingPath ??= recoveryPath;
        continue;
      }
      return { status: "unreadable" };
    }
  }
  if (unresolved || !missingPath) {
    return unresolved ? { status: "unresolved" } : { status: "present" };
  }
  return { status: "missing", path: missingPath };
}

export function detectWindowsServiceExecutionMarker(args: string[], cwd?: string): Marker | null {
  if (
    classifyOpenClawArgv(args, { command: "gateway", cwd }).kind === "openclaw" ||
    classifyOpenClawArgv(args, { command: "node", cwd }).kind === "openclaw"
  ) {
    return "openclaw";
  }
  const command = normalizeLowercaseStringOrEmpty(args.join("\n"));
  if (command.includes("clawdbot")) {
    return "clawdbot";
  }
  return command.includes("openclaw") &&
    args.some((arg) => /^(?:gateway|node)$/.test(normalizeLowercaseStringOrEmpty(arg)))
    ? "openclaw"
    : null;
}

export function detectLauncherGatewayMarker(contents: string): Marker | null {
  const environment: Record<string, string> = {};
  for (const line of contents.split(/\r?\n/)) {
    const command = normalizeLowercaseStringOrEmpty(line);
    if (command.startsWith("set ")) {
      const assignment = parseCmdSetAssignment(line.trimStart().slice(4), true);
      if (assignment) {
        environment[assignment.key] = assignment.value;
      }
      continue;
    }
    if (/^(?:#|;|'|rem\s)/.test(command) || !command.includes("gateway")) {
      continue;
    }
    const marker = EXTRA_MARKERS.find((candidate) => command.includes(candidate));
    if (marker) {
      return marker;
    }
  }
  return hasGatewayServiceMarker(environment) ? "openclaw" : null;
}
