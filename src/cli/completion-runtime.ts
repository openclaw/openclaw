import { execFile } from "node:child_process";
import { constants, existsSync, realpathSync, statSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  readRegularFile,
  readRegularFileSync,
  resolvePathPrefixSync,
  sameFileIdentity,
} from "@openclaw/fs-safe/advanced";
import { replaceFileAtomic } from "@openclaw/fs-safe/atomic";
import { isPathInside } from "@openclaw/fs-safe/path";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { hasTerminalControl, terminalText } from "../../packages/terminal-core/src/safe-text.js";
import { resolveStateDir } from "../config/paths.js";
import { isErrno } from "../infra/errors.js";
import {
  appendShellProfilePath as appendCompletionProfilePath,
  resolveShellConfigRoot,
} from "../infra/shell-profile.js";
import { decodeUtf8Input, Utf8InputError } from "../infra/utf8-input.js";
import { decodeWindowsTextFileBuffer } from "../infra/windows-encoding.js";
import { escapeRegExp, pathExists } from "../utils.js";
import { formatRecoveryCommand } from "./command-format.js";
import { ExpectedCliError } from "./expected-cli-error.js";
import { publishOutputFileAtomically } from "./output-file.runtime.js";
import { quotePowerShellArg } from "./quote-cli-arg.js";

export const COMPLETION_SHELLS = ["zsh", "bash", "powershell", "fish"] as const;
export type CompletionShell = (typeof COMPLETION_SHELLS)[number];
export const COMPLETION_SKIP_PLUGIN_COMMANDS_ENV = "OPENCLAW_COMPLETION_SKIP_PLUGIN_COMMANDS";

type CompletionProfileEncoding = "utf8" | "utf8bom" | "utf16le" | "utf16be";

class CompletionProfileEncodingError extends Utf8InputError {
  constructor(
    readonly profilePath: string,
    message: string,
    cause: unknown,
  ) {
    super(message, { cause });
    this.name = "CompletionProfileEncodingError";
  }
}

function formatInvalidUtf8InstallMessage(params: {
  profilePath: string;
  shell: CompletionShell;
  cachePath: string;
}): string {
  const reload = formatCompletionReloadCommand(params.shell, params.cachePath);
  return [
    `Shell profile must be valid UTF-8: ${params.profilePath}.`,
    "The file was left untouched.",
    `For this session, load the prepared cache with: ${reload}.`,
    "Persistent installation requires backing up the profile and correcting its encoding first.",
  ].join(" ");
}

async function readCompletionProfile(
  profilePath: string,
  shell: CompletionShell,
  mode: "inspect" | "mutate" = "mutate",
) {
  const filePath = await fs.realpath(profilePath);
  const { buffer, stat, exactIdentity } = await readRegularFile({ filePath });
  let encoding: CompletionProfileEncoding = "utf8";
  if (shell === "powershell") {
    const [first, second, third] = buffer;
    if ((first === 0xff && second === 0xfe) || (first === 0xfe && second === 0xff)) {
      encoding = first === 0xff ? "utf16le" : "utf16be";
    } else if (first === 0xef && second === 0xbb && third === 0xbf) {
      encoding = "utf8bom";
    }
  }
  const utf8 = encoding === "utf8" || encoding === "utf8bom";
  const content = utf8
    ? mode === "mutate"
      ? decodeUtf8Input(buffer, `Shell profile ${profilePath}`)
      : buffer.toString("utf8")
    : decodeWindowsTextFileBuffer({ buffer });
  return {
    content: encoding === "utf8bom" ? content.slice(1) : content,
    encoding,
    filePath,
    mode: stat.mode & 0o7777,
    buffer,
    exactIdentity,
  };
}

function encodeCompletionProfile(content: string, encoding: CompletionProfileEncoding): Buffer {
  if (encoding === "utf8") {
    return Buffer.from(content, "utf8");
  }
  const buffer = Buffer.from(`\uFEFF${content}`, encoding === "utf8bom" ? "utf8" : "utf16le");
  return encoding === "utf16be" ? buffer.swap16() : buffer;
}

