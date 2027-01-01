import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { AnsiSequenceStripper } from "../../packages/terminal-core/src/ansi-sequences.js";
import { stripAnsiForStreamChunk } from "../../packages/terminal-core/src/ansi.js";
import type { ExecTarget } from "../infra/exec-approvals-core.js";
import {
  isExecutableFile,
  isExecutableFileAsync,
  resolveExecutableFromPathEnv,
  resolveExecutableFromPathEnvAsync,
} from "../infra/executable-path.js";
import { pruneMapToMaxSize } from "../infra/map-size.js";
import { pendingLoginShell } from "../infra/shell-env.js";
import {
  matchRestrictedShellWrite,
  readRestrictedShellWrites,
  reconcileRestrictedShellWrites,
} from "../state/restricted-shell-write.js";
import { getBinDir } from "./config.js";
import { assertShellOutsideWorkspaceWriters, GatewayShellError } from "./workspace-write-scope.js";

type ShellConfig = {
  shell: string;
  args: string[];
  commandTransport: "argv" | "stdin";
};

type ShellCommandInvocation =
  | { argv: [string, ...string[]]; input?: undefined; stdin: "ignore" }
  | { argv: [string, ...string[]]; input: string; stdin: "pipe" };

function createArgvShellConfig(shell: string, args: string[]): ShellConfig {
  return { shell, args, commandTransport: "argv" };
}

function shellPathExists(candidate: string): Promise<boolean> {
  return fsp.access(candidate).then(
    () => true,
    () => false,
  );
}

async function resolvePowerShellPath(): Promise<string> {
  const programFiles = process.env.ProgramFiles || process.env.PROGRAMFILES || "C:\\Program Files";
  const pwsh7 = path.join(programFiles, "PowerShell", "7", "pwsh.exe");
  if (await shellPathExists(pwsh7)) {
    return pwsh7;
  }

  const programW6432 = process.env.ProgramW6432;
  if (programW6432 && programW6432 !== programFiles) {
    const pwsh7Alt = path.join(programW6432, "PowerShell", "7", "pwsh.exe");
    if (await shellPathExists(pwsh7Alt)) {
      return pwsh7Alt;
    }
  }

  const pwshInPath = await resolveShellFromPathAsync("pwsh");
  if (pwshInPath) {
    return pwshInPath;
  }

  const systemRoot = process.env.SystemRoot || process.env.WINDIR;
  if (systemRoot) {
    const candidate = path.join(
      systemRoot,
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    );
    if (await shellPathExists(candidate)) {
      return candidate;
    }
  }
  return "powershell.exe";
}

const NON_INTERACTIVE_SHELLS = new Set(["false", "nologin"]);

function getPosixShellArgs(shellPath: string): string[] {
  switch (path.basename(shellPath)) {
    case "bash":
      return ["--noprofile", "--norc", "-c"];
    case "zsh":
      return ["-f", "-c"];
    case "fish":
      return ["--no-config", "-c"];
    default:
      return ["-c"];
  }
}

function resolveWindowsBashPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const candidates = [env.ProgramFiles, env["ProgramFiles(x86)"]]
    .filter((dir): dir is string => Boolean(dir?.trim()))
    .map((dir) => path.join(dir, "Git", "bin", "bash.exe"));
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return resolveShellFromPath("bash.exe", env) ?? resolveShellFromPath("bash", env);
}

const WINDOWS_GIT_BASH_CACHE_LIMIT = 16;
const windowsGitBashUsrBinCache = new Map<string, string | undefined>();
let defaultWindowsGitBashUsrBinResolved = false;
let defaultWindowsGitBashUsrBin: string | undefined;

