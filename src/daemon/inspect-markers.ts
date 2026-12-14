import fs from "node:fs/promises";
import path from "node:path";
import { safeRealpathSync } from "@openclaw/fs-safe/path";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { parseShellWords, splitTopLevelStages } from "../agents/tool-display-exec-shell.js";
import { isHelpOrVersionInvocation } from "../cli/argv-invocation.js";
import { resolveGatewayCommandPath } from "../cli/gateway-run-argv.js";
import {
  getCommandPositionalsWithRootOptions,
  getRootOptionAwareCommandPath,
} from "../infra/cli-root-options.js";
import { isEnvAssignmentToken, resolveCarrierCommandArgv } from "../infra/command-carriers.js";
import { hasErrnoCode } from "../infra/errno.js";
import { readGatewayLockProcessCmdline } from "../infra/gateway-lock-process.js";
import { classifyOpenClawArgv, readProcessPackageIdentity } from "../infra/gateway-process-argv.js";
import { readPackageName } from "../infra/package-json.js";
import { pathMayExistSync, realpathOrResolve } from "../infra/path-existence.js";
import {
  POSIX_INLINE_COMMAND_FLAGS,
  resolveInlineCommandMatch,
} from "../infra/shell-inline-command.js";
import { POSIX_SHELL_WRAPPERS } from "../infra/shell-wrapper-resolution.js";
import { ABSOLUTE_DEADLINE_EXPIRED, awaitWithinDeadline } from "../utils/absolute-deadline.js";
import { hasTopLevelShellControlOperator, splitShellArgs } from "../utils/shell-argv.js";
import { parseCmdSetAssignment } from "./cmd-set.js";
import {
  GATEWAY_SERVICE_KIND,
  GATEWAY_SERVICE_MARKER,
  NODE_SERVICE_KIND,
  resolveGatewayWindowsTaskName,
} from "./constants.js";
import { resolveGeneratedEnvWrapperLayout } from "./launchd-plist.js";
import { resolveRuntimeScriptPosition } from "./runtime-binary.js";
import { resolveServiceEntrypoint } from "./service-layout.js";
import type { GatewayServiceCommandSnapshot } from "./service-types.js";
import { expandSystemdSpecifier } from "./systemd-environment-files.js";
import { parseSystemdExecStart, type parseSystemdServiceDirectives } from "./systemd-unit.js";

export const EXTRA_MARKERS = ["openclaw", "clawdbot"] as const;

export type Marker = (typeof EXTRA_MARKERS)[number];

type SystemdExecution = { path: string; programArguments: readonly string[] };

function resolveGatewayCommand(programArguments: string[]) {
  let args = resolveCarrierCommandArgv(programArguments) ?? programArguments;
  if (POSIX_SHELL_WRAPPERS.has(path.posix.basename(args[0] ?? "").toLowerCase())) {
    const { command } = resolveInlineCommandMatch(args, POSIX_INLINE_COMMAND_FLAGS, {
      allowCombinedC: true,
    });
    const inner = command ? splitShellArgs(command) : null;
    if (!inner) {
      return undefined;
    }
    while (inner.length > 0 && isEnvAssignmentToken(inner[0]!)) {
      inner.shift();
    }
    args = resolveCarrierCommandArgv(inner) ?? inner;
  }
  args = resolveCarrierCommandArgv(args) ?? args;
  return resolveGatewayArgv(args);
}

function resolveGatewayArgv(args: string[]) {
  const { position, runtimeCwd } = resolveRuntimeScriptPosition(args);
  if (typeof position !== "number" && position.kind !== "not-runtime") {
    return undefined;
  }
  const entryIndex = typeof position === "number" ? position : 0;
  const argv = ["node", ...args.slice(entryIndex)];
  if (getRootOptionAwareCommandPath(argv, 1)[0] !== "gateway") {
    return undefined;
  }
  return { args, entryIndex, runtimeCwd, argv };
}

