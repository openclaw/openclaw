import fs from "node:fs/promises";
import path from "node:path";
import { readRegularFile } from "@openclaw/fs-safe/advanced";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import { normalizeProfileName } from "../cli/profile-utils.js";
import { hasErrnoCode, ignoreMissingPath } from "../infra/errno.js";
import { resolveEnvironmentValue } from "../infra/process-env.js";
import { getWindowsCmdExePath, getWindowsSystem32ExePath } from "../infra/windows-install-roots.js";
import {
  decodeWindowsLauncherScript,
  encodeWindowsLauncherScript,
} from "../infra/windows-launcher-encoding.js";
import { splitArgsPreservingQuotes } from "./arg-split.js";
import {
  parseCmdScriptCommandLine,
  quoteCmdScriptArg,
  stripTrailingCmdRedirections,
} from "./cmd-argv.js";
import { assertNoCmdLineBreak, parseCmdSetAssignment, renderCmdSetAssignment } from "./cmd-set.js";
import {
  normalizeWindowsTaskIdentity,
  resolveGatewayServiceDescription,
  resolveGatewayWindowsTaskName,
} from "./constants.js";
import { resolveGatewayTaskScriptPath as resolveTaskScriptPath } from "./paths.js";
import { assertTaskInspectionDeadline, readTaskFile } from "./schtasks-inspection-deadline.js";
import {
  areScheduledTaskDefinitionPathsAbsent,
  isScheduledTaskDefinitionAbsent,
  type ScheduledTaskSnapshot,
  probeScheduledTaskState,
  ScheduledTaskInspectionError,
} from "./schtasks-state-probe.js";
import { resolveWindowsServiceCommandProfile } from "./service-env-merge.js";
import { ServiceInspectionError } from "./service-inspection-error.js";
import type {
  GatewayService,
  GatewayServiceCommandConfig,
  GatewayServiceCommandSnapshot,
  GatewayServiceEnv,
  GatewayServiceReadOptions,
  GatewayServiceRenderArgs,
} from "./service-types.js";
import {
  WINDOWS_TASK_LAUNCHER_ACTIVE,
  WINDOWS_TASK_LAUNCHER_ENV,
  WINDOWS_TASK_SUPERVISOR_FLAG,
} from "./windows-task-supervisor-contract.js";

export function resolveTaskName(env: GatewayServiceEnv): string {
  const override = env.OPENCLAW_WINDOWS_TASK_NAME?.trim();
  if (override) {
    return override;
  }
  return resolveGatewayWindowsTaskName(env.OPENCLAW_PROFILE);
}

const STDIN_NUL_REDIRECT = "< NUL";
const DIRECT_TASK_LAUNCHER_MARKER = `if not defined ${WINDOWS_TASK_LAUNCHER_ENV} set "${WINDOWS_TASK_LAUNCHER_ENV}=cmd"`;

export function shouldFallbackToStartupEntry(params: { code: number; detail: string }): boolean {
  return (
    params.code === 1 ||
    /(?:access is denied|acceso denegado)/i.test(params.detail) ||
    params.code === 124 ||
    /schtasks timed out/i.test(params.detail) ||
    /schtasks produced no output/i.test(params.detail)
  );
}

function resolveWindowsStartupDir(env: GatewayServiceEnv): string {
  let appData = env.APPDATA?.trim();
  if (!appData) {
    const home = env.USERPROFILE?.trim() || env.HOME?.trim();
    if (!home) {
      throw new Error("Windows startup folder unavailable: APPDATA/USERPROFILE not set");
    }
    appData = path.join(home, "AppData", "Roaming");
  }
  return path.join(appData, "Microsoft", "Windows", "Start Menu", "Programs", "Startup");
}