export function isCompletionShell(value: string): value is CompletionShell {
  return COMPLETION_SHELLS.includes(value as CompletionShell);
}

function resolveShellBasename(shellPath: string): string {
  const platformBasename =
    process.platform === "win32" ? path.win32.basename(shellPath) : path.basename(shellPath);
  const winBasename = path.win32.basename(shellPath);
  const basename = winBasename.length < platformBasename.length ? winBasename : platformBasename;
  return normalizeLowercaseStringOrEmpty(basename.replace(/\.(?:exe|cmd|bat)$/i, ""));
}

export function resolveShellFromEnv(): CompletionShell {
  const shellPath = normalizeOptionalString(process.env.SHELL) ?? "";
  const shellName = shellPath ? resolveShellBasename(shellPath) : "";
  if (isCompletionShell(shellName)) {
    return shellName;
  }
  if (shellName === "pwsh") {
    return "powershell";
  }
  return process.platform === "win32" ? "powershell" : "zsh";
}

export function resolveCompletionCachePath(
  shell: CompletionShell,
  binName: string,
  stateDir = resolveStateDir(process.env, os.homedir),
): string {
  const basename = (binName.trim() || "openclaw").replace(/[^a-zA-Z0-9._-]/g, "-");
  return path.join(
    stateDir,
    "completions",
    `${basename}.${shell === "powershell" ? "ps1" : shell}`,
  );
}

export async function completionCacheExists(
  shell: CompletionShell,
  binName = "openclaw",
): Promise<boolean> {
  const cachePath = resolveCompletionCachePath(shell, binName);
  return pathExists(cachePath);
}

