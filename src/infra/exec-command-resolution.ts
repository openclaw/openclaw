import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { getFsSafeNativeConfig } from "@openclaw/fs-safe/config";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { envInvocationUsesModifiers } from "./command-carriers.js";
import { isDispatchWrapperExecutable } from "./dispatch-wrapper-resolution.js";
import { hasErrnoCode } from "./errno.js";
import { compileExecAllowlistPattern } from "./exec-allowlist-pattern.js";
import type { ExecAllowlistEntry } from "./exec-approvals.types.js";
import { isTrustedSafeBinPath } from "./exec-safe-bin-trust.js";
import { normalizeExecutableToken } from "./exec-wrapper-tokens.js";
import { resolveExecWrapperTrustPlan } from "./exec-wrapper-trust-plan.js";
import {
  resolveExecutablePathAsync as resolveExecutableCandidatePath,
  resolveExecutablePathCandidate,
} from "./executable-path.js";
import { resolvePowerShellFileOperand } from "./shell-inline-command.js";
import {
  extractBindableShellWrapperInlineCommand,
  POSIX_PARSEABLE_SHELL_WRAPPERS,
  unwrapKnownShellMultiplexerInvocation,
} from "./shell-wrapper-resolution.js";
import {
  getWindowsPowerShellExePath,
  getWindowsProgramFilesRoots,
} from "./windows-install-roots.js";

export type ExecutableResolution = {
  kind: "executable";
  rawExecutable: string;
  resolvedPath?: string;
  resolvedRealPath?: string;
  executableName: string;
};

export type ShellLauncher = ExecutableResolution & { argv: string[]; profileArgPattern?: string };

export function sandboxProfileOperand(argv: readonly string[]) {
  if (normalizeExecutableToken(argv[0] ?? "") !== "sandbox-exec") {
    return undefined;
  }
  for (let i = 1; i < argv.length; i += 2) {
    if (argv[i] === "-f") {
      return argv[i + 1];
    }
    if (argv[i] !== "-D") {
      break;
    }
  }
  return undefined;
}

export async function bindSandboxProfile(launcher: ShellLauncher, cwd = process.cwd()) {
  const file = sandboxProfileOperand(launcher.argv);
  if (file === undefined) {
    return launcher.profileArgPattern === undefined;
  }
  try {
    const selected = await realpathForExec(path.isAbsolute(file) ? file : `${cwd}/${file}`);
    const handle = await fsp.open(
      selected,
      fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW,
    );
    try {
      if (!(await handle.stat()).isFile()) {
        return false;
      }
      const hash = crypto.createHash("sha256");
      for await (const chunk of handle.createReadStream({ autoClose: false })) {
        hash.update(chunk);
      }
      const pattern = buildCwdBoundHashedArgPattern(
        launcher.argv,
        cwd,
        process.platform,
        launcher,
        `sandbox\0${selected}\0${hash.digest("hex")}\0`,
      );
      launcher.profileArgPattern ??= pattern;
      return pattern === launcher.profileArgPattern;
    } finally {
      await handle.close();
    }
  } catch {
    return false;
  }
}

function systemInvocationName(launcher: ExecutableResolution) {
  const raw = launcher.rawExecutable;
  if (
    raw.includes("/") &&
    (!path.posix.isAbsolute(raw) || path.posix.normalize(raw) !== launcher.resolvedPath)
  ) {
    return undefined;
  }
  const name = path.posix.basename(raw);
  return launcher.resolvedPath === `/usr/bin/${name}` || launcher.resolvedPath === `/bin/${name}`
    ? name
    : undefined;
}

export function installedNodeLauncherName(launcher: ExecutableResolution) {
  const name = systemInvocationName(launcher);
  return name &&
    (launcher.resolvedRealPath === `/usr/bin/${name}` ||
      launcher.resolvedRealPath === `/bin/${name}`)
    ? name
    : undefined;
}

