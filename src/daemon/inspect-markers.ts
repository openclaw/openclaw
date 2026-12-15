import fs from "node:fs/promises";
import path from "node:path";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { isHelpOrVersionInvocation } from "../cli/argv-invocation.js";
import {
  getCommandPositionalsWithRootOptions,
  getRootOptionAwareCommandPath,
} from "../infra/cli-root-options.js";
import { isEnvAssignmentToken, resolveCarrierCommandArgv } from "../infra/command-carriers.js";
import { hasErrnoCode } from "../infra/errno.js";
import { classifyOpenClawArgv } from "../infra/gateway-process-argv.js";
import { readPackageName } from "../infra/package-json.js";
import { realpathOrResolve } from "../infra/path-existence.js";
import {
  POSIX_INLINE_COMMAND_FLAGS,
  resolveInlineCommandMatch,
} from "../infra/shell-inline-command.js";
import {
  POSIX_SHELL_WRAPPERS,
  extractShellWrapperInlineCommand,
} from "../infra/shell-wrapper-resolution.js";
import { ABSOLUTE_DEADLINE_EXPIRED, awaitWithinDeadline } from "../utils/absolute-deadline.js";
import { splitShellArgs } from "../utils/shell-argv.js";
import { splitArgsPreservingQuotes } from "./arg-split.js";
import { parseCmdScriptCommandLine, stripTrailingCmdRedirections } from "./cmd-argv.js";
import { parseCmdSetAssignment } from "./cmd-set.js";
import {
  GATEWAY_SERVICE_KIND,
  GATEWAY_SERVICE_MARKER,
  resolveGatewayWindowsTaskName,
} from "./constants.js";
import { resolveGeneratedEnvWrapperLayout } from "./launchd-plist.js";
import { resolveRuntimeScriptPosition } from "./runtime-binary.js";
import { parseSystemdExecStart, splitSystemdLogicalLines } from "./systemd-unit.js";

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
  const { position, runtimeCwd } = resolveRuntimeScriptPosition(args);
  if (typeof position !== "number" && position.kind !== "not-runtime") {
    return undefined;
  }
  const entryIndex = typeof position === "number" ? position : 0;
  const argv = ["node", ...args.slice(entryIndex)];
  if (getRootOptionAwareCommandPath(argv, 1)[0] !== "gateway") {
    return undefined;
  }
  const subcommand = getCommandPositionalsWithRootOptions(argv, {
    commandPath: ["gateway"],
    maxPositionals: 1,
    mode: "command-path",
  })?.[0];
  return {
    args,
    entryIndex,
    argv,
    runtimeCwd,
    runsGateway: subcommand === undefined || subcommand === "run",
  };
}

function classifyGatewayCommand(programArguments: string[]): "run" | "maintenance" | "unknown" {
  const command = resolveGatewayCommand(programArguments);
  if (!command) {
    return "unknown";
  }
  if (command.runsGateway) {
    return "run";
  }
  const { args, entryIndex } = command;
  const identity = classifyOpenClawArgv(args, { command: "gateway" });
  return identity.kind === "openclaw" && identity.entryIndex === entryIndex ? "maintenance" : "run";
}

