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
import { resolveRuntimeScriptPosition } from "./runtime-binary.js";
import { parseSystemdExecStart, splitSystemdLogicalLines } from "./systemd-unit.js";

export const EXTRA_MARKERS = ["openclaw", "clawdbot"] as const;

export type Marker = (typeof EXTRA_MARKERS)[number];

type SystemdExecution = { path: string; programArguments: readonly string[] };

export function resolveGatewayCommand(programArguments: string[]) {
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

// The marker nearest the executed file identifies the product; parent directory
// names (npm prefix / checkout) must not decide legacy identity. Fall back to
// whole-line order only when the launcher token itself carries no marker.
export function selectGatewayMarker(
  normalizedLine: string,
  normalizedLauncher?: string,
): Marker | null {
  if (normalizedLauncher) {
    const ranked = EXTRA_MARKERS.filter((marker) => normalizedLauncher.includes(marker)).sort(
      (a, b) => normalizedLauncher.lastIndexOf(b) - normalizedLauncher.lastIndexOf(a),
    );
    if (ranked[0]) {
      return ranked[0];
    }
  }
  return EXTRA_MARKERS.find((marker) => normalizedLine.includes(marker)) ?? null;
}

function resolveLauncherEntrypoint(args: string[]): string | undefined {
  const position = resolveRuntimeScriptPosition(args).position;
  return typeof position === "number" ? args[position] : args[0];
}

export function detectMarkerLineWithGateway(contents: string): Marker | null {
  for (const line of splitSystemdLogicalLines(contents)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith(";")) {
      continue;
    }
    const assignment = trimmed.indexOf("=");
    let args: string[] | undefined;
    if (assignment > 0) {
      const key = normalizeLowercaseStringOrEmpty(trimmed.slice(0, assignment));
      if (key !== "execstart") {
        continue;
      }
      args = parseSystemdExecStart(trimmed.slice(assignment + 1).trim());
      if (!hasGatewaySubcommandArg(args)) {
        continue;
      }
    }
    const normalized = normalizeLowercaseStringOrEmpty(trimmed);
    if (!normalized.includes("gateway")) {
      continue;
    }
    const launcher = args ? resolveLauncherEntrypoint(args) : undefined;
    return selectGatewayMarker(
      normalized,
      launcher ? normalizeLowercaseStringOrEmpty(launcher) : undefined,
    );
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
