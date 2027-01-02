import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import {
  isRegularFile,
  resolveExecutableFromPathEnv,
  resolveExecutablePathCandidate,
} from "../infra/executable-path.js";
import { resolveEnvironmentValue } from "../infra/process-env.js";
import { resolveRuntimeDependencyEntrypointUrlFromDirectory } from "../infra/runtime-process-dependency-url.js";
import { getWindowsCmdExePath } from "../infra/windows-install-roots.js";

const WINDOWS_PACKAGE_MANAGER_SHIMS = ["npm", "pnpm", "yarn", "npx"] as const;
const WINDOWS_UNSAFE_CMD_CHARS_RE = /[&|<>%\r\n]/;

function resolveNpmArgvForWindows(argv: string[]): string[] | null {
  if (process.platform !== "win32" || argv.length === 0) {
    return null;
  }
  const command = argv[0] ?? "";
  const basename = normalizeLowercaseStringOrEmpty(command).replace(/\.(cmd|bat)$/, "");
  const entryName = basename === "npx" ? "npx" : basename === "npm" ? "npm" : null;
  if (!entryName) {
    return null;
  }
  const cliPath = fileURLToPath(
    resolveRuntimeDependencyEntrypointUrlFromDirectory(
      entryName,
      path.join(path.dirname(process.execPath), "node_modules", "npm", "bin"),
    ),
  );
  if (fs.existsSync(cliPath)) {
    return [process.execPath, cliPath, ...argv.slice(1)];
  }
  const extension = normalizeLowercaseStringOrEmpty(path.extname(command));
  return [extension ? command : `${command}.cmd`, ...argv.slice(1)];
}

function createWindowsCommandNotFoundError(command: string): NodeJS.ErrnoException {
  const error = new Error(`spawn ${command} ENOENT`) as NodeJS.ErrnoException;
  error.code = "ENOENT";
  error.path = command;
  error.syscall = `spawn ${command}`;
  return error;
}

export function resolveWindowsCommandFromCwdOrPath(params: {
  command: string;
  cwd?: string;
  env: NodeJS.ProcessEnv;
  useCache?: boolean;
}): string | undefined {
  const hasPathSeparator = params.command.includes("/") || params.command.includes("\\");
  if (hasPathSeparator) {
    const candidate = resolveExecutablePathCandidate(params.command, {
      cwd: params.cwd,
      env: params.env,
    });
    if (!candidate) {
      return undefined;
    }
    if (path.extname(candidate)) {
      return isRegularFile(candidate) ? candidate : undefined;
    }
    return resolveExecutableFromPathEnv(
      path.basename(candidate),
      path.dirname(candidate),
      params.env,
      { includeExtensionless: false, useCache: params.useCache },
    );
  }
  const cwd = params.cwd && params.cwd.trim() ? params.cwd : process.cwd();
  const pathValue =
    resolveEnvironmentValue(params.env, "PATH") ??
    resolveEnvironmentValue(process.env, "PATH") ??
    "";
  const pathEntries = pathValue
    .split(";")
    .map((entry) => entry.replace(/^"(.*)"$/, "$1").trim())
    .filter(Boolean)
    .map((entry) => (path.isAbsolute(entry) ? entry : path.resolve(cwd, entry)));
  return resolveExecutableFromPathEnv(params.command, pathEntries.join(";"), params.env, {
    includeExtensionless: false,
    useCache: params.useCache,
  });
}

function resolveSupportedWindowsCommand(params: {
  command: string;
  cwd?: string;
  env: NodeJS.ProcessEnv;
}): string {
  if (process.platform !== "win32") {
    return params.command;
  }
  let resolved = resolveWindowsCommandFromCwdOrPath(params);
  const shimmedCommand = resolveWindowsCommandShim({
    command: params.command,
    cmdCommands: ["corepack", "pnpm", "yarn"],
  });
  if (!resolved && shimmedCommand !== params.command) {
    resolved = resolveWindowsCommandFromCwdOrPath({ ...params, command: shimmedCommand });
  }
  if (!resolved) {
    throw createWindowsCommandNotFoundError(params.command);
  }
  const extension = normalizeLowercaseStringOrEmpty(path.extname(resolved));
  if ([".exe", ".com", ".cmd", ".bat"].includes(extension)) {
    return resolved;
  }
  throw new Error(
    `Unsupported Windows command extension ${JSON.stringify(extension || "<none>")} for ${JSON.stringify(params.command)}; use an explicit executable or shell wrapper.`,
  );
}