function resolveWindowsGitBashUsrBin(shellPath: string): string | undefined {
  const cacheKey = path.resolve(shellPath).toLowerCase();
  if (windowsGitBashUsrBinCache.has(cacheKey)) {
    return windowsGitBashUsrBinCache.get(cacheKey);
  }

  const normalized = path.normalize(shellPath);
  const shellName = path.basename(normalized).toLowerCase();
  const binDir = path.dirname(normalized);
  let gitRoot: string | undefined;
  if (
    (shellName === "bash.exe" || shellName === "bash") &&
    path.basename(binDir).toLowerCase() === "bin"
  ) {
    const parent = path.dirname(binDir);
    gitRoot = path.basename(parent).toLowerCase() === "usr" ? path.dirname(parent) : parent;
  }

  const usrBin = gitRoot ? path.join(gitRoot, "usr", "bin") : undefined;
  const resolved =
    gitRoot &&
    fs.existsSync(path.join(gitRoot, "cmd", "git.exe")) &&
    usrBin &&
    fs.existsSync(usrBin)
      ? usrBin
      : undefined;
  pruneMapToMaxSize(windowsGitBashUsrBinCache, WINDOWS_GIT_BASH_CACHE_LIMIT - 1);
  windowsGitBashUsrBinCache.set(cacheKey, resolved);
  return resolved;
}

function getWindowsGitBashUsrBin(shellPath?: string): string | undefined {
  if (process.platform !== "win32") {
    return undefined;
  }
  if (shellPath) {
    return resolveWindowsGitBashUsrBin(shellPath);
  }
  if (!defaultWindowsGitBashUsrBinResolved) {
    defaultWindowsGitBashUsrBinResolved = true;
    const resolvedShell = resolveWindowsBashPath();
    defaultWindowsGitBashUsrBin = resolvedShell
      ? resolveWindowsGitBashUsrBin(resolvedShell)
      : undefined;
  }
  return defaultWindowsGitBashUsrBin;
}