function quoteCompletionPath(shell: CompletionShell, value: string): string {
  if (shell === "powershell") {
    return quotePowerShellArg(value);
  }
  const escaped =
    shell === "fish" ? value.replace(/[\\']/gu, "\\$&") : value.replaceAll("'", "'\\''");
  return `'${escaped}'`;
}

function formatCompletionSourceLine(shell: CompletionShell, cachePath: string): string {
  const quotedPath = quoteCompletionPath(shell, cachePath);
  if (shell === "powershell") {
    return `. ${quotedPath}`;
  }
  if (shell === "fish") {
    return `test -f ${quotedPath}; and source ${quotedPath}`;
  }
  return `[ -f ${quotedPath} ] && source ${quotedPath}`;
}

export function formatCompletionReloadCommand(shell: CompletionShell, scriptPath: string): string {
  if (shell === "powershell") {
    return `. ${quoteCompletionPath(shell, scriptPath)}`;
  }
  if (/^[a-zA-Z0-9_./~+-]+$/u.test(scriptPath)) {
    return `source ${scriptPath}`;
  }
  const homePrefix = scriptPath.startsWith("~/") ? "~/" : "";
  const value = scriptPath.slice(homePrefix.length);
  return `source ${homePrefix}${quoteCompletionPath(shell, value)}`;
}

function isCompletionProfileLine(line: string, binName: string, cachePath: string): boolean {
  return (
    isSlowDynamicCompletionLine(line, binName) ||
    cachedCompletionSourceLines(cachePath).includes(line.trim())
  );
}

function cachedCompletionSourceLines(cachePath: string): string[] {
  return [
    `source "${cachePath}"`,
    `[ -f "${cachePath}" ] && source "${cachePath}"`,
    `test -f "${cachePath}"; and source "${cachePath}"`,
    ...COMPLETION_SHELLS.map((shell) => formatCompletionSourceLine(shell, cachePath)),
  ];
}

function isPreviousCompletionSourceLine(
  line: string,
  currentCachePath: string,
  shell: CompletionShell,
): boolean {
  const trimmed = line.trim();
  const guarded = /^(?:\[\s+-f|test\s+-f)\s+(.+?)\s*(?:\]\s*&&|;\s*and)\s+source\s+\1$/u.exec(
    trimmed,
  );
  const direct = /^(source|\.)\s+(.+)$/u.exec(trimmed);
  const quotedPath = guarded?.[1] ?? direct?.[2];
  if (!quotedPath) {
    return false;
  }
  const quoteShell = direct?.[1] === "." ? "powershell" : shell;
  const legacyPath = guarded
    ? /^"(.+)"$/u.exec(quotedPath)?.[1]
    : /^source\s+"([^"]+)"$/u.exec(trimmed)?.[1];
  const escapedPath = quotedPath.slice(1, -1);
  const sourcePath =
    legacyPath ??
    (quoteShell === "powershell"
      ? escapedPath.replace(/(['‘-‛])\1/gu, "$1")
      : quoteShell === "fish"
        ? escapedPath.replace(/\\([\\'])/gu, "$1")
        : escapedPath.replaceAll("'\\''", "'"));
  const matchesLegacyPowerShellLiteral =
    quoteShell === "powershell" && `'${sourcePath.replaceAll("'", "''")}'` === quotedPath;
  if (
    !legacyPath &&
    !matchesLegacyPowerShellLiteral &&
    quoteCompletionPath(quoteShell, sourcePath) !== quotedPath
  ) {
    return false;
  }
  const sourcePaths = sourcePath.includes("\\") ? path.win32 : path;
  return (
    sourcePaths.isAbsolute(sourcePath) &&
    sourcePaths.basename(sourcePaths.dirname(sourcePath)) === "completions" &&
    sourcePaths.basename(sourcePath) === path.basename(currentCachePath)
  );
}

const PORTABLE_HOOK_SHELLS: ReadonlySet<CompletionShell> = new Set(["bash", "zsh", "fish"]);

const PORTABLE_PATH_UNSAFE = /[\s"'`$\\|&;<>()*?[\]{}]/u;

function expandPortableHomeOperand(
  operand: string,
  homeDir: string,
  shell: CompletionShell,
): string | undefined {
  const doubleQuoted = operand.length >= 2 && operand.startsWith('"') && operand.endsWith('"');
  const inner = doubleQuoted ? operand.slice(1, -1) : operand;
  if (doubleQuoted ? inner.includes('"') : /["'`]/u.test(inner)) {
    return undefined;
  }
  if (!doubleQuoted && PORTABLE_PATH_UNSAFE.test(homeDir)) {
    return undefined;
  }
  const token = shell === "fish" ? "$HOME" : inner.startsWith("${HOME}") ? "${HOME}" : "$HOME";
  if (!inner.startsWith(token)) {
    return undefined;
  }
  const suffix = inner.slice(token.length);
  if (PORTABLE_PATH_UNSAFE.test(suffix)) {
    return undefined;
  }
  return suffix.startsWith("/") ? `${homeDir}${suffix}` : undefined;
}

function isPortableCompletionSourceLine(
  line: string,
  shell: CompletionShell,
  cachePath: string,
  homeDir: string,
): boolean {
  if (!PORTABLE_HOOK_SHELLS.has(shell)) {
    return false;
  }
  const homePrefix = homeDir.endsWith(path.sep) ? homeDir : `${homeDir}${path.sep}`;
  if (!cachePath.startsWith(homePrefix)) {
    return false;
  }
  const suffix = cachePath.slice(homePrefix.length);
  if (PORTABLE_PATH_UNSAFE.test(suffix) || suffix === "") {
    return false;
  }
  const trimmed = line.replace(/^[ \t]+|[ \t]+$/gu, "");
  const hook =
    shell === "fish"
      ? /^test[ \t]+-f[ \t]+(.+?)[ \t]*;[ \t]*and[ \t]+source[ \t]+(.+)$/u.exec(trimmed)
      : (/^\[[ \t]+-f[ \t]+(.+?)[ \t]+\][ \t]*&&[ \t]+(?:source|\.)[ \t]+(.+)$/u.exec(trimmed) ??
        /^\[\[[ \t]+-f[ \t]+(.+?)[ \t]+\]\][ \t]*&&[ \t]+(?:source|\.)[ \t]+(.+)$/u.exec(trimmed));
  const guardOperand = hook?.[1];
  const sourceOperand = hook?.[2];
  return (
    guardOperand !== undefined &&
    sourceOperand !== undefined &&
    expandPortableHomeOperand(guardOperand, homeDir, shell) === cachePath &&
    expandPortableHomeOperand(sourceOperand, homeDir, shell) === cachePath
  );
}

function isOwnedCompletionInvocation(invocation: string, binName: string): boolean {
  const [command, action, ...args] = invocation.trim().split(/\s+/u);
  if (command !== binName || action !== "completion") {
    return false;
  }
  if (args.length === 2 && (args[0] === "--shell" || args[0] === "-s")) {
    return isCompletionShell(args[1] ?? "");
  }
  return (
    args.length === 0 ||
    (args.length === 1 && isCompletionShell((args[0] ?? "").replace(/^(?:--shell=|-s=?)/u, "")))
  );
}

function isSlowDynamicCompletionLine(line: string, binName: string): boolean {
  const trimmed = line.trim();
  const dynamicMarker = `<(${binName} completion`;
  const markerIndex = trimmed.indexOf(dynamicMarker);
  if (markerIndex >= 0) {
    const expression = trimmed.slice(markerIndex);
    return (
      /^(?:(?:\[\s+-f\s+[^\]]+\]\s*&&\s*)?(?:source|\.))\s*$/u.test(
        trimmed.slice(0, markerIndex).trimEnd(),
      ) &&
      expression.endsWith(")") &&
      isOwnedCompletionInvocation(expression.slice(2, -1), binName)
    );
  }
  const invocationIndex = trimmed.indexOf(`${binName} completion`);
  if (invocationIndex < 0) {
    return false;
  }
  const invocationPrefix = trimmed.slice(0, invocationIndex).trimEnd();
  const evalPrefix = /^eval\s+(["']?)\$\($/u.exec(invocationPrefix);
  if (evalPrefix) {
    const invocation = trimmed.slice(invocationIndex);
    const closing = `)${evalPrefix[1] ?? ""}`;
    return (
      invocation.endsWith(closing) &&
      isOwnedCompletionInvocation(invocation.slice(0, -closing.length), binName)
    );
  }
  if (invocationIndex !== 0 || /[;&]/u.test(trimmed)) {
    return false;
  }
  const pipeline = trimmed.split("|").map((stage) => stage.trim());
  const terminal = pipeline.at(-1) ?? "";
  return (
    isOwnedCompletionInvocation(pipeline[0] ?? "", binName) &&
    /^(?:source|Invoke-Expression|iex)$/iu.test(terminal) &&
    (pipeline.length === 2 || (pipeline.length === 3 && /^Out-String$/iu.test(pipeline[1] ?? "")))
  );
}

async function resolveCompletionProfileWritePath(profilePath: string): Promise<string> {
  const { existingPath, unresolvedSegments } = resolvePathPrefixSync(profilePath);
  const targetPath = [existingPath, ...unresolvedSegments].join(path.sep);
  const targetDir = path.dirname(targetPath);
  await fs.mkdir(targetDir, { recursive: true });
  return path.join(await fs.realpath(targetDir), path.basename(targetPath));
}

export function resolveCompletionProfilePath(
  shell: CompletionShell,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const platform = process.platform;
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const home = env.HOME || os.homedir();
  if (shell === "zsh") {
    const profileDirectory = resolveShellConfigRoot("zsh", env, home, pathApi);
    return appendCompletionProfilePath(profileDirectory, pathApi, ".zshrc");
  }
  if (shell === "bash") {
    const bashrc = appendCompletionProfilePath(home, pathApi, ".bashrc");
    return existsSync(bashrc)
      ? bashrc
      : appendCompletionProfilePath(home, pathApi, ".bash_profile");
  }
  if (shell === "fish") {
    const configHome = resolveShellConfigRoot("fish", env, home, pathApi);
    return appendCompletionProfilePath(configHome, pathApi, "fish", "config.fish");
  }
  if (platform === "win32") {
    const shellPath = normalizeOptionalString(env.SHELL) ?? "";
    const shellName = shellPath ? resolveShellBasename(shellPath) : "";
    const profileDirectory = shellName === "powershell" ? "WindowsPowerShell" : "PowerShell";
    return appendCompletionProfilePath(
      env.USERPROFILE || home,
      pathApi,
      "Documents",
      profileDirectory,
      "Microsoft.PowerShell_profile.ps1",
    );
  }
  return appendCompletionProfilePath(
    env.XDG_CONFIG_HOME || appendCompletionProfilePath(home, pathApi, ".config"),
    pathApi,
    "powershell",
    "Microsoft.PowerShell_profile.ps1",
  );
}

function isBashSyntaxValid(script: string, extglob = false): Promise<boolean | undefined> {
  if (process.platform === "win32") {
    return Promise.resolve(undefined);
  }
  return new Promise((resolve) => {
    const args = extglob ? ["-O", "extglob", "-n"] : ["-n"];
    const child = execFile("bash", args, { timeout: 10_000 }, (error) => {
      if (!error) {
        resolve(true);
        return;
      }
      resolve(typeof error.code === "number" && !error.killed ? false : undefined);
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(script);
  });
}

async function removeHooksKeepingBashSyntax(
  original: string,
  hookCount: number,
  render: (retired: ReadonlySet<number>) => string,
  retireWhenUnverified: boolean,
): Promise<string> {
  const removed = render(new Set());
  if (hookCount === 0 || removed === original || (await isBashSyntaxValid(removed)) !== false) {
    return removed;
  }
  const plainValid = await isBashSyntaxValid(original);
  const extglob = plainValid === false && !retireWhenUnverified;
  const originalValid = extglob ? await isBashSyntaxValid(original, true) : plainValid;
  if (originalValid === undefined || (!originalValid && !retireWhenUnverified)) {
    return removed;
  }
  const retired = new Set(Array.from({ length: hookCount }, (_, index) => index));
  for (let index = 0; index < hookCount; index += 1) {
    retired.delete(index);
    if ((await isBashSyntaxValid(render(retired), extglob)) !== true) {
      retired.add(index);
    }
  }
  return render(retired);
}

export async function removeCompletionRegistrations(
  opts: {
    stateDirs: readonly string[];
    preservePaths: readonly string[];
    env?: NodeJS.ProcessEnv;
  } & ({ dryRun: true } | { dryRun?: false; assertCurrent: () => void }),
): Promise<string[]> {
  const affected: string[] = [];
  const visited = new Set<string>();
  const pathApi = process.platform === "win32" ? path.win32 : path.posix;
  const env = opts.env ?? process.env;
  const home = env.HOME || os.homedir();
  const cachePaths = COMPLETION_SHELLS.flatMap((shell) =>
    opts.stateDirs.map((stateDir) => resolveCompletionCachePath(shell, "openclaw", stateDir)),
  ).filter((cachePath) => !opts.preservePaths.some((kept) => isPathInside(kept, cachePath)));
  const sources = [...new Set(cachePaths.flatMap(cachedCompletionSourceLines))];
  if (sources.length === 0) {
    return affected;
  }
  for (const shell of COMPLETION_SHELLS) {
    const profiles =
      shell === "bash"
        ? [".bashrc", ".bash_profile"].map((name) =>
            appendCompletionProfilePath(home, pathApi, name),
          )
        : shell === "powershell" && process.platform === "win32"
          ? ["PowerShell", "WindowsPowerShell"].map((directory) =>
              appendCompletionProfilePath(
                env.USERPROFILE || home,
                pathApi,
                "Documents",
                directory,
                "Microsoft.PowerShell_profile.ps1",
              ),
            )
          : [resolveCompletionProfilePath(shell, env)];
    for (const profilePath of profiles) {
      let profile: Awaited<ReturnType<typeof readCompletionProfile>>;
      try {
        profile = await readCompletionProfile(profilePath, shell, "inspect");
      } catch (error) {
        if (isErrno(error) && error.code === "ENOENT") {
          continue;
        }
        throw error;
      }
      if (visited.has(profile.filePath)) {
        continue;
      }
      const utf16 = profile.encoding === "utf16le" || profile.encoding === "utf16be";
      const content = utf16 ? profile.content : profile.buffer.toString("latin1");
      const pattern = sources
        .map((line) => escapeRegExp(utf16 ? line : Buffer.from(line).toString("latin1")))
        .join("|");
      const start = utf16 ? "^" : "(?:^|(?<=^\\xEF\\xBB\\xBF))";
      const registration = new RegExp(
        `${start}(?:[\\t ]*# OpenClaw Completion[\\t ]*\\r?\\n)?([\\t ]*)(?:${pattern})[\\t ]*(\\r?\\n|$)`,
        "gm",
      );
      const matches = [...content.matchAll(registration)];
      const render = (retired: ReadonlySet<number>) => {
        let rendered = "";
        let offset = 0;
        matches.forEach((match, index) => {
          rendered += content.slice(offset, match.index);
          if (retired.has(index)) {
            rendered += `${match[1]}true${match[2]}`;
          }
          offset = match.index + match[0].length;
        });
        return rendered + content.slice(offset);
      };
      const next =
        shell === "bash" || shell === "zsh"
          ? await removeHooksKeepingBashSyntax(content, matches.length, render, false)
          : render(new Set());
      if (next === content) {
        continue;
      }
      if (utf16 && !encodeCompletionProfile(content, profile.encoding).equals(profile.buffer)) {
        throw new Error(
          terminalText`Cannot safely update malformed PowerShell profile ${profilePath}. Repair its encoding and retry uninstall.`,
        );
      }
      visited.add(profile.filePath);
      if (!opts.dryRun) {
        const directory = await fs.stat(path.dirname(profile.filePath));
        await replaceFileAtomic({
          filePath: profile.filePath,
          content: utf16
            ? encodeCompletionProfile(next, profile.encoding)
            : Buffer.from(next, "latin1"),
          mode: profile.mode,
          dirMode: directory.mode & 0o7777,
          tempPrefix: ".openclaw-completion-profile",
          syncTempFile: true,
          syncParentDir: true,
          assertBeforeMutation: () => {
            const filePath = realpathSync(profilePath);
            const current = readRegularFileSync({ filePath });
            if (
              filePath !== profile.filePath ||
              !sameFileIdentity(current.exactIdentity, profile.exactIdentity) ||
              !current.buffer.equals(profile.buffer) ||
              (current.stat.mode & 0o7777) !== profile.mode ||
              (statSync(path.dirname(filePath)).mode & 0o7777) !== (directory.mode & 0o7777)
            ) {
              throw new Error("Completion profile changed during cleanup; retry uninstall.");
            }
            opts.assertCurrent();
          },
        });
      }
      affected.push(profilePath);
    }
  }
  return affected;
}

export function resolveCompletionProfileHint(shell: CompletionShell): string {
  const profilePath = resolveCompletionProfilePath(shell);
  if (shell === "powershell") {
    return profilePath;
  }
  if (!path.isAbsolute(profilePath)) {
    return profilePath.startsWith(`.${path.sep}`) || profilePath.startsWith(`..${path.sep}`)
      ? profilePath
      : `.${path.sep}${profilePath}`;
  }
  const home = process.env.HOME;
  return home && profilePath.startsWith(`${home}${path.sep}`)
    ? `~/${profilePath.slice(home.length + 1)}`
    : profilePath;
}

export async function isCompletionInstalled(
  shell: CompletionShell,
  binName = "openclaw",
): Promise<boolean> {
  const profilePath = resolveCompletionProfilePath(shell);

  if (!(await pathExists(profilePath))) {
    return false;
  }
  const cachePath = resolveCompletionCachePath(shell, binName);
  const homeDir = process.env.HOME || os.homedir();
  const { content } = await readCompletionProfile(profilePath, shell, "inspect");
  const lines = content.split("\n");
  return lines.some(
    (line) =>
      isCompletionProfileLine(line, binName, cachePath) ||
      isPortableCompletionSourceLine(line, shell, cachePath, homeDir),
  );
}

export async function usesSlowDynamicCompletion(
  shell: CompletionShell,
  binName = "openclaw",
): Promise<boolean> {
  const profilePath = resolveCompletionProfilePath(shell);

  if (!(await pathExists(profilePath))) {
    return false;
  }

  const cachePath = resolveCompletionCachePath(shell, binName);
  const { content } = await readCompletionProfile(profilePath, shell, "inspect");
  return content
    .split("\n")
    .some((line) => isSlowDynamicCompletionLine(line, binName) && !line.includes(cachePath));
}

const PROFILE_WRITE_ERROR_CODES = new Set(["EACCES", "EPERM", "EROFS"]);

class CompletionCacheError extends ExpectedCliError {
  constructor(message: string) {
    super({ message, humanOutput: message, machineOutput: message });
  }
}

async function requireCompletionCache(cachePath: string, binName: string): Promise<void> {
  let problem: string;
  try {
    if ((await fs.stat(cachePath)).isFile()) {
      const flags = process.platform === "win32" ? "r" : constants.O_RDONLY | constants.O_NONBLOCK;
      const handle = await fs.open(cachePath, flags);
      await handle.close();
      return;
    }
    problem = `Completion cache is not a file at ${cachePath}. Move that entry aside.`;
  } catch (error) {
    switch (isErrno(error) ? error.code : undefined) {
      case "ENOENT":
        problem = `Completion cache not found at ${cachePath}.`;
        break;
      case "ENOTDIR":
        problem = `Completion cache directory at ${path.dirname(cachePath)} is blocked by a non-directory entry. Move that entry aside.`;
        break;
      case "ELOOP":
        problem = `Completion cache path has a symlink loop at ${cachePath}. Correct the link.`;
        break;
      case "EACCES":
      case "EPERM":
        problem = `Cannot access completion cache at ${cachePath}. Check the permissions on the cache and its parent directories.`;
        break;
      default:
        throw error;
    }
  }
  const command = formatRecoveryCommand(`${binName} completion --write-state`);
  throw new CompletionCacheError(terminalText`${problem} Run \`${command}\` first.`);
}

function findCompletionProfileWriteError(err: unknown): NodeJS.ErrnoException | undefined {
  if (isErrno(err) && PROFILE_WRITE_ERROR_CODES.has(err.code ?? "")) {
    return err;
  }
  return err instanceof Error ? findCompletionProfileWriteError(err.cause) : undefined;
}

export type OptionalCompletionInstallFailure =
  | { kind: "cache"; message: string }
  | { kind: "write"; error: NodeJS.ErrnoException }
  | { kind: "encoding"; message: string; profilePath: string };

export function findOptionalCompletionInstallFailure(
  err: unknown,
): OptionalCompletionInstallFailure | undefined {
  if (err instanceof CompletionCacheError) {
    return { kind: "cache", message: err.message };
  }
  const writeError = findCompletionProfileWriteError(err);
  if (writeError) {
    return { kind: "write", error: writeError };
  }
  let current = err;
  while (current instanceof Error) {
    if (
      current instanceof Utf8InputError &&
      "profilePath" in current &&
      typeof current.profilePath === "string"
    ) {
      return { kind: "encoding", message: current.message, profilePath: current.profilePath };
    }
    current = current.cause;
  }
  return undefined;
}

export async function installCompletion(shell: string, yes: boolean, binName = "openclaw") {
  if (!isCompletionShell(shell)) {
    throw new Error(`Automated installation not supported for ${shell} yet.`);
  }

  const cachePath = resolveCompletionCachePath(shell, binName);
  await requireCompletionCache(cachePath, binName);

  if (shell === "powershell" && process.platform === "win32") {
    const { buffer } = await readRegularFile({ filePath: await fs.realpath(cachePath) });
    const hasBom = /^(efbbbf|fffe|feff)/u.test(buffer.subarray(0, 3).toString("hex"));
    if (!hasBom && buffer.some((byte) => byte > 0x7f)) {
      decodeUtf8Input(buffer, `Completion cache ${cachePath}`);
      await publishOutputFileAtomically({
        filePath: cachePath,
        tempPrefix: ".openclaw-completion-cache",
        writeTemp: async (tempPath) => {
          await fs.writeFile(tempPath, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), buffer]), {
            flag: "wx",
          });
        },
      });
    }
  }

  const profilePath = resolveCompletionProfilePath(shell);
  const homeDir = process.env.HOME || os.homedir();

  try {
    let content: string;
    let encoding: CompletionProfileEncoding = "utf8";
    try {
      ({ content, encoding } = await readCompletionProfile(profilePath, shell, "mutate"));
    } catch (error) {
      if (error instanceof Utf8InputError) {
        throw new CompletionProfileEncodingError(
          profilePath,
          formatInvalidUtf8InstallMessage({ profilePath, shell, cachePath }),
          error,
        );
      }
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
      if (!yes) {
        console.warn(terminalText`Profile not found at ${profilePath}. Creating a new one.`);
      }
      content = "";
    }

    const lines = content.split("\n");
    const filtered: Array<string | { retiredIndent: string }> = [];
    let hadExisting = false;
    let portableCoversCurrent = false;
    const removeHook = (line: string) =>
      filtered.push({ retiredIndent: /^[\t ]*/u.exec(line)?.[0] ?? "" });

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? "";
      if (line.trim() === "# OpenClaw Completion") {
        const following = lines[i + 1] ?? "";
        if (isPortableCompletionSourceLine(following, shell, cachePath, homeDir)) {
          filtered.push(line);
          continue;
        }
        hadExisting = true;
        if (
          isCompletionProfileLine(following, binName, cachePath) ||
          isPreviousCompletionSourceLine(following, cachePath, shell)
        ) {
          removeHook(following);
          i += 1;
        }
        continue;
      }
      if (isCompletionProfileLine(line, binName, cachePath)) {
        hadExisting = true;
        removeHook(line);
        continue;
      }
      if (isPortableCompletionSourceLine(line, shell, cachePath, homeDir)) {
        hadExisting = true;
        portableCoversCurrent = true;
      }
      filtered.push(line);
    }

    const hookIndexes = filtered.flatMap((line, index) =>
      typeof line === "string" ? [] : [index],
    );
    const render = (retired: ReadonlySet<number>) => {
      const kept = filtered.flatMap((line, index) =>
        typeof line === "string"
          ? [line]
          : retired.has(hookIndexes.indexOf(index))
            ? [`${line.retiredIndent}true`]
            : [],
      );
      if (portableCoversCurrent) {
        return kept.join("\n");
      }
      const trimmed = kept.join("\n").replace(/(?<!\n)\n+$/u, "");
      const block = `# OpenClaw Completion\n${formatCompletionSourceLine(shell, cachePath)}`;
      return trimmed ? `${trimmed}\n\n${block}\n` : `${block}\n`;
    };
    const next =
      shell === "bash"
        ? await removeHooksKeepingBashSyntax(content, hookIndexes.length, render, true)
        : render(new Set());
    const writeEncoding =
      shell === "powershell" &&
      process.platform === "win32" &&
      encoding === "utf8" &&
      /\P{ASCII}/u.test(next)
        ? "utf8bom"
        : encoding;
    if (next === content && writeEncoding === encoding) {
      if (!yes) {
        console.log(terminalText`Completion already installed in ${profilePath}`);
      }
      return;
    }

    if (!yes) {
      const action = hadExisting ? "Updating" : "Installing";
      console.log(terminalText`${action} completion in ${profilePath}...`);
    }

    await publishOutputFileAtomically({
      filePath: await resolveCompletionProfileWritePath(profilePath),
      tempPrefix: ".openclaw-completion-profile",
      durable: true,
      writeTemp: async (tempPath) => {
        await fs.writeFile(tempPath, encodeCompletionProfile(next, writeEncoding), {
          flag: "wx",
        });
      },
    });
    if (!yes) {
      const profileHint = resolveCompletionProfileHint(shell);
      console.log(
        hasTerminalControl(profileHint)
          ? "Completion installed. Restart your shell to load it."
          : `Completion installed. Restart your shell or run: ${formatCompletionReloadCommand(shell, profileHint)}`,
      );
    }
  } catch (err) {
    if (err instanceof CompletionProfileEncodingError) {
      throw err;
    }
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to install completion: ${message}`, { cause: err });
  }
}