export function resolveStartupEntryPath(env: GatewayServiceEnv, extension?: "cmd" | "vbs"): string {
  const taskName = resolveTaskName(env)
    .replace(/[<>:"/\\|?*]/g, "_")
    .replace(/\p{Cc}/gu, "_");
  const entryExtension = extension ?? (shouldUseHiddenWindowsTaskLauncher(env) ? "vbs" : "cmd");
  return path.join(resolveWindowsStartupDir(env), `${taskName}.${entryExtension}`);
}

export function resolveStartupEntryPaths(env: GatewayServiceEnv): string[] {
  const primaryPath = resolveStartupEntryPath(env);
  const legacyCmdPath = resolveStartupEntryPath(env, "cmd");
  const hiddenLauncherPath = resolveStartupEntryPath(env, "vbs");
  return uniqueStrings([primaryPath, legacyCmdPath, hiddenLauncherPath]);
}

function resolveScheduledTaskDefinitionPaths(env: GatewayServiceEnv): string[] {
  return [resolveTaskScriptPath(env), ...resolveStartupEntryPaths(env)];
}

export function resolveLiteralScheduledTaskDefinitionPaths(env: GatewayServiceEnv): string[] {
  const paths = resolveScheduledTaskDefinitionPaths(env);
  for (const file of paths) {
    // Filesystem inspection passes this path directly to lstat. A percent sign
    // is only ambiguous when decoding a launcher command that can expand it.
    if (
      !path.win32.isAbsolute(file) ||
      path.win32.parse(file).root.length <= 1 ||
      /[\r\n"]/.test(file)
    ) {
      throw new Error("Scheduled Task definition path is not absolute and literal");
    }
  }
  return paths;
}

export function quoteSchtasksArg(value: string): string {
  if (!/[ \t"]/g.test(value)) {
    return value;
  }
  return `"${value.replace(/"/g, '\\"')}"`;
}

export function shouldUseHiddenWindowsTaskLauncher(env: GatewayServiceEnv): boolean {
  const value = normalizeLowercaseStringOrEmpty(env.OPENCLAW_WINDOWS_TASK_HIDDEN_LAUNCHER);
  return value === "1" || value === "true" || value === "yes";
}

type LauncherContentObserver = (content: string, sourcePath: string) => void;

export function resolveTaskLauncherScriptPath(env: GatewayServiceEnv, scriptPath: string): string {
  if (!shouldUseHiddenWindowsTaskLauncher(env)) {
    return scriptPath;
  }
  const parsed = path.parse(scriptPath);
  return path.join(parsed.dir, `${parsed.name}.vbs`);
}

function isAbsoluteTaskPath(value: string): boolean {
  return /^(?:[a-z]:[\\/]|\\\\)/i.test(value) && !/[\r\n"]/.test(value);
}

const STARTUP_CONFLICT = "Startup launchers select different Gateway scripts";
const INVALID_TASK_VBS = "Unrecognized Scheduled Task VBS wrapper";
const INVALID_TASK_VBS_TARGET = "Scheduled Task VBS target is not absolute and literal";
const INVALID_WORKING_DIRECTORY = "Scheduled Task working directory is not absolute and literal";
const INVALID_VBS_TARGET = "VBS Startup target is not absolute and literal";
const INVALID_CMD_TARGET = "CMD Startup target is not absolute and literal";
const INVALID_LAUNCHER_PATH = "Scheduled Task launcher path is not absolute and literal";

function assertStaticTaskPath(value: string, refusal = INVALID_LAUNCHER_PATH): void {
  if (!isAbsoluteTaskPath(value) || value.includes("%")) {
    throw new Error(refusal);
  }
}

function resolveCmdActionLauncher(
  action: { path: string; arguments: string },
  env: GatewayServiceEnv,
): string | undefined {
  return action.path.toLowerCase() === getWindowsCmdExePath(env).toLowerCase()
    ? /^\/d \/s \/c ""([^"%\r\n]+\.(?:cmd|bat))""$/i.exec(action.arguments.trim())?.[1]
    : undefined;
}

async function readTaskLauncher(
  launcherPath: string,
  onLauncherContent?: LauncherContentObserver,
  startup = false,
  deadline?: number,
  readFile = readTaskFile,
): Promise<{ scriptPath: string; content?: string }> {
  assertTaskInspectionDeadline(deadline);
  assertStaticTaskPath(launcherPath);
  if (/\.(?:cmd|bat)$/i.test(launcherPath) && !startup) {
    return { scriptPath: launcherPath };
  }
  if (!/\.(?:vbs|cmd)$/i.test(launcherPath)) {
    throw new Error("Unsupported Scheduled Task action");
  }
  const content = await readFile(launcherPath, deadline);
  onLauncherContent?.(content, launcherPath);
  const cmd = /\.cmd$/i.test(launcherPath);
  const lines = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !(cmd ? /^rem /i.test(line) : line.startsWith("'")));
  if (cmd && lines[0]?.toLowerCase() === "@echo off") {
    lines.shift();
  }
  const body = lines.join("\n");
  if (cmd) {
    const args = parseCmdScriptCommandLine(/^start "" \/min (.+)$/i.exec(body)?.[1] ?? "");
    const scriptPath = args[3];
    if (
      args.length !== 4 ||
      ![getWindowsCmdExePath().toLowerCase(), "cmd.exe"].includes(args[0]?.toLowerCase() ?? "") ||
      args[1]?.toLowerCase() !== "/d" ||
      args[2]?.toLowerCase() !== "/c" ||
      !scriptPath ||
      !/\.cmd$/i.test(scriptPath) ||
      stripTrailingCmdRedirections(body) !== body
    ) {
      throw new Error("Unrecognized Startup launcher");
    }
    assertStaticTaskPath(scriptPath, INVALID_CMD_TARGET);
    return { scriptPath, content };
  }
  const current =
    /^Set shell = CreateObject\("WScript\.Shell"\)\n(?:shell\.Environment\("Process"\)\("OPENCLAW_WINDOWS_TASK_HIDDEN_LAUNCHER"\) = "wscript"\n)?WScript\.Quit shell\.Run\("((?:""|[^"])*)", 0, True\)$/i.exec(
      body,
    );
  const synchronous =
    /^WScript\.Quit CreateObject\("WScript\.Shell"\)\.Run\("((?:""|[^"])*)", 0, True\)$/i.exec(
      body,
    );
  const legacy = /^CreateObject\("WScript\.Shell"\)\.Run "((?:""|[^"])*)", 0, False$/i.exec(body);
  const quotedPath = (current ?? synchronous ?? legacy)?.[1]?.replaceAll('""', '"');
  if (!quotedPath || !/^"[^"]+\.cmd"$/i.test(quotedPath)) {
    throw new Error(startup ? "Unrecognized VBS Startup launcher" : INVALID_TASK_VBS);
  }
  const scriptPath = quotedPath.slice(1, -1);
  assertStaticTaskPath(scriptPath, startup ? INVALID_VBS_TARGET : INVALID_TASK_VBS_TARGET);
  return { scriptPath, content };
}

