/**
 * Checks whether a stdio MCP server's launch command resolves to an
 * executable file, so a missing binary (e.g. `uvx` never installed) can be
 * reported with an actionable message instead of surfacing later as a
 * generic transport-level "Connection closed" error.
 */
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { resolveEnvironmentValue } from "../infra/process-env.js";

function resolveConfiguredPath(filePath: string, cwd: unknown): string {
  if (path.isAbsolute(filePath)) {
    return filePath;
  }
  const base = typeof cwd === "string" && cwd.length > 0 ? cwd : process.cwd();
  // POSIX traverses symlinks before "..". Normalizing first can inspect a
  // different executable than the one the child would start.
  if (process.platform === "win32") {
    return path.resolve(base, filePath);
  }
  return base.endsWith("/") ? `${base}${filePath}` : `${base}/${filePath}`;
}

async function isExecutable(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath, process.platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK);
    // X_OK also succeeds for searchable directories; follow symlinks to check the target type.
    return (await fs.stat(filePath)).isFile();
  } catch {
    return false;
  }
}

function executableCandidates(command: string): string[] {
  if (process.platform !== "win32") {
    return [command];
  }
  const extensions = (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM")
    .split(";")
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (path.extname(command)) {
    return [command];
  }
  return [command, ...extensions.map((extension) => `${command}${extension.toLowerCase()}`)];
}

/** True when `command` resolves to an executable file, either directly or via `PATH`. */
export async function stdioCommandExists(
  command: string,
  cwd: unknown,
  env: Record<string, string> | undefined,
): Promise<boolean> {
  const hasPathSeparator =
    path.isAbsolute(command) ||
    command.includes("/") ||
    (process.platform === "win32" && command.includes("\\"));
  if (hasPathSeparator) {
    const resolvedPath = resolveConfiguredPath(command, cwd);
    for (const candidate of executableCandidates(resolvedPath)) {
      if (await isExecutable(candidate)) {
        return true;
      }
    }
    return false;
  }
  const configuredPath =
    process.platform === "win32" ? resolveEnvironmentValue(env, "PATH") : env?.PATH;
  // Only a truly empty segment means "current directory" in PATH semantics
  // (e.g. a leading/trailing/doubled delimiter); a non-empty entry keeps its
  // literal bytes, including any significant surrounding whitespace.
  const pathEntries = (configuredPath ?? process.env.PATH ?? "")
    .split(path.delimiter)
    .map((entry) => (entry === "" ? "." : entry));
  for (const pathEntry of pathEntries) {
    const resolvedPathEntry = resolveConfiguredPath(pathEntry, cwd);
    for (const candidate of executableCandidates(command)) {
      if (await isExecutable(resolveConfiguredPath(candidate, resolvedPathEntry))) {
        return true;
      }
    }
  }
  return false;
}