function isLegacyWslBashPath(shellPath: string): boolean {
  const normalized = shellPath.replace(/\//g, "\\").toLowerCase();
  return /(?:^|\\)windows\\(?:system32|sysnative)\\bash\.exe$/.test(normalized);
}

function resolveBashCommandConfig(shell: string): ShellConfig {
  if (isLegacyWslBashPath(shell)) {
    return { shell, args: ["-s"], commandTransport: "stdin" };
  }
  return createArgvShellConfig(
    shell,
    process.platform === "win32" ? ["-c"] : getPosixShellArgs(shell),
  );
}

export function buildShellCommandInvocation(
  command: string,
  config: ShellConfig,
): ShellCommandInvocation {
  if (config.commandTransport === "stdin") {
    return { argv: [config.shell, ...config.args], input: command, stdin: "pipe" };
  }
  return { argv: [config.shell, ...config.args, command], stdin: "ignore" };
}

export async function getShellConfig(): Promise<ShellConfig> {
  if (process.platform === "win32") {
    return createArgvShellConfig(await resolvePowerShellPath(), [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
    ]);
  }

  const envShell = process.env.SHELL?.trim();
  const envShellName = envShell ? path.basename(envShell) : "";
  let shell =
    envShell && envShellName !== "fish" && !NON_INTERACTIVE_SHELLS.has(envShellName)
      ? envShell
      : undefined;
  shell ??=
    (await resolveShellFromPathAsync("bash")) ??
    (await resolveShellFromPathAsync("sh")) ??
    (envShellName === "fish" ? envShell : undefined) ??
    "sh";
  return createArgvShellConfig(shell, getPosixShellArgs(shell));
}

const shellDrift =
  "The Gateway shell changed before launch. Check the shell installation and retry.";

const evidenceUnavailable =
  "Cannot verify file tool changes to the Gateway shell. Check Gateway storage and retry.";

export async function readGatewayShellWrites(file?: string) {
  try {
    const writes = await readRestrictedShellWrites();
    if (!writes.length) {
      return writes;
    }
    const selected = file ?? pendingLoginShell();
    return selected ? await reconcileRestrictedShellWrites(writes, selected) : writes;
  } catch {
    throw new GatewayShellError(evidenceUnavailable);
  }
}

export function checkGatewayShellFile(
  file: string,
  writes: Awaited<ReturnType<typeof readGatewayShellWrites>> = [],
) {
  try {
    const realPath = fs.realpathSync.native(file);
    const stat = fs.statSync(realPath, { bigint: true });
    if (!stat.isFile()) {
      throw new GatewayShellError(shellDrift);
    }
    fs.accessSync(realPath, fs.constants.X_OK);
    if (writes.length && matchRestrictedShellWrite(writes, realPath, stat)) {
      throw new GatewayShellError(
        "An agent may have changed the Gateway shell. Restrict its access and restore the shell from a trusted copy before you retry.",
      );
    }
    assertShellOutsideWorkspaceWriters(realPath, stat);
    return { realPath, stat };
  } catch (error) {
    if (error instanceof GatewayShellError) {
      throw error;
    }
    throw new GatewayShellError(
      "Cannot verify the Gateway shell. Check its path and executable permissions, then retry.",
    );
  }
}

async function resolveShellReceiver(
  shell: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  first = false,
) {
  const file = shell.includes("/")
    ? path.isAbsolute(shell)
      ? shell
      : cwd + "/" + shell
    : await resolveExecutableFromPathEnvAsync(shell, env.PATH ?? "/usr/bin:/bin", env, {
        cwd,
        useCache: false,
      });
  if (!file) {
    throw new GatewayShellError("Cannot find the Gateway shell. Check the shell path and retry.");
  }
  return { file, ...checkGatewayShellFile(file, first ? await readGatewayShellWrites(file) : []) };
}

export async function bindGatewayShell(cwd: string, env: NodeJS.ProcessEnv) {
  const config = await getShellConfig();
  const initial = await resolveShellReceiver(config.shell, cwd, env, true);
  Object.freeze(config.args);
  Object.freeze(config);
  const { snapshotFileOperandAtPath } = await import("../infra/system-run-file-snapshot.js");
  const { pathLooksMutableForShellPayload } =
    await import("../infra/system-run-mutable-file-policy.js");
  const snapshot = (await pathLooksMutableForShellPayload(initial.realPath))
    ? await snapshotFileOperandAtPath({ filePath: initial.realPath, argvIndex: 0 })
    : undefined;
  if (snapshot && !snapshot.ok) {
    throw new GatewayShellError(
      "Cannot verify the Gateway shell contents. Check the installation and retry.",
    );
  }
  let verified = initial.stat;
  const assertCurrent = async (launchEnv: NodeJS.ProcessEnv = env) => {
    const { shell } = await getShellConfig();
    if (shell !== config.shell) {
      throw new GatewayShellError(shellDrift);
    }
    const current = await resolveShellReceiver(shell, cwd, launchEnv);
    if (
      current.file !== initial.file ||
      current.realPath !== initial.realPath ||
      current.stat.dev !== initial.stat.dev ||
      current.stat.ino !== initial.stat.ino ||
      (current.stat.ctimeNs !== verified.ctimeNs &&
        (!snapshot || sha256Hex(await fsp.readFile(current.realPath)) !== snapshot.snapshot.sha256))
    ) {
      throw new GatewayShellError(shellDrift);
    }
    verified = current.stat;
  };
  const assertPinned = () => {
    const current = fs.statSync(initial.file, { bigint: true, throwIfNoEntry: false });
    if (
      !current ||
      current.dev !== verified.dev ||
      current.ino !== verified.ino ||
      current.ctimeNs !== verified.ctimeNs
    ) {
      throw new GatewayShellError(shellDrift);
    }
  };
  assertPinned();
  return { config, assertCurrent, assertPinned };
}

export function getBashShellConfig(): ShellConfig {
  if (process.platform === "win32") {
    const bash = resolveWindowsBashPath();
    if (bash) {
      return resolveBashCommandConfig(bash);
    }
    throw new Error("No bash shell found. Install Git for Windows or add bash.exe to PATH.");
  }

  if (fs.existsSync("/bin/bash")) {
    return resolveBashCommandConfig("/bin/bash");
  }

  let shell = resolveShellFromPath("bash");
  if (!shell) {
    try {
      shell = resolveExecutableFromPathEnv("bash", process.env.PATH ?? "", process.env, {
        cwd: process.cwd(),
        useCache: false,
      });
    } catch {}
  }
  return resolveBashCommandConfig(shell ?? resolveShellFromPath("sh") ?? "sh");
}

function* shellExecutableCandidates(name: string, env: NodeJS.ProcessEnv): Generator<string> {
  const envPath = env.PATH ?? "";
  if (!envPath) {
    return;
  }
  const entries = envPath.split(path.delimiter).filter(Boolean);
  const executableNames =
    process.platform === "win32" && !path.extname(name) ? [`${name}.exe`, name] : [name];
  for (const executableName of executableNames) {
    for (const entry of entries) {
      yield path.join(entry, executableName);
    }
  }
}

function resolveShellFromPath(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  for (const candidate of shellExecutableCandidates(name, env)) {
    if (isExecutableFile(candidate, { env })) {
      return candidate;
    }
  }
  return undefined;
}

async function resolveShellFromPathAsync(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  for (const candidate of shellExecutableCandidates(name, env)) {
    if (await isExecutableFileAsync(candidate, { env })) {
      return candidate;
    }
  }
  return undefined;
}

function normalizeShellName(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    return "";
  }
  return path
    .basename(trimmed)
    .replace(/\.(exe|cmd|bat)$/i, "")
    .replace(/[^a-zA-Z0-9_-]/g, "");
}