async function readTaskLaunchers(
  env: GatewayServiceEnv,
  actionPath?: string,
  onLauncherContent?: LauncherContentObserver,
  deadline?: number,
  readFile = readTaskFile,
) {
  const launchers: Array<{ pathname: string; scriptPath: string; content?: string }> = [];
  for (const pathname of actionPath === undefined ? resolveStartupEntryPaths(env) : [actionPath]) {
    try {
      launchers.push({
        pathname,
        ...(await readTaskLauncher(
          pathname,
          onLauncherContent,
          actionPath === undefined,
          deadline,
          readFile,
        )),
      });
    } catch (error) {
      if (actionPath !== undefined || !hasErrnoCode(error, "ENOENT")) {
        throw error;
      }
    }
  }
  if (
    new Set(launchers.map(({ scriptPath }) => path.win32.normalize(scriptPath).toLowerCase()))
      .size > 1
  ) {
    throw new Error(STARTUP_CONFLICT);
  }
  return launchers;
}

/**
 * Refusals raised while resolving the Task action. Each entry is a fixed string (never a
 * launcher path or its text), and every one of them means the action shape was rejected.
 */
const TASK_ACTION_SHAPE_REFUSALS = new Set([
  "Unsupported Scheduled Task action",
  INVALID_LAUNCHER_PATH,
  INVALID_WORKING_DIRECTORY,
  INVALID_VBS_TARGET,
  INVALID_CMD_TARGET,
  "Unrecognized Startup launcher",
  "Unrecognized VBS Startup launcher",
  INVALID_TASK_VBS,
  INVALID_TASK_VBS_TARGET,
  "Scheduled Task action cannot be inspected",
  "Scheduled Task launcher arguments cannot be inspected",
  "Scheduled Task executable arguments cannot be inspected",
  STARTUP_CONFLICT,
]);

/**
 * The shapes this inspector accepts, so an operator can compare what they have. CMD launchers
 * require doubled quotes around the inner script, matching the Arguments field Task Scheduler
 * stores for a quoted command.
 */
const ACCEPTED_TASK_ACTION_SHAPES =
  'one executable action: a native .exe; Program (paste the absolute path printed by PowerShell: Join-Path $env:SystemRoot System32\\cmd.exe) with Arguments /d /s /c ""<launcher>.cmd""; wscript.exe with Arguments "<launcher>.vbs"';

/**
 * Startup entries hold a generated one-line wrapper that starts the launcher script, so Task
 * action examples would describe a repair the Startup entry reader rejects.
 */
const ACCEPTED_STARTUP_ENTRY_SHAPES = 'start "" /min cmd.exe /d /c "<launcher>.cmd"';

function launcherRepairHint(reason: string, startup: boolean): string {
  const preserve = "Keep any WScript launcher marker in place.";
  switch (reason) {
    case STARTUP_CONFLICT:
      return "Verify the intended Gateway script and point both the CMD and VBS Startup entries to it.";
    case INVALID_TASK_VBS:
    case "Unrecognized VBS Startup launcher":
      return `${preserve} Restore the generated VBS wrapper structure. Remove extra statements and restore any missing shell setup or Run call. Use the absolute, literal path to the intended Gateway .cmd file and wait for it to finish (0, True).`;
    case INVALID_TASK_VBS_TARGET:
    case INVALID_VBS_TARGET:
      return `${preserve} Change only the Run target to the absolute, literal path to the intended Gateway .cmd file.`;
    default:
      return startup
        ? `Accepted Startup entry shapes: ${ACCEPTED_STARTUP_ENTRY_SHAPES}.`
        : `Accepted Scheduled Task action shapes: ${ACCEPTED_TASK_ACTION_SHAPES}.`;
  }
}

