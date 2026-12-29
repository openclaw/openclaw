import path from "node:path";
import { resolveExecutableFromPathEnvAsync } from "../infra/executable-path.js";
import { executableFileExists } from "../infra/path-existence.js";
import { resolveEnvironmentValue } from "../infra/process-env.js";

function resolveConfiguredPath(filePath: string, cwd: string | undefined): string {
  if (path.isAbsolute(filePath)) {
    return filePath;
  }
  const base = cwd ?? process.cwd();
  // POSIX traverses symlinks before "..". Normalizing first can inspect a
  // different executable than the one the child would start.
  if (process.platform === "win32") {
    return path.resolve(base, filePath);
  }
  return base.endsWith("/") ? `${base}${filePath}` : `${base}/${filePath}`;
}

/** Offline Doctor check. Runtime diagnostics use the actual process launch. */
export async function stdioCommandExists(
  command: string,
  cwd: string | undefined,
  env: Record<string, string> | undefined,
): Promise<boolean> {
  const windows = process.platform === "win32";
  const direct =
    path.isAbsolute(command) || command.includes("/") || (windows && command.includes("\\"));
  if (direct && (!windows || path.extname(command))) {
    return executableFileExists(resolveConfiguredPath(command, cwd));
  }
  // Preserve literal POSIX PATH bytes, including a current-directory entry.
  // Doctor must see a newly installed launcher even after an earlier miss.
  const configuredPath = windows ? resolveEnvironmentValue(env, "PATH") : env?.PATH;
  const directories = direct
    ? [resolveConfiguredPath(path.dirname(command), cwd)]
    : (configuredPath ?? process.env.PATH ?? "")
        .split(path.delimiter)
        .map((entry) => resolveConfiguredPath(entry || ".", cwd));
  // Windows also launches named Node scripts that are not in PATHEXT.
  if (windows && path.extname(command)) {
    for (const directory of directories) {
      if (await executableFileExists(path.join(directory, command))) {
        return true;
      }
    }
    return false;
  }
  return Boolean(
    await resolveExecutableFromPathEnvAsync(
      direct ? path.basename(command) : command,
      directories,
      env,
      { useCache: false },
    ),
  );
}