export async function resolveRuntimeShell(
  params: {
    execHost?: ExecTarget;
    sandboxed?: boolean;
  } = {},
): Promise<string | undefined> {
  if (params.sandboxed || params.execHost === "sandbox" || params.execHost === "node") {
    return undefined;
  }
  return normalizeShellName((await getShellConfig()).shell);
}

export function sanitizeBinaryOutput(
  text: string,
  options?: { ansiMode?: "standard" | "compat" },
): string {
  return sanitizeStrippedBinaryOutput(
    stripAnsiForStreamChunk(text, {
      compatibilityGrammar: options?.ansiMode === "compat",
    }),
  );
}

export function createStreamingBinaryOutputSanitizer(
  onControl?: (sequence: string) => void,
): (text: string) => string {
  const ansiStripper = new AnsiSequenceStripper(onControl);
  return (text) => sanitizeStrippedBinaryOutput(ansiStripper.write(text));
}

function sanitizeStrippedBinaryOutput(text: string): string {
  const scrubbed = text.replace(/[\p{Format}\p{Surrogate}]/gu, (character) =>
    character === "\u200c" || character === "\u200d" ? character : "",
  );
  return scrubbed.replace(
    // eslint-disable-next-line no-control-regex -- Escape C0/C1 controls except tab, LF and CR.
    /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g,
    (control) => `\\x${control.charCodeAt(0).toString(16).padStart(2, "0")}`,
  );
}

function getShellEnv(sourceEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const binDir = getBinDir();
  const pathKeys = Object.keys(sourceEnv).filter((key) => key.toLowerCase() === "path");
  const sourcePathKey = process.platform === "win32" ? pathKeys.toSorted()[0] : pathKeys[0];
  const pathKey = process.platform === "win32" ? "PATH" : (sourcePathKey ?? "PATH");
  const currentPath = sourcePathKey ? (sourceEnv[sourcePathKey] ?? "") : "";
  const pathEntries = currentPath.split(path.delimiter).filter(Boolean);
  const updatedPath =
    !binDir || pathEntries.includes(binDir)
      ? currentPath
      : [binDir, currentPath].filter(Boolean).join(path.delimiter);
  const env = { ...sourceEnv };
  if (process.platform === "win32") {
    for (const key of pathKeys) {
      delete env[key];
    }
  }
  env[pathKey] = updatedPath;
  return env;
}

export function getBashShellEnv(
  shellPath?: string,
  sourceEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env = getShellEnv(sourceEnv);
  const usrBin = getWindowsGitBashUsrBin(shellPath);
  if (!usrBin) {
    return env;
  }

  const currentPath = env.PATH ?? "";
  const pathEntries = currentPath.split(path.delimiter).filter(Boolean);
  const normalizedUsrBin = usrBin.toLowerCase();
  env.PATH = [
    usrBin,
    ...pathEntries.filter((entry) => entry.toLowerCase() !== normalizedUsrBin),
  ].join(path.delimiter);
  return env;
}