type TaskCommandOptions = GatewayServiceReadOptions & {
  onLauncherContent?: LauncherContentObserver;
  profileScope?: "registered";
  deadline?: number;
};

export function readScheduledTaskCommand(env: GatewayServiceEnv, options?: TaskCommandOptions) {
  return readSelectedTaskCommand(env, options);
}

export async function inspectWindowsInvokingTaskDefinition(
  env: GatewayServiceEnv,
  deadline: number,
) {
  assertTaskInspectionDeadline(deadline);
  const { openScheduledTaskDefinitionSession } = await import("./schtasks-definition-session.js");
  await using session = await openScheduledTaskDefinitionSession(deadline, resolveTaskName(env));
  const opening = session.tasks[0];
  const missingPaths =
    !opening &&
    (await areScheduledTaskDefinitionPathsAbsent(
      () => resolveLiteralScheduledTaskDefinitionPaths(env),
      deadline,
    ));
  const [current] = await session.readClosing();
  if (opening && !current) {
    throw new Error("Scheduled Task registration disappeared during inspection.");
  }
  const readObservedCommand: GatewayService["readCommand"] | undefined = current
    ? (selected, options) => readSelectedTaskCommand(selected, { ...options, deadline }, current)
    : undefined;
  return { absent: !current && missingPaths, readObservedCommand };
}

async function readSelectedTaskCommand(
  env: GatewayServiceEnv,
  options?: TaskCommandOptions,
  task?: ScheduledTaskSnapshot,
): Promise<GatewayServiceCommandConfig | null> {
  try {
    const command = await readWindowsTaskCommand({ kind: "scheduled-task", env, task }, options);
    options?.onCommandInspection?.(command ? { kind: "present", command } : { kind: "absent" });
    return command;
  } catch (error) {
    options?.onCommandInspection?.({ kind: "unavailable", error });
    throw error;
  }
}

export async function readStartupEntryCommand(
  startupEntryPath: string,
  options?: Pick<GatewayServiceReadOptions, "onEffectiveExecutable"> & {
    onLauncherContent?: LauncherContentObserver;
    deadline?: number;
  },
): Promise<GatewayServiceCommandConfig> {
  const command = await readWindowsTaskCommand(
    { kind: "startup-entry", path: startupEntryPath },
    { ...options, requireEffective: true },
  );
  if (!command) {
    throw new Error("Startup service command could not be inspected.");
  }
  return command;
}

export function readInventoriedScheduledTaskCommand(
  env: GatewayServiceEnv,
  task: ScheduledTaskSnapshot,
  deadline: number,
  readFile: typeof readTaskFile,
  onLauncherContent: LauncherContentObserver,
): Promise<GatewayServiceCommandConfig | null> {
  return readWindowsTaskCommand(
    { kind: "inventory-task", env, task, readFile },
    {
      deadline,
      onLauncherContent,
      requireEffective: true,
      requireLoaded: true,
      profileScope: "registered",
    },
  );
}