export async function isTrustedNodeLauncher(launcher: ExecutableResolution) {
  const { rawExecutable, resolvedPath, resolvedRealPath } = launcher;
  if (await isTrustedSystemExecutable(rawExecutable, launcher)) {
    return true;
  }
  return Boolean(
    resolvedPath &&
    resolvedRealPath &&
    hasLauncherParent(rawExecutable) &&
    isDispatchWrapperExecutable(rawExecutable) &&
    systemInvocationName(launcher) &&
    (await resolveExecutableRealPath(rawExecutable)) === resolvedRealPath &&
    (await isSystemLauncherTarget(resolvedPath, resolvedRealPath)),
  );
}

export function hasLauncherParent(raw: string) {
  return /(?:^|\/)\.\.(?:\/|$)/u.test(raw);
}

export function preparedLauncherBinding(
  argv: readonly string[],
  cwd: string,
  index: number,
  launcher: ShellLauncher,
  rawTarget?: string,
) {
  return crypto
    .createHash("sha256")
    .update(
      JSON.stringify([
        argv,
        cwd,
        index,
        launcher.argv,
        launcher.resolvedPath,
        launcher.resolvedRealPath,
        ...(rawTarget ? [rawTarget] : []),
        ...(launcher.profileArgPattern ? [launcher.profileArgPattern] : []),
      ]),
    )
    .digest("hex");
}

export type CommandResolution = {
  kind: "command";
  execution: ExecutableResolution;
  policy: ExecutableResolution;
  effectiveArgv?: string[];
  wrapperChain?: string[];
  dispatch?: ShellLauncher[];
  transport?: ShellLauncher[];
  shellLaunch?: Awaited<ReturnType<typeof resolveExternalLaunchers>>;
  policyBlocked?: boolean;
  blockedWrapper?: string;
};

export async function realpathForExec(filePath: string): Promise<string> {
  if (process.platform === "win32") {
    return new Promise((resolve, reject) => {
      fs.realpath(filePath, (error, result) => (error ? reject(error) : resolve(result)));
    });
  }
  if (!process.versions.bun) {
    return fsp.realpath(filePath);
  }
  const mode = getFsSafeNativeConfig().mode;
  if (mode !== "require") {
    try {
      return await fsp.realpath(filePath);
    } catch (error) {
      if (mode === "off" || !hasErrnoCode(error, "EACCES")) {
        throw error;
      }
    }
  }
  const { resolveExecRealpathInWorker } = await import("./exec-realpath-worker.js");
  return resolveExecRealpathInWorker(filePath, mode);
}

export async function resolveExecutableRealPath(
  filePath: string | undefined,
): Promise<string | undefined> {
  return filePath ? realpathForExec(filePath).catch(() => undefined) : undefined;
}

export async function isSystemLauncherTarget(invoked: string, target: string): Promise<boolean> {
  return path.basename(invoked) === path.basename(target) && isRootOwnedExecutable(invoked, target);
}

async function isRootOwnedExecutable(invoked: string, target: string): Promise<boolean> {
  for (let current = target; ; current = path.dirname(current)) {
    const stat = await fsp.lstat(current).catch(() => undefined);
    if (
      !stat ||
      stat.uid !== 0 ||
      (stat.mode & 0o022) !== 0 ||
      !(current === target ? stat.isFile() : stat.isDirectory())
    ) {
      return false;
    }
    if (path.dirname(current) === current) {
      return (await resolveExecutableRealPath(invoked)) === target;
    }
  }
}

async function buildExecutableResolution(
  token: string,
  params: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    useCache?: boolean;
    literalArgv?: boolean;
  },
): Promise<ExecutableResolution> {
  const rawExecutable = params.literalArgv && /^~[\\/]/u.test(token) ? `./${token}` : token;
  const resolvedPath = await resolveExecutableCandidatePath(rawExecutable, params);
  const resolvedRealPath = await resolveExecutableRealPath(resolvedPath);
  const executableName = resolvedPath ? path.basename(resolvedPath) : rawExecutable;
  return {
    kind: "executable",
    rawExecutable,
    resolvedPath,
    resolvedRealPath,
    executableName,
  };
}

export function isPosixScriptShell(executable: string): boolean {
  return POSIX_PARSEABLE_SHELL_WRAPPERS.has(normalizeExecutableToken(executable));
}

