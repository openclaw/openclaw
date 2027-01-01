import { readFileSync, statSync } from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "../../packages/normalization-core/src/string-coerce.js";
import { normalizeStringEntries } from "../../packages/normalization-core/src/string-normalization.js";
import { resolveEnvironmentValue } from "../infra/process-env.js";

export type WindowsSpawnResolution =
  | "direct"
  | "node-entrypoint"
  | "exe-entrypoint"
  | "shell-fallback";

export type WindowsSpawnCandidateResolution = Exclude<WindowsSpawnResolution, "shell-fallback">;

export type WindowsSpawnProgramCandidate = {
  command: string;
  leadingArgv: string[];
  resolution: WindowsSpawnCandidateResolution | "unresolved-wrapper";
  windowsHide?: boolean;
};

export type WindowsSpawnProgram = {
  command: string;
  leadingArgv: string[];
  resolution: WindowsSpawnResolution;
  shell?: boolean;
  windowsHide?: boolean;
};

export type WindowsSpawnInvocation = {
  command: string;
  argv: string[];
  resolution: WindowsSpawnResolution;
  shell?: boolean;
  windowsHide?: boolean;
};

export type ResolveWindowsSpawnProgramParams = {
  command: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  execPath?: string;
  packageName?: string;
  allowShellFallback?: boolean;
};
export type ResolveWindowsSpawnProgramCandidateParams = Omit<
  ResolveWindowsSpawnProgramParams,
  "allowShellFallback"
>;
export type WindowsSpawnCommandInlineArgs = {
  executable: string;
  arguments: string;
};

const INLINE_ARGUMENT_EXECUTABLES = new Set([
  "node",
  "node.exe",
  "npm",
  "npm.cmd",
  "npm.exe",
  "npx",
  "npx.cmd",
  "npx.exe",
  "pnpm",
  "pnpm.cmd",
  "pnpm.exe",
  "yarn",
  "yarn.cmd",
  "yarn.exe",
]);