async function readWindowsTaskCommand(
  target:
    | { kind: "scheduled-task"; env: GatewayServiceEnv; task?: ScheduledTaskSnapshot }
    | {
        kind: "inventory-task";
        env: GatewayServiceEnv;
        task: ScheduledTaskSnapshot;
        readFile: typeof readTaskFile;
      }
    | { kind: "startup-entry"; path: string },
  options?: GatewayServiceReadOptions & {
    onLauncherContent?: LauncherContentObserver;
    profileScope?: "registered";
    deadline?: number;
  },
): Promise<GatewayServiceCommandConfig | null> {
  const env = target.kind === "startup-entry" ? {} : target.env;
  const readFile = target.kind === "inventory-task" ? target.readFile : readTaskFile;
  const startupEntryPath = target.kind === "startup-entry" ? target.path : undefined;
  let startupEntry = startupEntryPath !== undefined;
  const requireEffective = options?.requireEffective || options?.requireLoaded;
  const inspectionFailureMessage =
    startupEntryPath !== undefined
      ? "Startup service command could not be inspected."
      : "Effective Scheduled Task service command could not be inspected.";
  // A refused action shape is a closed, fixed string, so naming it on the surface message
  // cannot leak a launcher path, its arguments, or a credential.
  let refusedActionShape: string | undefined;
  const launcherParseError = (
    lineNumber: number,
    reason:
      | "multiple commands"
      | "invalid environment assignment"
      | "ambiguous command"
      | "dynamic command"
      | "ambiguous working directory",
  ) => {
    const error = new ServiceInspectionError(undefined);
    error.message = `${inspectionFailureMessage} Launcher line ${lineNumber}: ${reason}. Review the launcher and use literal values with a single Gateway command before retrying.`;
    return error;
  };
  const timeoutDeadline =
    options?.timeoutMs === undefined ? undefined : performance.now() + options.timeoutMs;
  const deadline =
    options?.deadline === undefined
      ? timeoutDeadline
      : timeoutDeadline === undefined
        ? options.deadline
        : Math.min(options.deadline, timeoutDeadline);
  const remainingTimeout = () =>
    deadline === undefined ? undefined : deadline - performance.now();
  const assertInspectionDeadline = () => assertTaskInspectionDeadline(deadline);
  try {
    assertInspectionDeadline();
    const taskName = resolveTaskName(env);
    const registered =
      target.kind !== "startup-entry" && target.task
        ? { ...target.task, status: "found" as const }
        : target.kind === "scheduled-task" && options?.requireLoaded
          ? probeScheduledTaskState(taskName, remainingTimeout(), deadline)
          : undefined;
    if (registered?.status === "unknown") {
      throw new ScheduledTaskInspectionError(registered);
    }
    assertInspectionDeadline();
    const assertCommandProfile = (command: GatewayServiceCommandConfig) => {
      if (!registered || options?.profileScope === "registered") {
        return;
      }
      const profile = resolveWindowsServiceCommandProfile(command);
      if (
        profile.kind === "unavailable" ||
        profile.profile !==
          (normalizeProfileName(resolveEnvironmentValue(env, "OPENCLAW_PROFILE", "win32")) ??
            "default")
      ) {
        throw new Error("Scheduled Task selector changed during inspection");
      }
    };
    const action = registered?.status === "found" ? registered.actions?.[0] : undefined;
    if (
      registered?.status === "found" &&
      normalizeWindowsTaskIdentity(registered.taskPath ?? "") ===
        normalizeWindowsTaskIdentity(taskName) &&
      registered.actions &&
      registered.actions.length > 1 &&
      options?.onLauncherContent
    ) {
      for (const candidate of registered.actions) {
        if (candidate.type !== 0) {
          continue;
        }
        const argv = [
          candidate.path,
          ...splitArgsPreservingQuotes(candidate.arguments, { escapeMode: "backslash-quote-only" }),
        ];
        for (const pathname of argv.filter((arg) => /\.(?:bat|cmd|vbs)$/i.test(arg))) {
          try {
            assertStaticTaskPath(pathname);
            const scriptPath = /\.bat$/i.test(pathname)
              ? pathname
              : (
                  await readTaskLauncher(
                    pathname,
                    options.onLauncherContent,
                    false,
                    deadline,
                    readFile,
                  )
                ).scriptPath;
            options.onLauncherContent(await readFile(scriptPath, deadline), scriptPath);
          } catch {
            assertInspectionDeadline();
          }
        }
      }
    }
    if (
      registered?.status === "found" &&
      (!registered.taskPath ||
        normalizeWindowsTaskIdentity(registered.taskPath) !==
          normalizeWindowsTaskIdentity(taskName) ||
        registered.actions?.length !== 1 ||
        action?.type !== 0)
    ) {
      throw new Error("Scheduled Task action cannot be inspected");
    }
    if (action?.workingDirectory) {
      assertStaticTaskPath(action.workingDirectory, INVALID_WORKING_DIRECTORY);
    }
    const cmdLauncher = action && resolveCmdActionLauncher(action, env);
    const wscriptLauncher =
      action &&
      ["wscript.exe", getWindowsSystem32ExePath("wscript.exe", env).toLowerCase()].includes(
        action.path.toLowerCase(),
      )
        ? /^"([^"%\r\n]+\.vbs)"$/i.exec(action.arguments.trim())?.[1]
        : undefined;
    const registeredLauncher = cmdLauncher ?? wscriptLauncher;
    const directExecutable = action && !registeredLauncher && /\.exe$/i.test(action.path);
    if (action && !directExecutable && !registeredLauncher && action.arguments.trim()) {
      throw new Error("Scheduled Task launcher arguments cannot be inspected");
    }
    startupEntry ||= registered?.status === "missing";
    const captureLaunchers = async (onContent?: LauncherContentObserver) =>
      startupEntryPath !== undefined
        ? [
            {
              pathname: startupEntryPath,
              ...(await readTaskLauncher(startupEntryPath, onContent, true, deadline, readFile)),
            },
          ]
        : readTaskLaunchers(env, registeredLauncher ?? action?.path, onContent, deadline, readFile);
    const launchers =
      (registered && !directExecutable) || startupEntryPath !== undefined
        ? await captureLaunchers(options?.onLauncherContent)
        : undefined;
    if (directExecutable) {
      assertStaticTaskPath(action.path);
      const argumentsText = action.arguments.trim();
      if (
        /[%\r\n\0]|\\"/.test(argumentsText) ||
        (argumentsText &&
          !/^(?:"[^"]+"|[^\s"]+)(?:[ \t]+(?:"[^"]+"|[^\s"]+))*$/.test(argumentsText))
      ) {
        throw new Error("Scheduled Task executable arguments cannot be inspected");
      }
      assertInspectionDeadline();
      const command = {
        programArguments: [action.path, ...splitArgsPreservingQuotes(argumentsText)],
        ...(action.workingDirectory ? { workingDirectory: action.workingDirectory } : {}),
      };
      assertCommandProfile(command);
      options?.onEffectiveExecutable?.(action.path);
      return command;
    }
    if (launchers?.length === 0) {
      assertInspectionDeadline();
      return null;
    }
    const scriptPath = launchers?.[0]?.scriptPath ?? resolveTaskScriptPath(env);
    const content = await readFile(scriptPath, deadline);
    options?.onLauncherContent?.(content, scriptPath);
    let workingDirectory = "";
    let commandLine = "";
    const environment: Record<string, string> = {};
    for (const [lineIndex, rawLine] of content.split(/\r?\n/).entries()) {
      const line = rawLine.trim();
      if (!line) {
        continue;
      }
      const lower = normalizeLowercaseStringOrEmpty(line);
      if (lower.startsWith("rem ")) {
        continue;
      }
      if (commandLine) {
        if (requireEffective) {
          throw launcherParseError(lineIndex + 1, "multiple commands");
        }
        break;
      }
      if (lower === "@echo off") {
        continue;
      }
      if (line === DIRECT_TASK_LAUNCHER_MARKER) {
        continue;
      }
      if (lower.startsWith("set ")) {
        const assignment = parseCmdSetAssignment(rawLine.trimStart().slice(4), requireEffective);
        if (!assignment && requireEffective) {
          throw launcherParseError(lineIndex + 1, "invalid environment assignment");
        }
        if (assignment) {
          environment[assignment.key] = assignment.value;
        }
        continue;
      }
      const parsedCommand = lower.startsWith("cd /d ") ? line : stripTrailingCmdRedirections(line);
      if (parsedCommand === null && requireEffective) {
        throw launcherParseError(lineIndex + 1, "ambiguous command");
      }
      const effectiveLine = parsedCommand ?? line;
      if (requireEffective && /[%!]/.test(effectiveLine.replace(/%%|\^!/g, ""))) {
        throw launcherParseError(lineIndex + 1, "dynamic command");
      }
      if (lower.startsWith("cd /d ")) {
        const cdArguments = parseCmdScriptCommandLine(line);
        if (
          requireEffective &&
          (stripTrailingCmdRedirections(line) !== line || cdArguments.length !== 3)
        ) {
          throw launcherParseError(lineIndex + 1, "ambiguous working directory");
        }
        workingDirectory = cdArguments[2] ?? "";
        continue;
      }
      commandLine = effectiveLine;
    }
    if (!commandLine) {
      throw new Error("Missing Scheduled Task command");
    }
    const programArguments = parseCmdScriptCommandLine(commandLine).filter(
      (argument) => argument !== WINDOWS_TASK_SUPERVISOR_FLAG,
    );
    if (requireEffective && programArguments.length === 0) {
      throw new Error("Missing Scheduled Task command");
    }
    assertInspectionDeadline();
    assertCommandProfile({ programArguments, environment });
    if (
      (registered || startupEntryPath !== undefined) &&
      ((registered &&
        environment.OPENCLAW_WINDOWS_TASK_NAME &&
        normalizeWindowsTaskIdentity(environment.OPENCLAW_WINDOWS_TASK_NAME) !==
          normalizeWindowsTaskIdentity(taskName)) ||
        (environment.OPENCLAW_TASK_SCRIPT &&
          path.win32.normalize(environment.OPENCLAW_TASK_SCRIPT).toLowerCase() !==
            path.win32.normalize(scriptPath).toLowerCase()))
    ) {
      throw new Error("Scheduled Task selector changed during inspection");
    }
    const managedDefinition: GatewayServiceCommandSnapshot = {
      programArguments,
      ...(workingDirectory ? { workingDirectory } : {}),
      ...(Object.keys(environment).length > 0
        ? {
            environment,
            environmentValueSources: Object.fromEntries(
              Object.keys(environment).map((key) => [key, "inline"]),
            ),
          }
        : {}),
    };
    if (requireEffective && programArguments[0]) {
      options?.onEffectiveExecutable?.(programArguments[0]);
    }
    return {
      ...managedDefinition,
      ...(action?.workingDirectory
        ? {
            workingDirectory: workingDirectory || action.workingDirectory,
            managedDefinition,
            managedOverrides:
              cmdLauncher &&
              path.win32.resolve(action.workingDirectory).toLowerCase() ===
                path.win32.resolve(path.win32.dirname(scriptPath)).toLowerCase()
                ? {}
                : { launcher: "working-directory" },
          }
        : {}),
      sourcePath: scriptPath,
      ...(startupEntryPath !== undefined
        ? { definitionPaths: [startupEntryPath, scriptPath] }
        : {}),
      ...(registered?.status === "missing" && launchers
        ? { startupEntryPaths: launchers.map(({ pathname }) => pathname) }
        : {}),
    };
  } catch (error) {
    if (error instanceof ServiceInspectionError) {
      throw error;
    }
    if (error instanceof Error && TASK_ACTION_SHAPE_REFUSALS.has(error.message)) {
      refusedActionShape = error.message;
    }
    if (!requireEffective) {
      return null;
    }
    if (
      options?.allowMissingDefinition &&
      target.kind === "scheduled-task" &&
      hasErrnoCode(error, "ENOENT") &&
      (await hasOrphanedGatewayLauncher(env, deadline))
    ) {
      assertInspectionDeadline();
      return null;
    }
    const remaining = deadline === undefined ? undefined : deadline - performance.now();
    if (
      target.kind === "scheduled-task" &&
      hasErrnoCode(error, "ENOENT") &&
      (remaining === undefined || remaining > 0) &&
      (await isScheduledTaskDefinitionAbsent({
        taskName: resolveTaskName(env),
        resolveDefinitionPaths: () => resolveScheduledTaskDefinitionPaths(env),
        deadline,
      }).catch((inspectionError: unknown) => {
        if (inspectionError instanceof ServiceInspectionError) {
          throw inspectionError;
        }
        return false;
      })) &&
      (deadline === undefined || performance.now() < deadline)
    ) {
      return null;
    }
  }
  // Native failures can contain raw service credentials; expose only the closed diagnostic.
  if (!refusedActionShape) {
    throw new Error(inspectionFailureMessage);
  }
  const subject = startupEntry ? "startup entry" : "task action";
  const guidance = `The ${subject} was refused: ${refusedActionShape}. ${launcherRepairHint(refusedActionShape, startupEntry)}`;
  const error = new ServiceInspectionError(undefined);
  error.message = `${inspectionFailureMessage} ${guidance}`;
  throw error;
}