function runsGateway(argv: string[]) {
  const subcommand = getCommandPositionalsWithRootOptions(argv, {
    commandPath: ["gateway"],
    maxPositionals: 1,
    mode: "command-path",
  })?.[0];
  return subcommand === undefined || subcommand === "run";
}

type GatewayCommand = "maintenance" | "unknown" | { marker: Marker | null };

function unwrapGatewayCommand(argv: string[], cwd?: string) {
  let args = argv;
  let directory = cwd;
  for (
    let inner = resolveCarrierCommandArgv(args);
    inner;
    inner = resolveCarrierCommandArgv(args)
  ) {
    if (args[1]?.startsWith("-") && args[1] !== "--") {
      directory = undefined;
    }
    args = inner;
  }
  return { args, directory };
}

function classifyGatewayCommand(
  programArguments: string[],
  workingDirectory?: string,
  environment?: unknown,
): GatewayCommand {
  const { args, directory } = unwrapGatewayCommand(programArguments, workingDirectory);
  if (!POSIX_SHELL_WRAPPERS.has(path.posix.basename(args[0] ?? "").toLowerCase())) {
    return classifyGatewayArgv(args, directory, environment);
  }
  const { command } = resolveInlineCommandMatch(args, POSIX_INLINE_COMMAND_FLAGS, {
    allowCombinedC: true,
  });
  if (!command) {
    return "unknown";
  }
  const compound = hasTopLevelShellControlOperator(command);
  const stages = compound ? splitTopLevelStages(command) : [command];
  let result: GatewayCommand = "unknown";
  let unresolved = false;
  for (const [index, stage] of stages.entries()) {
    const { words: inner, unsupported } = parseShellWords(stage, Infinity);
    while (inner.length > 0 && isEnvAssignmentToken(inner[0]!)) {
      inner.shift();
    }
    const { args: argv, directory: stageDirectory } = unwrapGatewayCommand(
      inner,
      index === 0 ? directory : undefined,
    );
    const job = classifyGatewayArgv(argv, stageDirectory, environment, compound);
    if (typeof job === "object" && job.marker === "openclaw") {
      return job;
    }
    if (unsupported) {
      return "unknown";
    }
    if (!compound) {
      return job;
    }
    unresolved ||= job === "unknown" || (typeof job === "object" && !job.marker);
    if (typeof job === "object") {
      result = { marker: null };
    } else if (index === 0) {
      result = job;
    }
  }
  if (unresolved && typeof result === "object") {
    return detectCommandTextMarker(command) === "openclaw" ? { marker: "openclaw" } : "unknown";
  }
  return result;
}

function classifyGatewayArgv(
  args: string[],
  workingDirectory?: string,
  environment?: unknown,
  compound = false,
): GatewayCommand {
  const command = resolveGatewayArgv(args);
  if (!command) {
    return "unknown";
  }
  const { argv, entryIndex, runtimeCwd } = command;
  if (isHelpOrVersionInvocation(argv)) {
    return "maintenance";
  }
  const subcommand = resolveGatewayCommandPath(argv)?.[1];
  const entry = args[entryIndex]!;
  const usesPath = entryIndex === 0 && !entry.includes("/") && process.platform !== "win32";
  const cwd = runtimeCwd === undefined ? workingDirectory : runtimeCwd;
  const script =
    !usesPath && cwd && path.isAbsolute(cwd) && !path.isAbsolute(entry)
      ? (resolveServiceEntrypoint({ programArguments: args, workingDirectory: cwd }) ?? entry)
      : entry;
  const maintenance = subcommand !== undefined && subcommand !== "run";
  const marker = detectGatewayEntrypointMarker(script, maintenance || compound, environment);
  return marker && maintenance ? "maintenance" : { marker };
}