export function isShellApplet(execution: ExecutableResolution): boolean {
  const { resolvedPath, resolvedRealPath } = execution;
  return Boolean(
    resolvedPath &&
    resolvedRealPath &&
    resolvedPath !== resolvedRealPath &&
    unwrapKnownShellMultiplexerInvocation([resolvedRealPath, resolvedPath]).kind === "unwrapped",
  );
}

export async function isVerifiedShellApplet(execution: ExecutableResolution): Promise<boolean> {
  return Boolean(
    isShellApplet(execution) &&
    execution.resolvedPath &&
    execution.resolvedRealPath &&
    (await isTrustedSafeBinPath({ resolvedPath: execution.resolvedPath })) &&
    (await isTrustedSafeBinPath({ resolvedPath: execution.resolvedRealPath })),
  );
}

export async function isTransparentEnv(launcher: ExecutableResolution) {
  if (process.platform === "win32") {
    return isInstalledGitExecutable(launcher, "env");
  }
  return (
    path.basename(launcher.rawExecutable) === "env" &&
    path.basename(launcher.resolvedRealPath ?? "") === "env" &&
    (await isTrustedSystemExecutable(launcher.rawExecutable, launcher))
  );
}

export async function protectedEnvChildIdentity(
  launcher: ShellLauncher,
  child: ExecutableResolution,
) {
  const { resolvedPath: invocation, resolvedRealPath: target } = child;
  if (
    process.platform !== "darwin" ||
    !invocation ||
    !target ||
    launcher.resolvedRealPath !== "/usr/bin/env" ||
    envInvocationUsesModifiers(launcher.argv) ||
    !(await isTransparentEnv(launcher))
  ) {
    return undefined;
  }
  try {
    await fsp.access(target, fs.constants.R_OK);
    return undefined;
  } catch (err) {
    if (!hasErrnoCode(err, "EACCES") && !hasErrnoCode(err, "EPERM")) {
      return undefined;
    }
  }
  try {
    const uid = process.geteuid?.();
    if (uid === undefined || (await realpathForExec(invocation)) !== target) {
      return undefined;
    }
    await fsp.access(target, fs.constants.X_OK);
    const stat = await fsp.stat(target, { bigint: true });
    if (!stat.isFile()) {
      return undefined;
    }
    const checked = new Set<string>();
    for (let current of [target, invocation]) {
      while (!checked.has(current)) {
        if ((await fsp.lstat(current)).uid === uid) {
          return undefined;
        }
        try {
          await fsp.access(current, fs.constants.W_OK);
          return undefined;
        } catch (err) {
          if (!["EACCES", "EPERM", "EROFS"].some((code) => hasErrnoCode(err, code))) {
            return undefined;
          }
        }
        checked.add(current);
        current = path.dirname(current);
      }
    }
    return {
      path: target,
      sha256: crypto
        .createHash("sha256")
        .update(`protected-env:${stat.dev}:${stat.ino}`)
        .digest("hex"),
    };
  } catch {
    return undefined;
  }
}

export async function isTrustedSystemExecutable(
  token: string,
  execution: ExecutableResolution | undefined,
  pinsRealPath = false,
): Promise<boolean> {
  if (
    !execution?.resolvedPath ||
    !execution.resolvedRealPath ||
    execution.rawExecutable !== token
  ) {
    return false;
  }
  const target = execution.resolvedRealPath;
  if (
    pinsRealPath &&
    !isShellApplet(execution) &&
    execution.resolvedPath !== target &&
    (await isTrustedSafeBinPath({ resolvedPath: target }))
  ) {
    const installed = path.join(path.dirname(target), path.basename(token));
    if ((await resolveExecutableRealPath(installed)) === target) {
      return true;
    }
  }
  if (token.includes("/") && (!path.isAbsolute(token) || path.normalize(token) !== token)) {
    if (
      !isDispatchWrapperExecutable(token) ||
      !installedNodeLauncherName(execution) ||
      (await resolveExecutableRealPath(token)) !== target
    ) {
      return false;
    }
  }
  if (!(await isTrustedSafeBinPath({ resolvedPath: execution.resolvedPath }))) {
    return false;
  }
  return (
    execution.resolvedRealPath === execution.resolvedPath ||
    (await isTrustedSafeBinPath({ resolvedPath: execution.resolvedRealPath })) ||
    (isDispatchWrapperExecutable(token) &&
      isSystemLauncherTarget(execution.resolvedPath, execution.resolvedRealPath))
  );
}