function createLauncherScriptLines(
  description: string | undefined,
  kind: "Task" | "Startup launcher" | "Hidden launcher",
): string[] {
  const hidden = kind === "Hidden launcher";
  const lines = hidden ? [] : ["@echo off"];
  const trimmedDescription = description?.trim();
  if (trimmedDescription) {
    assertNoCmdLineBreak(trimmedDescription, `${kind} description`);
    lines.push(`${hidden ? "'" : "rem"} ${trimmedDescription}`);
  }
  return lines;
}

export function buildTaskScript({
  description,
  programArguments,
  workingDirectory,
  environment,
}: GatewayServiceRenderArgs): string {
  const lines = createLauncherScriptLines(description, "Task");
  if (workingDirectory) {
    lines.push(`cd /d ${quoteCmdScriptArg(workingDirectory)}`);
  }
  if (environment) {
    for (const [key, value] of Object.entries(environment)) {
      if (
        value === undefined ||
        (!value && key.toUpperCase() !== "NODE_OPTIONS") ||
        key.toUpperCase() === "PATH" ||
        key.toUpperCase() === WINDOWS_TASK_LAUNCHER_ENV
      ) {
        continue;
      }
      lines.push(renderCmdSetAssignment(key, value));
    }
  }
  let commandArguments = programArguments;
  if (environment?.OPENCLAW_SERVICE_KIND === "gateway") {
    if (
      !programArguments.some((argument) => /(?:^|[\\/])openclaw-launcher\.mjs$/iu.test(argument))
    ) {
      commandArguments = [...programArguments, WINDOWS_TASK_SUPERVISOR_FLAG];
    }
    lines.push(DIRECT_TASK_LAUNCHER_MARKER);
  }
  lines.push(
    `${commandArguments.map((argument) => quoteCmdScriptArg(argument)).join(" ")} ${STDIN_NUL_REDIRECT}`,
  );
  return `${lines.join("\r\n")}\r\n`;
}