export function resolveSafeChildProcessInvocation(params: {
  argv: string[];
  cwd?: string | URL;
  env: NodeJS.ProcessEnv;
  windowsVerbatimArguments?: boolean;
}): {
  args: string[];
  command: string;
  usesWindowsExitCodeShim: boolean;
  windowsHide: true;
  windowsVerbatimArguments?: boolean;
} {
  const finalArgv = resolveNpmArgvForWindows(params.argv) ?? params.argv;
  const cwd = params.cwd instanceof URL ? fileURLToPath(params.cwd) : params.cwd;
  const resolvedCommand = resolveSupportedWindowsCommand({
    command: finalArgv[0] ?? "",
    cwd,
    env: params.env,
  });
  const useCmdWrapper = isWindowsBatchCommand(resolvedCommand);
  const command = useCmdWrapper
    ? resolveSupportedWindowsCommand({
        command: resolveTrustedWindowsCmdExe(),
        cwd,
        env: params.env,
      })
    : resolvedCommand;

  return {
    command,
    args: useCmdWrapper
      ? ["/d", "/s", "/c", buildWindowsCmdExeCommandLine(resolvedCommand, finalArgv.slice(1))]
      : finalArgv.slice(1),
    usesWindowsExitCodeShim:
      process.platform === "win32" && (useCmdWrapper || finalArgv !== params.argv),
    windowsHide: true,
    windowsVerbatimArguments: useCmdWrapper ? true : params.windowsVerbatimArguments,
  };
}

export function isWindowsBatchCommand(
  resolvedCommand: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== "win32") {
    return false;
  }
  const ext = normalizeLowercaseStringOrEmpty(path.extname(resolvedCommand));
  return ext === ".cmd" || ext === ".bat";
}

export function buildWindowsCmdExeCommandLine(command: string, args: readonly string[]): string {
  const escaped = [command, ...args].map((arg) => {
    if (WINDOWS_UNSAFE_CMD_CHARS_RE.test(arg)) {
      throw new Error(
        `Unsafe Windows cmd.exe argument detected: ${JSON.stringify(arg)}. ` +
          "Pass an explicit shell-wrapper argv at the call site instead.",
      );
    }
    const quoted = arg
      .replace(/\\+/g, (backslashes, offset) => {
        const next = arg[offset + backslashes.length];
        return next === '"' || next === undefined ? backslashes.repeat(2) : backslashes;
      })
      .replace(/"/g, '""');
    return `"${quoted}"`;
  });
  return `"${escaped.join(" ")}"`;
}

export function resolveTrustedWindowsCmdExe(platform: NodeJS.Platform = process.platform): string {
  if (platform !== "win32") {
    return "cmd.exe";
  }
  return getWindowsCmdExePath();
}

export function resolveWindowsChildCommand(
  command: string,
  candidate: { resolution: string; command: string },
): string {
  return candidate.resolution === "direct" && candidate.command === command
    ? resolveWindowsCommandShim({ command, cmdCommands: WINDOWS_PACKAGE_MANAGER_SHIMS })
    : candidate.command;
}

function resolveWindowsCommandShim(params: {
  command: string;
  cmdCommands: readonly string[];
}): string {
  if (process.platform !== "win32") {
    return params.command;
  }
  const basename = normalizeLowercaseStringOrEmpty(path.basename(params.command));
  if (path.extname(basename)) {
    return params.command;
  }
  if (params.cmdCommands.includes(basename)) {
    return `${params.command}.cmd`;
  }
  return params.command;
}