function detectGatewayEntrypointMarker(
  script: string,
  recognizeLegacyLauncher: boolean,
  environment?: unknown,
): Marker | null {
  const entry = path.isAbsolute(script) ? (safeRealpathSync(script) ?? script) : script;
  const packageEntry =
    /\/(?:dist\/(?:entry|index)\.m?js|src\/(?:entry|index)\.ts|scripts\/run-node\.mjs)$/iu;
  const paths = path.isAbsolute(entry) ? path : path.win32;
  let legacyHint = false;
  if (paths.isAbsolute(entry) && packageEntry.test(entry.replaceAll("\\", "/"))) {
    const root = paths.dirname(paths.dirname(entry));
    const pkg = path.isAbsolute(entry) ? readProcessPackageIdentity(root) : undefined;
    if (pkg?.kind === "unknown" && pathMayExistSync(path.join(root, "package.json"))) {
      return null;
    }
    const packageName =
      pkg?.kind === "package"
        ? pkg.name
        : paths.basename(paths.dirname(root)) === "node_modules"
          ? paths.basename(root)
          : undefined;
    if (packageName === "openclaw" || packageName === "clawdbot") {
      return packageName;
    }
    const env = asOptionalRecord(environment);
    legacyHint =
      !packageName &&
      env?.CLAWDBOT_SERVICE_MARKER === "clawdbot" &&
      env.CLAWDBOT_SERVICE_KIND === GATEWAY_SERVICE_KIND;
  }
  for (const candidate of [entry, script]) {
    const launcher = path.win32
      .basename(candidate)
      .toLowerCase()
      .replace(/\.(?:mjs|bat|cmd|exe)$/u, "");
    if (
      launcher === "openclaw" ||
      (launcher === "clawdbot" && (recognizeLegacyLauncher || process.platform === "win32"))
    ) {
      return launcher;
    }
  }
  return legacyHint ? "clawdbot" : null;
}

function detectCommandTextMarker(text: string): Marker | null {
  const normalized = normalizeLowercaseStringOrEmpty(text);
  return EXTRA_MARKERS.find((marker) => normalized.includes(marker)) ?? null;
}

export function detectGatewayCommandMarker(
  args: string[],
  environment?: unknown,
  cwd?: string,
  hint?: string,
): Marker | "maintenance" | null {
  const command = classifyGatewayCommand(args, cwd, environment);
  if (typeof command === "string") {
    return command === "maintenance" ? command : null;
  }
  return command.marker ?? detectCommandTextMarker(hint ?? args.join("\n"));
}

export function isCurrentOrUnreadableGateway(pid: number): boolean {
  const argv = readGatewayLockProcessCmdline(pid, "linux", 1000);
  return (
    !argv?.length || classifyOpenClawArgv(argv, { pid, command: "gateway" }).kind === "openclaw"
  );
}