export function buildStartupLauncherScript(params: {
  description?: string;
  scriptPath: string;
}): string {
  const lines = createLauncherScriptLines(params.description, "Startup launcher");
  lines.push(
    `start "" /min ${quoteCmdScriptArg(getWindowsCmdExePath())} /d /c ${quoteCmdScriptArg(params.scriptPath)}`,
  );
  return `${lines.join("\r\n")}\r\n`;
}

export async function findExistingGatewayStartupEntry(
  env: GatewayServiceEnv,
  scriptPath: string,
): Promise<string | undefined> {
  const file = resolveStartupEntryPath(env, "cmd");
  if (!(await fs.lstat(file).catch(ignoreMissingPath))) {
    return undefined;
  }
  const companion = resolveStartupEntryPath(env, "vbs");
  if (await fs.lstat(companion).catch(ignoreMissingPath)) {
    return companion;
  }
  return (await matchesGatewayStartupEntry(env, file, scriptPath).catch(() => false))
    ? file
    : undefined;
}

async function matchesGatewayStartupEntry(
  env: GatewayServiceEnv,
  file: string,
  scriptPath: string,
): Promise<boolean> {
  const { buffer: contents } = await readRegularFile({ filePath: file });
  const text = decodeWindowsLauncherScript({ buffer: contents });
  const hidden = file.endsWith(".vbs");
  const comment = text.split("\r\n", 2)[hidden ? 0 : 1] ?? "";
  const unversioned = comment.replace(
    /( \(|, )v\d+\.\d+\.\d+(?:-[\w.-]+)?\)$/u,
    (_suffix, prefix: string) => (prefix === ", " ? ")" : ""),
  );
  const prefix = hidden ? "' " : "rem ";
  if (unversioned !== `${prefix}${resolveGatewayServiceDescription({ env })}`) {
    return false;
  }
  const description = comment.slice(prefix.length);
  if (hidden) {
    return [true, false].some((taskSupervisor) =>
      contents.equals(
        encodeWindowsLauncherScript({
          format: "vbs",
          content: buildHiddenLauncherScript({ description, scriptPath, taskSupervisor }),
        }),
      ),
    );
  }
  const historical = `@echo off\r\n${comment}\r\nstart "" /min cmd.exe /d /c ${quoteCmdScriptArg(scriptPath)}\r\n`;
  if (contents.equals(Buffer.from(historical))) {
    return true;
  }
  const current = buildStartupLauncherScript({ description, scriptPath });
  return (
    text === current &&
    contents.equals(encodeWindowsLauncherScript({ format: "cmd", content: current }))
  );
}