function isFilePath(candidate: string): boolean {
  try {
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function readCommandToken(command: string): { token: string; rest: string } | null {
  const trimmed = command.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.startsWith('"')) {
    const closeIndex = trimmed.indexOf('"', 1);
    if (closeIndex <= 0) {
      return null;
    }
    return {
      token: trimmed.slice(1, closeIndex),
      rest: trimmed.slice(closeIndex + 1).trim(),
    };
  }
  const match = trimmed.match(/^(\S+)\s+(.+)$/);
  if (!match) {
    return null;
  }
  return {
    token: match[1] ?? "",
    rest: (match[2] ?? "").trim(),
  };
}

export function detectWindowsSpawnCommandInlineArgs(
  command: string,
): WindowsSpawnCommandInlineArgs | null {
  const parsed = readCommandToken(command);
  if (!parsed?.rest) {
    return null;
  }
  const normalizedToken = parsed.token.replace(/\\/g, "/");
  const executable = normalizeLowercaseStringOrEmpty(path.posix.basename(normalizedToken));
  if (!INLINE_ARGUMENT_EXECUTABLES.has(executable) || isFilePath(command)) {
    return null;
  }
  return {
    executable: parsed.token,
    arguments: parsed.rest,
  };
}

function* windowsExecutableProbes(
  command: string,
  env: NodeJS.ProcessEnv,
  cwd?: string,
): Generator<string, string, boolean> {
  if (command.includes("/") || command.includes("\\") || path.isAbsolute(command)) {
    return cwd && !path.isAbsolute(command) ? path.resolve(cwd, command) : command;
  }

  const pathValue =
    resolveEnvironmentValue(env, "PATH", "win32") ??
    resolveEnvironmentValue(process.env, "PATH", "win32") ??
    "";
  const pathEntries = normalizeStringEntries(pathValue.split(";"));
  const hasExtension = path.extname(command).length > 0;
  const pathExtRaw =
    resolveEnvironmentValue(env, "PATHEXT", "win32") ??
    resolveEnvironmentValue(process.env, "PATHEXT", "win32") ??
    ".EXE;.CMD;.BAT;.COM";
  const pathExt = hasExtension
    ? [""]
    : normalizeStringEntries(pathExtRaw.split(";")).map((ext) =>
        ext.startsWith(".") ? ext : `.${ext}`,
      );

  for (const dir of pathEntries) {
    const directory = cwd ? path.resolve(cwd, dir) : dir;
    for (const ext of pathExt) {
      const normalizedExt = normalizeLowercaseStringOrEmpty(ext);
      const uppercaseExt = ext.toUpperCase();
      for (const candidateExt of [ext, normalizedExt, uppercaseExt]) {
        const candidate = path.join(directory, `${command}${candidateExt}`);
        if (yield candidate) {
          return candidate;
        }
      }
    }
  }

  return command;
}

export function resolveWindowsExecutablePath(
  command: string,
  env: NodeJS.ProcessEnv,
  cwd?: string,
): string {
  const probes = windowsExecutableProbes(command, env, cwd);
  let next = probes.next();
  while (!next.done) {
    next = probes.next(isFilePath(next.value));
  }
  return next.value;
}

export async function resolveWindowsExecutablePathAsync(
  command: string,
  env: NodeJS.ProcessEnv,
  cwd?: string,
): Promise<string> {
  const probes = windowsExecutableProbes(command, env, cwd);
  let next = probes.next();
  while (!next.done) {
    const stats = await fsp.stat(next.value).catch(() => undefined);
    next = probes.next(stats?.isFile() ?? false);
  }
  return next.value;
}

function resolveEntrypointFromCmdShim(wrapperPath: string): string | null {
  if (!isFilePath(wrapperPath)) {
    return null;
  }

  try {
    const content = readFileSync(wrapperPath, "utf8");
    const normalizedContent = content.replaceAll("\r\n", "\n").toLowerCase();
    const significantLines = content
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter(Boolean);
    const isNpmCmdShim =
      normalizedContent.includes("\ngoto start\n") &&
      normalizedContent.includes("\n:find_dp0\n") &&
      normalizedContent.includes("set dp0=%~dp0") &&
      normalizedContent.includes("call :find_dp0");
    const isDirectForwarder =
      significantLines.length === 2 &&
      /^@echo off$/iu.test(significantLines[0] ?? "") &&
      /^"%~?dp0%?[\\/][^"\r\n]+"\s+%\*$/iu.test(significantLines[1] ?? "");
    if (!isNpmCmdShim && !isDirectForwarder) {
      return null;
    }
    const candidates: string[] = [];
    for (const match of content.matchAll(/"([^"\r\n]*)"/g)) {
      const token = match[1] ?? "";
      const relMatch = token.match(/%~?dp0%?\s*[\\/]*(.*)$/i);
      const relative = relMatch?.[1]?.trim();
      if (!relative) {
        continue;
      }
      const normalizedRelative = relative.replace(/[\\/]+/g, path.sep).replace(/^[\\/]+/, "");
      const candidate = path.resolve(path.dirname(wrapperPath), normalizedRelative);
      if (isFilePath(candidate)) {
        candidates.push(candidate);
      }
    }
    const nonNode = candidates.find((candidate) => {
      const base = normalizeLowercaseStringOrEmpty(path.basename(candidate));
      return base !== "node.exe" && base !== "node";
    });
    if (isDirectForwarder && nonNode) {
      const ext = normalizeLowercaseStringOrEmpty(path.extname(nonNode));
      if (ext !== ".exe" && ext !== ".js" && ext !== ".cjs" && ext !== ".mjs") {
        return null;
      }
    }
    return nonNode ?? null;
  } catch {
    return null;
  }
}

function resolveBinEntry(
  packageName: string | undefined,
  binField: string | Record<string, string> | undefined,
): string | null {
  if (typeof binField === "string") {
    return normalizeOptionalString(binField) ?? null;
  }
  if (!binField || typeof binField !== "object") {
    return null;
  }

  if (packageName) {
    const normalizedPreferred = normalizeOptionalString(binField[packageName]);
    if (normalizedPreferred) {
      return normalizedPreferred;
    }
  }

  for (const value of Object.values(binField)) {
    const normalizedValue = normalizeOptionalString(value);
    if (normalizedValue) {
      return normalizedValue;
    }
  }
  return null;
}