export async function isInstalledPowerShell(
  execution: ExecutableResolution | undefined,
): Promise<boolean> {
  const target = execution?.resolvedRealPath;
  if (!target || !execution?.resolvedPath) {
    return false;
  }
  if (process.platform === "win32") {
    const installed = [
      getWindowsPowerShellExePath(),
      ...getWindowsProgramFilesRoots().map((root) =>
        path.join(root, "PowerShell", "7", "pwsh.exe"),
      ),
    ];
    return (
      installed.some((file) => file.toLowerCase() === target.toLowerCase()) &&
      (await resolveExecutableRealPath(execution.resolvedPath)) === target
    );
  }
  return (
    (target === "/usr/bin/pwsh" ||
      target === "/usr/local/bin/pwsh" ||
      /^\/(?:opt|usr\/local)\/microsoft\/powershell\/7(?:-lts|-preview)?\/pwsh$/u.test(target)) &&
    ["pwsh", "powershell"].includes(path.basename(execution.resolvedPath)) &&
    isRootOwnedExecutable(execution.resolvedPath, target)
  );
}

export async function isInstalledGitExecutable(
  execution: ExecutableResolution | undefined,
  kind: "shell" | "env",
): Promise<boolean> {
  if (process.platform !== "win32" || !execution?.resolvedPath || !execution.resolvedRealPath) {
    return false;
  }
  const invoked = execution.resolvedPath.toLowerCase();
  const name = path.basename(invoked);
  if (
    (kind === "env" ? name !== "env.exe" : name !== "bash.exe" && name !== "sh.exe") ||
    invoked !== execution.resolvedRealPath.toLowerCase()
  ) {
    return false;
  }
  for (const root of getWindowsProgramFilesRoots()) {
    const git = path.join(root, "Git");
    const runtime = path.join(git, "usr", "bin", name);
    if (
      (kind === "shell" && invoked === path.join(git, "bin", name).toLowerCase()) ||
      invoked === runtime.toLowerCase()
    ) {
      for (const file of [
        runtime,
        path.join(git, "usr", "bin", "bash.exe"),
        path.join(git, "cmd", "git.exe"),
      ]) {
        if ((await resolveExecutableRealPath(file))?.toLowerCase() !== file.toLowerCase()) {
          return false;
        }
      }
      return true;
    }
  }
  return false;
}

function unresolvedLauncher(
  token: string,
  shellCommand: boolean,
): ExecutableResolution | undefined {
  return token !== token.trim() || (shellCommand && /^~[\\/]/u.test(token))
    ? { kind: "executable", rawExecutable: token, executableName: path.basename(token) }
    : undefined;
}