export async function managedGatewayStartupEntries(env: GatewayServiceEnv, scriptPath: string) {
  const entries: string[] = [];
  for (const file of resolveStartupEntryPaths(env)) {
    if (!(await fs.lstat(file).catch(ignoreMissingPath))) {
      continue;
    }
    if (!(await matchesGatewayStartupEntry(env, file, scriptPath))) {
      return undefined;
    }
    entries.push(file);
  }
  return entries;
}

export async function hasOrphanedGatewayLauncher(
  env: GatewayServiceEnv,
  deadline?: number,
): Promise<boolean> {
  const scriptPath = resolveTaskScriptPath(env);
  if (await fs.lstat(scriptPath).catch(ignoreMissingPath)) {
    return false;
  }
  const entries = await managedGatewayStartupEntries(env, scriptPath);
  if (!entries) {
    return false;
  }
  const task = probeScheduledTaskState(
    resolveTaskName(env),
    deadline === undefined ? undefined : deadline - performance.now(),
    deadline,
  );
  if (task.status !== "found") {
    return task.status === "missing" && entries.length > 0;
  }
  const action = task.actions?.length === 1 ? task.actions[0] : undefined;
  if (action?.type !== 0 || task.state !== 3) {
    return false;
  }
  const launcher =
    resolveCmdActionLauncher(action, env) ?? (action.arguments.trim() ? "" : action.path);
  return (
    path.win32.normalize(launcher).toLowerCase() === path.win32.normalize(scriptPath).toLowerCase()
  );
}

function quoteVbsString(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

export function buildHiddenLauncherScript(params: {
  description?: string;
  scriptPath: string;
  taskSupervisor?: boolean;
}): string {
  const lines = createLauncherScriptLines(params.description, "Hidden launcher");
  lines.push('Set shell = CreateObject("WScript.Shell")');
  if (params.taskSupervisor) {
    lines.push(
      `shell.Environment("Process")("${WINDOWS_TASK_LAUNCHER_ENV}") = "${WINDOWS_TASK_LAUNCHER_ACTIVE}"`,
    );
  }
  lines.push(`WScript.Quit shell.Run(${quoteVbsString(`"${params.scriptPath}"`)}, 0, True)`);
  return `${lines.join("\r\n")}\r\n`;
}

export { encodeWindowsLauncherScript, resolveTaskScriptPath };