export function detectSystemdServiceMarker(
  { execStart, workingDirectory }: ReturnType<typeof parseSystemdServiceDirectives>,
  userHome?: string,
): Marker | null {
  const expand = (value: string) =>
    userHome ? expandSystemdSpecifier(value, { HOME: userHome }) : value;
  const cwd =
    !workingDirectory || (workingDirectory === "~" && userHome)
      ? (userHome ?? "/")
      : expand(workingDirectory);
  for (const command of execStart) {
    const marker = detectGatewayCommandMarker(
      parseSystemdExecStart(command).map(expand),
      undefined,
      cwd,
      command,
    );
    if (marker && marker !== "maintenance") {
      return marker;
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

export function detectSystemdGatewayExecutionMarker(
  commands: readonly SystemdExecution[],
): Marker | null {
  if (commands.length === 1) {
    const command = commands[0]!;
    const marker = detectGatewayCommandMarker([command.path, ...command.programArguments.slice(1)]);
    if (marker && marker !== "maintenance") {
      return marker;
    }
  }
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

export async function detectLaunchdGatewayExecutionMarker(
  plist: Record<string, unknown>,
  legacyLabel = false,
): Promise<Marker | "maintenance" | "unverified" | null> {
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
  const discovery = classifyGatewayCommand(
    command,
    typeof plist.WorkingDirectory === "string" ? plist.WorkingDirectory : undefined,
    plist.EnvironmentVariables,
  );
  if (discovery === "maintenance") {
    return "maintenance";
  }
  const marker = await detectGatewayLauncherMarker("darwin", command, plist.WorkingDirectory);
  if (typeof discovery === "object" && discovery.marker === "openclaw") {
    return "openclaw";
  }
  if (
    !marker &&
    typeof discovery === "object" &&
    POSIX_SHELL_WRAPPERS.has(path.posix.basename(command[0] ?? "").toLowerCase()) &&
    detectCommandTextMarker(command.join("\n")) === "clawdbot"
  ) {
    return "unverified";
  }
  if (
    marker === "clawdbot" &&
    !legacyLabel &&
    detectCommandTextMarker(command.join("\n")) === "openclaw"
  ) {
    return "openclaw";
  }
  return marker;
}

export async function detectGatewayLauncherMarker(
  platform: "darwin" | "linux",
  programArguments: string[],
  workingDirectory?: unknown,
): Promise<Marker | "unverified" | null> {
  const command = resolveGatewayCommand(programArguments);
  if (!command || !runsGateway(command.argv)) {
    return null;
  }
  const raw = command.args[command.entryIndex]!;
  const rawEntry = normalizeLowercaseStringOrEmpty(raw);
  const cwd =
    command.args === programArguments && (command.entryIndex > 0 || raw.includes("/"))
      ? command.runtimeCwd === undefined
        ? workingDirectory
        : command.runtimeCwd
      : undefined;
  const script = path.isAbsolute(raw)
    ? await realpathOrResolve(raw)
    : typeof cwd === "string" && path.isAbsolute(cwd)
      ? await fs.realpath(path.resolve(cwd, raw)).catch(() => undefined)
      : undefined;
  const entry = normalizeLowercaseStringOrEmpty(script);
  const dist = /\/dist\/(?:entry|index)\.m?js$/u.test(entry);
  const launcher = path.posix.basename(entry);
  if (script && (dist || launcher === "clawdbot" || launcher === "clawdbot.mjs")) {
    const root = dist ? path.dirname(path.dirname(script)) : path.dirname(script);
    const name = await readPackageName(root);
    if (name) {
      return name === "openclaw" || name === "clawdbot" ? name : null;
    }
    if (platform === "darwin" && dist && root.endsWith("/node_modules/clawdbot")) {
      return "clawdbot";
    }
  }
  if (rawEntry.includes("openclaw") || entry.includes("openclaw")) {
    return "openclaw";
  }
  return rawEntry.includes("clawdbot") || entry.includes("clawdbot") ? "unverified" : null;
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

export function classifyWindowsServiceCommand({
  programArguments: args,
  workingDirectory: cwd,
  environment,
}: GatewayServiceCommandSnapshot): { marker: Marker | null; gateway: boolean } {
  const command = classifyGatewayCommand(args, cwd, environment);
  if (command === "maintenance") {
    return { marker: null, gateway: false };
  }
  if (hasGatewayServiceMarker(environment)) {
    return { marker: "openclaw", gateway: true };
  }
  if (
    environment?.OPENCLAW_SERVICE_MARKER === GATEWAY_SERVICE_MARKER &&
    environment.OPENCLAW_SERVICE_KIND === NODE_SERVICE_KIND
  ) {
    return { marker: "openclaw", gateway: false };
  }
  const gateway = typeof command === "object";
  if (gateway && command.marker) {
    return { marker: command.marker, gateway };
  }
  if (
    classifyOpenClawArgv(args, { command: "gateway", cwd }).kind === "openclaw" ||
    classifyOpenClawArgv(args, { command: "node", cwd }).kind === "openclaw"
  ) {
    return { marker: "openclaw", gateway };
  }
  const text = normalizeLowercaseStringOrEmpty(args.join("\n"));
  if (text.includes("clawdbot")) {
    return { marker: "clawdbot", gateway };
  }
  const marker =
    text.includes("openclaw") &&
    args.some((arg) => /^(?:gateway|node)$/.test(normalizeLowercaseStringOrEmpty(arg)))
      ? "openclaw"
      : null;
  return { marker, gateway };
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