export async function resolveCommandResolutionFromArgv(
  argv: string[],
  cwd?: string,
  env?: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  options?: {
    useCache?: boolean;
    literalArgv?: boolean;
    preparedDispatch?: ReadonlyMap<string, ShellLauncher>;
  },
): Promise<CommandResolution | null> {
  const plan = resolveExecWrapperTrustPlan(argv, undefined, platform);
  const effectiveArgv = plan.argv;
  const token = effectiveArgv[0] ?? "";
  const rawExecutable = token.trim();
  if (!rawExecutable) {
    return null;
  }
  const powerShellFile = resolvePowerShellFileOperand(effectiveArgv, platform);
  const scriptShell = isPosixScriptShell(rawExecutable) || powerShellFile;
  const ambiguous = scriptShell ? unresolvedLauncher(token, !options?.literalArgv) : undefined;
  const resolutionOptions = {
    cwd,
    env,
    literalArgv: options?.literalArgv,
    useCache:
      powerShellFile || (scriptShell && plan.shellInlineCommand === null)
        ? false
        : options?.useCache,
  };
  const execution =
    ambiguous ?? (await buildExecutableResolution(rawExecutable, resolutionOptions));
  const policyRawExecutable = plan.policyArgv[0]?.trim();
  const dispatch: ShellLauncher[] = [];
  for (const { wrapper, sourceArgv } of plan.wrapperInvocations) {
    if (
      dispatch.length ||
      isDispatchWrapperExecutable(wrapper) ||
      (powerShellFile && options?.literalArgv)
    ) {
      const prepared = options?.preparedDispatch?.get(JSON.stringify(sourceArgv));
      if (prepared) {
        dispatch.push(prepared);
        continue;
      }
      const raw = sourceArgv[0] ?? "";
      if (options?.preparedDispatch && hasLauncherParent(raw)) {
        dispatch.push({
          kind: "executable",
          rawExecutable: raw,
          executableName: wrapper,
          argv: sourceArgv,
        });
        continue;
      }
      dispatch.push(
        await resolveExternalLauncher(sourceArgv, {
          cwd,
          env,
          shellCommand: !options?.literalArgv,
        }),
      );
    }
  }
  return {
    kind: "command",
    execution,
    policy:
      policyRawExecutable && policyRawExecutable !== rawExecutable
        ? await buildExecutableResolution(policyRawExecutable, resolutionOptions)
        : execution,
    effectiveArgv,
    wrapperChain: plan.wrapperChain,
    dispatch: dispatch.length ? dispatch : undefined,
    policyBlocked:
      plan.policyBlocked ||
      Boolean(ambiguous) ||
      Boolean(powerShellFile && execution.resolvedRealPath !== execution.resolvedRealPath?.trim()),
    blockedWrapper: plan.blockedWrapper,
  };
}

export async function resolveExternalLauncher(
  argv: string[],
  params: { cwd?: string; env?: NodeJS.ProcessEnv; shellCommand: boolean },
): Promise<ShellLauncher> {
  const rawExecutable = argv[0] ?? "";
  const execution =
    unresolvedLauncher(rawExecutable, params.shellCommand) ??
    (await buildExecutableResolution(rawExecutable, {
      ...params,
      useCache: false,
      literalArgv: true,
    }));
  return { ...execution, argv };
}