export function hasGatewaySubcommandArg(programArguments: string[]): boolean {
  return classifyGatewayCommand(programArguments) === "run";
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

export async function detectLaunchdGatewayExecutionMarker(
  plist: Record<string, unknown>,
): Promise<Marker | "unverified" | null> {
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
  return detectGatewayLauncherMarker(
    "darwin",
    layout ? programArguments.slice(layout.commandStartIndex) : programArguments,
    plist.WorkingDirectory,
  );
}

export async function detectGatewayLauncherMarker(
  platform: "darwin" | "linux",
  programArguments: string[],
  workingDirectory?: unknown,
): Promise<Marker | "unverified" | null> {
  const command = resolveGatewayCommand(programArguments);
  if (!command?.runsGateway || (platform === "linux" && isHelpOrVersionInvocation(command.argv))) {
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

export function isLocalAbsolutePath(executable: string): boolean {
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

function isOpenClawWindowsShim(file: string): boolean {
  const { base, root } = path.win32.parse(file);
  return /^openclaw(?:\.(?:cmd|ps1))?$/iu.test(base) && !/[":]/u.test(file.slice(root.length));
}

function hasUnverifiedCmdReference(text: string): boolean {
  if (!/openclaw/iu.test(text)) {
    return false;
  }
  const unescaped = text.replace(/"[^"]*"|\^./gu, (part) => (part.startsWith("^") ? "_" : part));
  return stripTrailingCmdRedirections(unescaped) === null;
}

export function detectWindowsServiceExecutionMarker(
  args: string[],
  cwd?: string,
  npmCommands?: Set<string>,
  rawCommand?: string,
): Marker | null {
  let commandArgs = args;
  if (npmCommands) {
    let argv = args[0]?.toLowerCase() === "call" ? args.slice(1) : args;
    let startDirectory: string | undefined;
    const unwrapStart = (raw?: string) => {
      if (!/^@?start$/iu.test(argv[0] ?? "")) {
        return;
      }
      const words = raw?.replace(/^@?call\s+/iu, "").match(/"[^"]*"|\S+/gu);
      let title = false;
      let index = 1;
      for (; index < argv.length; index++) {
        const option = words?.[index] ?? argv[index]!;
        if (!title && (!option || option.startsWith('"'))) {
          title = true;
        } else if (!option.startsWith("/")) {
          break;
        } else if (/^\/d$/iu.test(option)) {
          startDirectory = argv[++index];
        } else if (/^\/(?:node|affinity|machine)$/iu.test(option)) {
          index++;
        }
      }
      argv = argv.slice(index);
      commandArgs = argv;
    };
    unwrapStart(rawCommand);
    const file = argv[0];
    const cmd = file && /^cmd(?:\.exe)?$/iu.test(path.win32.basename(file));
    const inline = extractShellWrapperInlineCommand(
      cmd && file && rawCommand ? [file, ...rawCommand.trim().split(/[ \t]/u)] : argv,
    );
    if (inline) {
      const invocation = /^@?(?:call|&)\s+/iu;
      let command = inline;
      if (cmd && command.startsWith('"')) {
        const end = command.lastIndexOf('"');
        const options = argv.slice(
          1,
          argv.findIndex((arg) => /^[/-][ck]$/iu.test(arg)),
        );
        const strip = options.some((arg) => /^\/s$/iu.test(arg));
        const inner = command.slice(1, end);
        const quotedPath =
          isOpenClawWindowsShim(inner) ||
          (/\.(?:exe|com|cmd|bat)$/iu.test(inner) &&
            !/[":]/u.test(inner.slice(path.win32.parse(inner).root.length)));
        if (end > 0 && (strip || invocation.test(inner) || !quotedPath)) {
          command = inner + command.slice(end + 1);
        }
      }
      if (cmd && hasUnverifiedCmdReference(command)) {
        return "openclaw";
      }
      command = command.replace(invocation, "");
      argv =
        path.win32.isAbsolute(command) && isOpenClawWindowsShim(command)
          ? [command]
          : splitArgsPreservingQuotes(command, { quoteChars: ['"', "'"] });
      if (cmd) {
        unwrapStart(command);
      }
    }
    const { position, runtimeCwd, operands, inputFiles } = resolveRuntimeScriptPosition(argv);
    const resolveFrom = (value: string, base?: string | null) =>
      base && isLocalAbsolutePath(base) && !path.win32.isAbsolute(value)
        ? path.win32.resolve(base, value)
        : value;
    const workingDirectory = startDirectory ? resolveFrom(startDirectory, cwd) : cwd;
    const directory =
      runtimeCwd === undefined
        ? workingDirectory
        : runtimeCwd && resolveFrom(runtimeCwd, workingDirectory);
    const collect = (value?: string | null) => {
      if (value && (isLocalAbsolutePath(value) || /openclaw/iu.test(value))) {
        npmCommands.add(value);
      }
    };
    collect(cwd);
    collect(workingDirectory);
    if (runtimeCwd) {
      collect(directory);
    }
    for (const executable of [file, argv[0]]) {
      if (executable && /[\\/]/u.test(executable)) {
        collect(resolveFrom(executable, workingDirectory));
      }
    }
    if (commandArgs !== args && /^echo$/iu.test(argv[0] ?? "")) {
      return null;
    }
    for (const value of inputFiles) {
      collect(resolveFrom(value, directory));
    }
    for (const { value } of operands) {
      collect(resolveFrom(value, directory));
    }
    if (typeof position === "number") {
      commandArgs = argv.slice(position + 1);
      if (inline || !hasGatewaySubcommandArg(argv)) {
        collect(resolveFrom(argv[position]!, directory));
      }
    } else if (argv[0] && isOpenClawWindowsShim(argv[0])) {
      const entry = /[\\/]/u.test(argv[0]) ? resolveFrom(argv[0], directory) : argv[0];
      npmCommands.add(
        isLocalAbsolutePath(entry)
          ? path.join(path.win32.dirname(entry), "node_modules", "openclaw")
          : entry,
      );
    }
  }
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
    commandArgs.some((arg) => /^(?:gateway|node)$/.test(normalizeLowercaseStringOrEmpty(arg)))
    ? "openclaw"
    : null;
}

export function detectLauncherGatewayMarker(
  contents: string,
  npmCommands?: Set<string>,
): Marker | null {
  const environment: Record<string, string> = {};
  let cwd: string | undefined;
  for (const line of contents.split(/\r?\n/)) {
    const text = npmCommands ? line.trimStart().replace(/^@+\s*/u, "") : line.trimStart();
    const command = normalizeLowercaseStringOrEmpty(text);
    if (npmCommands && hasUnverifiedCmdReference(text)) {
      return "openclaw";
    }
    if (command.startsWith("set ")) {
      const assignment = parseCmdSetAssignment(text.slice(4), true);
      if (assignment) {
        environment[assignment.key] = assignment.value;
      }
      continue;
    }
    if (/^(?:#|;|'|rem\s)/.test(command) || (npmCommands && /^(?:::|echo\s)/.test(command))) {
      continue;
    }
    if (npmCommands && /^(?:cd|chdir)\s/u.test(command)) {
      const directoryCommand = text.trimEnd();
      const args = parseCmdScriptCommandLine(directoryCommand);
      const changeDrive = args[1]?.toLowerCase() === "/d";
      const index = changeDrive ? 2 : 1;
      const target = args[index];
      if (
        target &&
        args.length === index + 1 &&
        stripTrailingCmdRedirections(directoryCommand) === directoryCommand
      ) {
        const next = cwd && isLocalAbsolutePath(cwd) ? path.win32.resolve(cwd, target) : target;
        if (changeDrive || !cwd || !path.win32.isAbsolute(path.win32.relative(cwd, next))) {
          cwd = next;
        }
        continue;
      }
    }
    if (npmCommands) {
      const args = splitArgsPreservingQuotes(text, { escapeMode: "backslash-quote-only" });
      const marker = detectWindowsServiceExecutionMarker(args, cwd, npmCommands, text);
      if (marker && (command.includes("node") || command.includes("openclaw"))) {
        return marker;
      }
      if (args[0]?.toLowerCase() === "start") {
        continue;
      }
    }
    if (!command.includes("gateway")) {
      continue;
    }
    const marker = EXTRA_MARKERS.find((candidate) => command.includes(candidate));
    if (marker) {
      return marker;
    }
  }
  return hasGatewayServiceMarker(environment) ? "openclaw" : null;
}