function resolveEntrypointFromPackageJson(
  wrapperPath: string,
  packageName?: string,
): string | null {
  if (!packageName) {
    return null;
  }

  const wrapperDir = path.dirname(wrapperPath);
  const packageDirs = [
    path.resolve(wrapperDir, "..", packageName),
    path.resolve(wrapperDir, "node_modules", packageName),
  ];

  for (const packageDir of packageDirs) {
    const packageJsonPath = path.join(packageDir, "package.json");
    if (!isFilePath(packageJsonPath)) {
      continue;
    }
    try {
      const packageJson = JSON.parse(readFileSync(packageJsonPath, "utf8")) as {
        bin?: string | Record<string, string>;
      };
      const entryRel = resolveBinEntry(packageName, packageJson.bin);
      if (!entryRel) {
        continue;
      }
      const entryPath = path.resolve(packageDir, entryRel);
      if (isFilePath(entryPath)) {
        return entryPath;
      }
    } catch {}
  }

  return null;
}

export function resolveWindowsSpawnProgramCandidate(
  params: ResolveWindowsSpawnProgramCandidateParams,
): WindowsSpawnProgramCandidate {
  const platform = params.platform ?? process.platform;
  const env = params.env ?? process.env;
  const execPath = params.execPath ?? process.execPath;

  if (platform !== "win32") {
    return {
      command: params.command,
      leadingArgv: [],
      resolution: "direct",
    };
  }
  const inlineArgs = detectWindowsSpawnCommandInlineArgs(params.command);
  if (inlineArgs) {
    throw new Error(
      `Windows spawn command must be an executable path only; "${inlineArgs.executable}" was configured with inline arguments "${inlineArgs.arguments}". Put arguments in the caller's args array instead.`,
    );
  }

  const resolvedCommand = resolveWindowsExecutablePath(params.command, env);
  const ext = normalizeLowercaseStringOrEmpty(path.extname(resolvedCommand));
  const isWrapper = ext === ".cmd" || ext === ".bat";
  const entrypoint = isWrapper
    ? (resolveEntrypointFromCmdShim(resolvedCommand) ??
      resolveEntrypointFromPackageJson(resolvedCommand, params.packageName))
    : ext === ".js" || ext === ".cjs" || ext === ".mjs"
      ? resolvedCommand
      : undefined;
  if (entrypoint) {
    const isExe = normalizeLowercaseStringOrEmpty(path.extname(entrypoint)) === ".exe";
    return {
      command: isExe ? entrypoint : execPath,
      leadingArgv: isExe ? [] : [entrypoint],
      resolution: isExe ? "exe-entrypoint" : "node-entrypoint",
      windowsHide: true,
    };
  }

  return {
    command: resolvedCommand,
    leadingArgv: [],
    resolution: isWrapper ? "unresolved-wrapper" : "direct",
  };
}

export function applyWindowsSpawnProgramPolicy(params: {
  candidate: WindowsSpawnProgramCandidate;
  allowShellFallback?: boolean;
}): WindowsSpawnProgram {
  if (params.candidate.resolution !== "unresolved-wrapper") {
    return {
      command: params.candidate.command,
      leadingArgv: params.candidate.leadingArgv,
      resolution: params.candidate.resolution,
      windowsHide: params.candidate.windowsHide,
    };
  }
  if (params.allowShellFallback === true) {
    return {
      command: params.candidate.command,
      leadingArgv: [],
      resolution: "shell-fallback",
      shell: true,
    };
  }
  throw new Error(
    `${path.basename(params.candidate.command)} wrapper resolved, but no executable/Node entrypoint could be resolved without shell execution.`,
  );
}

export function resolveWindowsSpawnProgram(
  params: ResolveWindowsSpawnProgramParams,
): WindowsSpawnProgram {
  const candidate = resolveWindowsSpawnProgramCandidate(params);
  return applyWindowsSpawnProgramPolicy({
    candidate,
    allowShellFallback: params.allowShellFallback,
  });
}

export function materializeWindowsSpawnProgram(
  program: WindowsSpawnProgram,
  argv: string[],
): WindowsSpawnInvocation {
  return {
    command: program.command,
    argv: [...program.leadingArgv, ...argv],
    resolution: program.resolution,
    shell: program.shell,
    windowsHide: program.windowsHide,
  };
}