export async function resolveExternalLaunchers(params: {
  argv: string[];
  dispatch?: ShellLauncher[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  shellCommand: boolean;
  transport?: { argv: string[]; command: string };
  wrapperArgv?: string[];
}) {
  const launchers: ShellLauncher[] = [];
  let blocksScript = params.wrapperArgv !== undefined;
  let loginTransport = false;
  const collect = async (argv: string[], position: "outer" | "wrapper" | "command") => {
    const plan = resolveExecWrapperTrustPlan(argv);
    blocksScript ||= plan.policyBlocked;
    if (position === "outer" && plan.shellInlineCommand === null) {
      loginTransport = true;
      blocksScript ||=
        argv.length !== 3 ||
        argv[0] !== "/bin/sh" ||
        extractBindableShellWrapperInlineCommand(argv, params.transport?.command) === null;
    }
    const lookup = {
      cwd: params.cwd,
      env: params.env,
      shellCommand: params.shellCommand && position !== "outer",
    };
    let shellPosition = lookup.shellCommand;
    for (const { wrapper, sourceArgv } of plan.wrapperInvocations) {
      if (
        shellPosition &&
        sourceArgv[0] === wrapper &&
        (wrapper === "command" || wrapper === "exec")
      ) {
        blocksScript ||=
          wrapper === "exec" && (sourceArgv[1] ?? "").startsWith("-") && sourceArgv[1] !== "--";
        shellPosition = wrapper !== "exec";
        continue;
      }
      blocksScript ||= shellPosition && wrapper === "builtin";
      shellPosition = false;
      const selected =
        position === "command" &&
        params.dispatch?.find(
          (entry) =>
            entry.argv.length === sourceArgv.length &&
            entry.argv.every((arg, i) => sourceArgv[i] === arg),
        );
      launchers.push(selected || (await resolveExternalLauncher(sourceArgv, lookup)));
    }
    if (position !== "command") {
      launchers.push(await resolveExternalLauncher(plan.argv, lookup));
    }
  };
  if (params.transport) {
    await collect(params.transport.argv, "outer");
  }
  if (params.wrapperArgv) {
    await collect(params.wrapperArgv, "wrapper");
  }
  await collect(params.argv, "command");
  return { launchers, blocksScript, loginTransport };
}

function resolveExecutableCandidatePathFromResolution(
  resolution: ExecutableResolution | null | undefined,
  cwd?: string,
): string | undefined {
  if (!resolution) {
    return undefined;
  }
  if (resolution.resolvedPath) {
    return resolution.resolvedPath;
  }
  const raw = resolution.rawExecutable?.trim();
  if (!raw) {
    return undefined;
  }
  return resolveExecutablePathCandidate(raw, {
    cwd,
    requirePathSeparator: true,
  });
}

export async function resolveExecutableTrustPath(
  resolution: ExecutableResolution | null | undefined,
  cwd?: string,
): Promise<string | undefined> {
  const realPath = resolution?.resolvedRealPath?.trim();
  if (realPath) {
    return realPath;
  }
  const candidatePath = resolveExecutableCandidatePathFromResolution(resolution, cwd);
  return (await resolveExecutableRealPath(candidatePath)) ?? candidatePath;
}

export function resolveExecutionTargetResolution(
  resolution: CommandResolution | ExecutableResolution | null,
): ExecutableResolution | null {
  return resolution?.kind === "command" ? resolution.execution : (resolution ?? null);
}

export function resolvePolicyTargetResolution(
  resolution: CommandResolution | ExecutableResolution | null,
): ExecutableResolution | null {
  return resolution?.kind === "command" ? resolution.policy : (resolution ?? null);
}

export function resolveExecutionTargetCandidatePath(
  resolution: CommandResolution | ExecutableResolution | null,
  cwd?: string,
): string | undefined {
  return resolveExecutableCandidatePathFromResolution(
    resolveExecutionTargetResolution(resolution),
    cwd,
  );
}

export async function resolveExecutionTargetTrustPath(
  resolution: CommandResolution | ExecutableResolution | null,
  cwd?: string,
): Promise<string | undefined> {
  return resolveExecutableTrustPath(resolveExecutionTargetResolution(resolution), cwd);
}

export function resolvePolicyTargetCandidatePath(
  resolution: CommandResolution | ExecutableResolution | null,
  cwd?: string,
): string | undefined {
  return resolveExecutableCandidatePathFromResolution(
    resolvePolicyTargetResolution(resolution),
    cwd,
  );
}

export async function resolvePolicyTargetTrustPath(
  resolution: CommandResolution | ExecutableResolution | null,
  cwd?: string,
): Promise<string | undefined> {
  return resolveExecutableTrustPath(resolvePolicyTargetResolution(resolution), cwd);
}

export async function resolveApprovalAuditTrustPath(
  resolution: CommandResolution | null,
  cwd?: string,
): Promise<string | undefined> {
  return resolvePolicyTargetTrustPath(resolution, cwd);
}

const LEGACY_HASHED_ARG_PATTERN_PREFIX = "sha256:argv:";
const CWD_ARG_V1 = "sha256:cwd-argv:v1:";
export const CWD_ARG_V2 = "sha256:cwd-argv:v2:";

export function isGeneratedHashedArgPattern(value: string | null | undefined): boolean {
  return (
    isCwdBoundHashedArgPattern(value) ||
    value?.startsWith(LEGACY_HASHED_ARG_PATTERN_PREFIX) === true
  );
}

export function isCwdBoundHashedArgPattern(value: string | null | undefined): boolean {
  return (
    typeof value === "string" && (value.startsWith(CWD_ARG_V1) || value.startsWith(CWD_ARG_V2))
  );
}

function usesWindowsGrants(platform?: string | null): boolean {
  return normalizeLowercaseStringOrEmpty(platform ?? process.platform).startsWith("win");
}

export function requiresExecApprovalRenewal(
  entry: ExecAllowlistEntry,
  platform?: string | null,
): boolean {
  return (
    entry.source === "allow-always" &&
    entry.argPattern?.startsWith(CWD_ARG_V1) === true &&
    !usesWindowsGrants(platform)
  );
}

export function matchesCwdBoundArgPattern(entry: ExecAllowlistEntry, expected: string): boolean {
  return (
    entry.argPattern === expected ||
    (entry.source !== "allow-always" &&
      expected.startsWith(CWD_ARG_V2) &&
      entry.argPattern === CWD_ARG_V1 + expected.slice(CWD_ARG_V2.length))
  );
}

export function classifyExecAllowlistScope(
  entry: Pick<ExecAllowlistEntry, "pattern" | "source" | "argPattern">,
): "command text" | "argv+cwd" | "argv" | "any args" | "inactive" {
  const pattern = entry.pattern.trim();
  const generated = entry.source === "allow-always";
  if (generated && (pattern.startsWith("=command:") || pattern.startsWith("=node-command:"))) {
    return "command text";
  }
  const legacyHashed = entry.argPattern?.startsWith(LEGACY_HASHED_ARG_PATTERN_PREFIX) === true;
  if (legacyHashed || (generated && !isCwdBoundHashedArgPattern(entry.argPattern))) {
    return "inactive";
  }
  if (isCwdBoundHashedArgPattern(entry.argPattern)) {
    return "argv+cwd";
  }
  return entry.argPattern ? "argv" : "any args";
}

function renderGeneratedArgPatternSubject(argv: string[]): string {
  const argsSlice = argv.slice(1);
  return argsSlice.length === 0 ? "\x00\x00" : argsSlice.join("\x00") + "\x00";
}

function renderGeneratedHashedArgPatternSubject(argv: string[]): string {
  const argsSlice = argv.slice(1);
  return `${argsSlice.length}\x00${argsSlice
    .map((arg) => `${Buffer.byteLength(arg, "utf8")}\x00${arg}\x00`)
    .join("")}`;
}

export function buildCwdBoundHashedArgPattern(
  argv: string[],
  cwd: string,
  platform?: string | null,
  invocation?: ExecutableResolution,
  profile = "",
): string {
  const windows = usesWindowsGrants(platform);
  const normalizedCwd = windows
    ? path.win32.normalize(cwd).replaceAll("\\", "/")
    : path.posix.normalize(cwd);
  const subject = `${Buffer.byteLength(normalizedCwd, "utf8")}\x00${normalizedCwd}\x00${renderGeneratedHashedArgPatternSubject(argv)}`;
  const hash = crypto.createHash("sha256");
  if (invocation?.resolvedPath && invocation.resolvedPath !== invocation.resolvedRealPath) {
    hash.update(`alias\0${invocation.resolvedPath}\0`);
  }
  const digest = hash.update(profile).update(subject, "utf8").digest("hex");
  return (windows ? CWD_ARG_V1 : CWD_ARG_V2) + digest;
}

function matchArgPattern(
  argPattern: string,
  regex: RegExp | null,
  argv: string[],
  platform?: string | null,
): boolean {
  if (!regex) {
    return false;
  }
  const sep = argPattern.includes("\x00") ? "\x00" : " ";
  const argsString =
    sep === "\x00" ? renderGeneratedArgPatternSubject(argv) : argv.slice(1).join(sep);
  try {
    if (regex.test(argsString)) {
      return true;
    }
    const effectivePlatform = normalizeLowercaseStringOrEmpty(platform ?? process.platform);
    if (effectivePlatform.startsWith("win")) {
      const normalized = argsString.replace(/\//g, "\\");
      if (normalized !== argsString && regex.test(normalized)) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

export function hasPathSelector(value: string): boolean {
  return value.includes("/") || value.includes("\\") || value.includes("~");
}

const compiledAllowlistEntries = new WeakMap<
  ExecAllowlistEntry,
  {
    pattern: string;
    literal: boolean;
    argPattern: string | undefined;
    platform: NodeJS.Platform;
    matches: (target: string) => boolean;
    argRegex: RegExp | null;
  }
>();

function prepareAllowlistEntry(entry: ExecAllowlistEntry, pattern: string) {
  let prepared = compiledAllowlistEntries.get(entry);
  const literal = entry.source === "allow-always" && path.isAbsolute(pattern);
  if (
    prepared?.pattern !== pattern ||
    prepared.literal !== literal ||
    prepared.argPattern !== entry.argPattern ||
    prepared.platform !== process.platform
  ) {
    let argRegex: RegExp | null = null;
    if (entry.argPattern && !isGeneratedHashedArgPattern(entry.argPattern)) {
      try {
        argRegex = new RegExp(entry.argPattern);
      } catch {}
    }
    prepared = {
      pattern,
      literal,
      argPattern: entry.argPattern,
      platform: process.platform,
      matches: compileExecAllowlistPattern(pattern, { literal }),
      argRegex,
    };
    compiledAllowlistEntries.set(entry, prepared);
  }
  return prepared;
}

export function matchAllowlist(
  ...args: Parameters<typeof matchingAllowlistEntries>
): ExecAllowlistEntry | null {
  return matchingAllowlistEntries(...args).next().value ?? null;
}

export function* matchingAllowlistEntries(
  entries: ExecAllowlistEntry[],
  resolution: ExecutableResolution | null,
  argv?: string[],
  platform?: string | null,
  cwd?: string,
  retainInvocation = false,
  profileArgPattern?: string,
): Generator<ExecAllowlistEntry, void> {
  if (!entries.length) {
    return;
  }
  for (const entry of entries) {
    if (entry.pattern?.trim() === "*" && !entry.argPattern && entry.source !== "allow-always") {
      if (resolution) {
        yield entry;
        return;
      }
      break;
    }
  }
  if (!resolution?.resolvedPath) {
    return;
  }
  const trustPath = resolution.resolvedRealPath?.trim() || resolution.resolvedPath;
  const allowBasename = !hasPathSelector(resolution.rawExecutable);
  let resolvedBasename: string | undefined;
  let pathOnlyMatch: ExecAllowlistEntry | null = null;
  let cwdBoundHash = profileArgPattern;
  for (const entry of entries) {
    const pattern = entry.pattern?.trim();
    if (!pattern) {
      continue;
    }
    const pathSelector = hasPathSelector(pattern);
    if (!pathSelector && (pattern === "*" || !allowBasename)) {
      continue;
    }
    const { matches, argRegex } = prepareAllowlistEntry(entry, pattern);
    const patternMatches = pathSelector
      ? matches(trustPath)
      : (resolution.executableName && matches(resolution.executableName)) ||
        matches((resolvedBasename ??= path.basename(resolution.resolvedPath)));
    if (!patternMatches) {
      continue;
    }
    if (!entry.argPattern) {
      if (entry.source === "allow-always") {
        continue;
      }
      if (!pathOnlyMatch) {
        pathOnlyMatch = entry;
      }
      continue;
    }
    if (!argv) {
      continue;
    }
    if (isCwdBoundHashedArgPattern(entry.argPattern)) {
      if (cwd === undefined) {
        continue;
      }
      cwdBoundHash ??= buildCwdBoundHashedArgPattern(
        argv,
        cwd,
        platform,
        retainInvocation ? resolution : undefined,
      );
      if (matchesCwdBoundArgPattern(entry, cwdBoundHash)) {
        yield entry;
      }
    } else if (
      entry.source !== "allow-always" &&
      matchArgPattern(entry.argPattern, argRegex, argv, platform)
    ) {
      yield entry;
    }
  }
  if (pathOnlyMatch) {
    yield pathOnlyMatch;
  }
}

export function parseExecArgvToken(raw: string) {
  if (!raw) {
    return { kind: "empty" as const, raw };
  }
  if (raw === "--") {
    return { kind: "terminator" as const, raw };
  }
  if (raw === "-") {
    return { kind: "stdin" as const, raw };
  }
  if (!raw.startsWith("-")) {
    return { kind: "positional" as const, raw };
  }
  if (raw.startsWith("--")) {
    const eqIndex = raw.indexOf("=");
    if (eqIndex > 0) {
      return {
        kind: "option" as const,
        raw,
        style: "long" as const,
        flag: raw.slice(0, eqIndex),
        inlineValue: raw.slice(eqIndex + 1),
      };
    }
    return { kind: "option" as const, raw, style: "long" as const, flag: raw };
  }
  const cluster = raw.slice(1);
  return {
    kind: "option" as const,
    raw,
    style: "short-cluster" as const,
    cluster,
    flags: cluster.split("").map((entry) => `-${entry}`),
  };
}
